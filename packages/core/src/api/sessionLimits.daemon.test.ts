import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ARBITER_ROLE, type Session } from '@openfleet/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../db/database.js';
import { EventBus } from '../events/eventBus.js';
import { makeRepo } from '../git/testRepo.js';
import { ApprovalService } from '../governance/approvalService.js';
import { governanceQueueFor } from '../governance/governanceQueueFor.testkit.js';
import { FakeHarness } from '../harness/fakeHarness.js';
import { newId } from '../ids.js';
import { ManagerRepository } from '../managers/managerRepository.js';
import { ManagerService } from '../managers/managerService.js';
import { PulseScheduler } from '../managers/pulseScheduler.js';
import { knowledgeSearchFor } from '../mcp/knowledgeTools.testkit.js';
import { createMcpHandler } from '../mcp/mcpServer.js';
import { DEFAULT_MODEL_TABLE } from '../models.js';
import { DocsFolderService } from '../notes/docsFolderService.js';
import { expandMentions } from '../notes/mentionExpander.js';
import { nodeDocsFolderFs } from '../notes/nodeDocsFolderFs.js';
import { NoteRepository } from '../notes/noteRepository.js';
import { NoteService } from '../notes/noteService.js';
import { ProjectRepository } from '../projects/projectRepository.js';
import { SessionService } from '../sessions/sessionService.js';
import { DataStoreRepository } from '../stores/dataStoreRepository.js';
import { DataStoreService } from '../stores/dataStoreService.js';
import { WorkingStateService } from '../workingState/workingStateService.js';
import { startServer } from './server.js';

let root: string;
let repository: string;
let server: Awaited<ReturnType<typeof startServer>>;
let sessions: SessionService;
let managers: ManagerService;
let harness: FakeHarness;
let projects: ProjectRepository;
const openClients: Client[] = [];

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'of-session-limits-')));
  repository = makeRepo();
  const db = openDatabase(':memory:');
  const bus = new EventBus();
  harness = new FakeHarness();
  sessions = new SessionService({ db, bus, harnesses: [harness], baseUrl: 'http://127.0.0.1:0', worktreesRoot: root, submitKeystrokeDelayMs: 0 });
  const managerRepo = new ManagerRepository(db);
  const pulseScheduler = new PulseScheduler({ managers: managerRepo, sessions, bus });
  managers = new ManagerService({ managers: managerRepo, sessions, bus, scheduler: pulseScheduler });
  const approvals = new ApprovalService({ db, bus });
  const modelTable = { ...DEFAULT_MODEL_TABLE };
  const storeRepo = new DataStoreRepository(db);
  const stores = new DataStoreService({ repo: storeRepo, db, clock: () => new Date().toISOString(), newId });
  projects = new ProjectRepository(db);
  const noteRepo = new NoteRepository(db);
  const notes = new NoteService({ repo: noteRepo, db, expandMentions, clock: () => new Date().toISOString(), newId });
  const docs = new DocsFolderService({ notes, noteRepo, projects, fs: nodeDocsFolderFs, clock: () => new Date().toISOString() });
  const workingStates = new WorkingStateService({ db, clock: () => new Date().toISOString(), stateRoot: join(root, 'state'), maxBytes: 6144 });
  const mcp = createMcpHandler({ knowledgeSearch: knowledgeSearchFor(db), governanceQueue: governanceQueueFor(db), sessions, approvals, managers, pulseScheduler, modelTable, stores, storeRepo, notes, noteRepo, docs, projects, workingStates, worktreesRoot: root });
  server = await startServer({ host: '127.0.0.1', port: 0, adminToken: 'admin', sessions, approvals, managers, pulseScheduler, bus, modelTable, modelConfigPath: join(root, 'config.json'), mcp });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(openClients.splice(0).map((client) => client.close()));
  await server.close();
  rmSync(root, { recursive: true, force: true });
  rmSync(repository, { recursive: true, force: true });
});

const makeDirectory = (name = 'work') => {
  const directory = join(root, `${name}-${newId()}`);
  mkdirSync(directory);
  return directory;
};

const createProject = () => {
  const id = newId();
  projects.insert({ id, name: 'Invented project', docsFolderPath: null, createdAt: new Date().toISOString() });
  return id;
};

const specOf = (name: string, fields: { projectId?: string; parentId?: string; role?: string } = {}) =>
  ({ directory: makeDirectory(), name, emoji: '🤖', harness: 'fake' as const, ...fields });
