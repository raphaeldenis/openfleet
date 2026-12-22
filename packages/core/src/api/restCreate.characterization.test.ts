import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.js';
import { EventBus } from '../events/eventBus.js';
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
let server: Awaited<ReturnType<typeof startServer>>;
let sessions: SessionService;
let managers: ManagerService;
let harness: FakeHarness;

beforeEach(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'of-rest-create-char-')));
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
  const projects = new ProjectRepository(db);
  const noteRepo = new NoteRepository(db);
  const notes = new NoteService({ repo: noteRepo, db, expandMentions, clock: () => new Date().toISOString(), newId });
  const docs = new DocsFolderService({ notes, noteRepo, projects, fs: nodeDocsFolderFs, clock: () => new Date().toISOString() });
  const workingStates = new WorkingStateService({ db, clock: () => new Date().toISOString(), stateRoot: join(root, 'state'), maxBytes: 6144 });
  const mcp = createMcpHandler({ knowledgeSearch: knowledgeSearchFor(db), governanceQueue: governanceQueueFor(db), sessions, approvals, managers, pulseScheduler, modelTable, stores, storeRepo, notes, noteRepo, docs, projects, workingStates, worktreesRoot: root });
  server = await startServer({ host: '127.0.0.1', port: 0, adminToken: 'admin', sessions, approvals, managers, pulseScheduler, bus, modelTable, modelConfigPath: join(root, 'config.json'), mcp });
});
afterEach(async () => {
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

const makeDirectory = (name: string) => {
  const directory = join(root, name);
  mkdirSync(directory);
  return directory;
};

async function request(method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown) {
  const response = await fetch(`${server.url}${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer admin' },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const postSession = (fields: Record<string, unknown>) => request('POST', '/api/sessions', { directory: makeDirectory(`work-${newId()}`), name: 'Builder', harness: 'fake', ...fields });
const managerSpec = { mission: 'Keep the invented backlog moving.', childrenCap: 2 };

describe('POST /api/sessions with role "manager" and no manager spec', () => {
  it('creates a session with the manager role and no manager record', async () => {
    const created = await postSession({ role: 'manager' });

    const sessionId = created.body.id as string;
    expect(created.status).toBe(201);
    expect(sessions.get(sessionId)!.role).toBe('manager');
    expect(managers.get(sessionId)).toBeUndefined();
    expect((await request('GET', `/api/managers/${sessionId}`)).status).toBe(404);
  });
});

describe('attended', () => {
  it('is stored for a manager created over REST without a parent', async () => {
    const created = await postSession({ manager: managerSpec, attended: true });

    expect(created.status).toBe(201);
    expect(sessions.get(created.body.id as string)!.attended).toBe(true);
  });

  it.each([
    { misuse: 'a session that is no manager', fields: { attended: true } },
    { misuse: 'a manager with a parent', fields: { attended: true, manager: managerSpec, parentId: 'invented-parent' } },
  ])('is refused by REST with a 400 for $misuse', async ({ fields }) => {
    const refused = await postSession(fields);

    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).toContain('attended applies only to a manager created without a parent');
    expect(sessions.list()).toEqual([]);
  });

  it.each([
    { misuse: 'a session that is no manager', fields: {}, hasParent: false },
    { misuse: 'a manager with a parent', fields: { role: 'manager' }, hasParent: true },
  ])('is dropped without an error by the service for $misuse', async ({ fields, hasParent }) => {
    const parent = hasParent ? await sessions.create({ directory: makeDirectory('lead'), name: 'Lead', emoji: '🧭', harness: 'fake' }) : undefined;
    const session = await sessions.create({ directory: makeDirectory('work'), name: 'Builder', emoji: '🤖', harness: 'fake', attended: true, parentId: parent?.id, ...fields });

    expect(sessions.get(session.id)!.attended).toBeUndefined();
  });

  it('is never set by create_session, even when the caller passes it', async () => {
    await sessions.create({ directory: makeDirectory('lead'), name: 'Lead', emoji: '🧭', harness: 'fake' });
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${harness.launches[0]!.mcpToken}` } } }));

    const result = (await client.callTool({ name: 'create_session', arguments: { name: 'Child', directory: makeDirectory('child'), attended: true, manager: { mission: managerSpec.mission, children_cap: 1 } } })) as { isError?: boolean; content: { text: string }[] };

    expect(result.isError).toBeFalsy();
    const childId = (JSON.parse(result.content[0]!.text) as { id: string }).id;
    expect(sessions.get(childId)!.role).toBe('manager');
    expect(sessions.get(childId)!.attended).toBeUndefined();
  });

  it.each(['sessions', 'managers'])('cannot be changed through a PATCH on /api/%s/:id', async (family) => {
    const created = await postSession({ manager: managerSpec });
    const sessionId = created.body.id as string;

    const refused = await request('PATCH', `/api/${family}/${sessionId}`, { attended: true });

    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ error: 'invalid_body', message: 'attended is immutable after creation.' });
    expect(sessions.get(sessionId)!.attended).toBeUndefined();
  });
});