const createSession = (name: string, fields: Parameters<typeof specOf>[1] = {}) => sessions.create(specOf(name, fields));
const createChildren = async (parentId: string, count: number) => {
  const children: Session[] = [];
  for (let index = 0; index < count; index++) children.push(await createSession(`Child ${newId()}`, { parentId }));
  return children;
};
const createManager = (name: string, projectId = createProject()) =>
  managers.createManagerSession({ ...specOf(name, { projectId }), manager: { mission: 'Keep the invented backlog moving.', childrenCap: 8 } });

async function request(method: 'POST' | 'PATCH', path: string, body: unknown) {
  const response = await fetch(`${server.url}${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer admin' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as { id?: string; error?: unknown; code?: string; message?: string } };
}
const postSession = (name: string, fields: Parameters<typeof specOf>[1] = {}) => request('POST', '/api/sessions', specOf(name, fields));
const rename = (id: string, patch: { name?: string; emoji?: string }) => request('PATCH', `/api/sessions/${id}`, patch);

async function spawnAs(caller: Session, name = `Child ${newId()}`) {
  const launch = harness.launches.find((candidate) => candidate.sessionId === caller.id)!;
  const directory = join(caller.directory, newId());
  mkdirSync(directory);
  const client = new Client({ name: 'test', version: '0.0.0' });
  openClients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${launch.mcpToken}` } } }));
  const result = (await client.callTool({ name: 'create_session', arguments: { model: 'sonnet', name, directory, allow_duplicate: true } })) as { isError?: boolean; content: { text: string }[] };
  return { isError: result.isError === true, text: result.content[0]!.text };
}

const branchesOfRepository = () => execFileSync('git', ['branch', '--list', '--format=%(refname:short)'], { cwd: repository, encoding: 'utf8' }).trim().split('\n');
const worktreeSpec = (branchName: string, parentId: string, name = `Child ${branchName}`) => ({ ...specOf(name, { parentId }), repoPath: repository, branchName });
const codeOf = (promise: Promise<unknown>) => promise.then(() => 'created', (error: { code?: string }) => error.code);

describe('the global children cap', () => {
  it('is reached by two managers of different projects together, and refuses the 13th child', async () => {
    const [firstManager, secondManager] = [await createManager('Lead one'), await createManager('Lead two')];
    await createChildren(firstManager.id, 6);
    await createChildren(secondManager.id, 5);

    const twelfth = await spawnAs(secondManager);
    const thirteenth = await spawnAs(firstManager);

    expect(twelfth.isError).toBe(false);
    expect(thirteenth.text).toContain('error children_cap: global children cap reached (12/12)');
  });

  it('refuses a child posted over REST at the cap, and accepts it one below', async () => {
    const parent = await createSession('Root');
    await createChildren(parent.id, 11);

    const belowCap = await postSession('Twelfth', { parentId: parent.id });
    const atCap = await postSession('Thirteenth', { parentId: parent.id });

    expect(belowCap.status).toBe(201);
    expect(atCap.status).toBe(409);
    expect(JSON.stringify(atCap.body)).toContain('children_cap');
  });

  it('leaves a session without a parent and the arbiter out of the cap', async () => {
    const parent = await createSession('Root');
    await createChildren(parent.id, 11);
    await createSession('Arbiter', { parentId: parent.id, role: ARBITER_ROLE });
    await createSession('Twelfth', { parentId: parent.id });

    expect((await postSession('Another root')).status).toBe(201);
    expect(await codeOf(createSession('Arbiter two', { parentId: parent.id, role: ARBITER_ROLE }))).toBe('created');
  });

  it('refuses a 13th child while the 12 closed ones all wait for an automatic restart', async () => {
    const parent = await createSession('Root');
    for (const child of await createChildren(parent.id, 12)) {
      await sessions.close(child.id);
      sessions.setRestartPending(child.id, true);
    }

    expect(await codeOf(createSession('Thirteenth', { parentId: parent.id }))).toBe('children_cap');
  });

  it('frees a place when a child closes', async () => {
    const parent = await createSession('Root');
    const [firstChild] = await createChildren(parent.id, 12);

    await sessions.close(firstChild!.id);

    expect(await codeOf(createSession('Replacement', { parentId: parent.id }))).toBe('created');
  });

  it('refuses a worktree child at the cap before any worktree is created', async () => {
    const parent = await createSession('Root');
    await createChildren(parent.id, 12);

    const code = await codeOf(sessions.createInWorktree(worktreeSpec('task-over-cap', parent.id)));

    expect(code).toBe('children_cap');
    expect(branchesOfRepository()).toEqual(['main']);
  });

  it('checks again before the insert when two worktree children race for the last place', async () => {
    const parent = await createSession('Root');
    await createChildren(parent.id, 11);

    const codes = await Promise.all(['task-a', 'task-b'].map((branch) => codeOf(sessions.createInWorktree(worktreeSpec(branch, parent.id)))));

    expect(codes.sort()).toEqual(['children_cap', 'created']);
    expect(sessions.list().filter((session) => session.parentId === parent.id)).toHaveLength(12);
  });
});

describe('the name of an open session', () => {
  it('is refused to another session of the same project, ignoring case and outer spaces, naming only the holder', async () => {
    const projectId = createProject();
    const holder = await createSession('Builder', { projectId });

    const refused = await postSession('  bUILDER ', { projectId });

    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toContain('session_name_taken');
    expect(JSON.stringify(refused.body)).toContain(holder.id);
    expect(JSON.stringify(refused.body).toLowerCase()).not.toContain('builder');
    expect(sessions.list()).toHaveLength(1);
  });

  it('is free in another project', async () => {
    await createSession('Builder', { projectId: createProject() });

    expect((await postSession('Builder', { projectId: createProject() })).status).toBe(201);
  });

  it('is compared between sessions that have no project', async () => {
    await createSession('Builder');

    expect(await codeOf(createSession('builder'))).toBe('session_name_taken');
    expect(await codeOf(createSession('Builder', { projectId: createProject() }))).toBe('created');
  });

  it('is free again once its holder is closed', async () => {
    const holder = await createSession('Builder');

    await sessions.close(holder.id);

    expect(await codeOf(createSession('Builder'))).toBe('created');
  });

  it('is refused to create_session', async () => {
    const lead = await createSession('Lead');
    await createSession('Builder');

    const refused = await spawnAs(lead, 'builder');

    expect(refused.text).toContain('error session_name_taken');
  });

  it('is refused to a manager posted over REST', async () => {
    await createSession('Lead');

    const refused = await request('POST', '/api/sessions', { ...specOf('lead'), manager: { mission: 'Keep the invented backlog moving.', childrenCap: 2 } });

    expect(JSON.stringify(refused.body)).toContain('session_name_taken');
  });

  it('is refused before any worktree is created', async () => {
    const parent = await createSession('Root');
    await createSession('Builder');

    const code = await codeOf(sessions.createInWorktree(worktreeSpec('task-taken', parent.id, 'Builder')));

    expect(code).toBe('session_name_taken');
    expect(branchesOfRepository()).toEqual(['main']);
  });

  it('is checked again before the insert when two creations race for it', async () => {
    const parent = await createSession('Root');

    const codes = await Promise.all(['task-c', 'task-d'].map((branch) => codeOf(sessions.createInWorktree(worktreeSpec(branch, parent.id, 'Builder')))));

    expect(codes.sort()).toEqual(['created', 'session_name_taken']);
    expect(sessions.list().filter((session) => session.name === 'Builder')).toHaveLength(1);
  });

  it('refuses a rename to it and keeps the old name', async () => {
    await createSession('Builder');
    const other = await createSession('Reviewer');

    const refused = await rename(other.id, { name: 'BUILDER' });

    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toContain('session_name_taken');
    expect(sessions.get(other.id)!.name).toBe('Reviewer');
  });

  it('accepts a rename to a free name, to another casing of its own, and of a closed session', async () => {
    const builder = await createSession('Builder');
    const reviewer = await createSession('Reviewer');

    expect((await rename(builder.id, { name: 'builder' })).status).toBe(200);
    expect((await rename(reviewer.id, { name: 'Tester' })).status).toBe(200);
    await sessions.close(reviewer.id);
    expect((await rename(reviewer.id, { name: 'Builder' })).status).toBe(200);
  });

  it('never refuses a reopen, and leaves the existing duplicate editable', async () => {
    const first = await createSession('Builder');
    await sessions.close(first.id);
    await createSession('Builder');

    await sessions.reopen(first.id);

    expect(sessions.get(first.id)!.state).not.toBe('closed');
    expect((await rename(first.id, { name: 'Builder', emoji: '🔧' })).status).toBe(200);
  });

  it('does not concern the arbiter the daemon names', async () => {
    const parent = await createSession('Root');
    await createSession('Arbiter T1', { parentId: parent.id, role: ARBITER_ROLE });

    expect(await codeOf(createSession('Arbiter T1'))).toBe('created');
    expect(await codeOf(createSession('arbiter t1', { parentId: parent.id, role: ARBITER_ROLE }))).toBe('created');
  });
});
