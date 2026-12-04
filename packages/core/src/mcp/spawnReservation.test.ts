import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { OpenFleetError } from '@openfleet/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startServer } from '../api/server.js';
import { openDatabase } from '../db/database.js';
import { EventBus } from '../events/eventBus.js';
import { ApprovalService } from '../governance/approvalService.js';
import { governanceQueueFor } from '../governance/governanceQueueFor.testkit.js';
import { BinaryHealthCheck, type VersionProbeResult } from '../harness/binaryHealth.js';
import { FakeHarness } from '../harness/fakeHarness.js';
import { newId } from '../ids.js';
import { ManagerRepository } from '../managers/managerRepository.js';
import { ManagerService } from '../managers/managerService.js';
import { PulseScheduler } from '../managers/pulseScheduler.js';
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
import { knowledgeSearchFor } from './knowledgeTools.testkit.js';
import { createMcpHandler } from './mcpServer.js';

const WORKTREES_ROOT = '/tmp/of-wt';
const REFUSAL_MESSAGE = 'this directory is not allowed for this harness.';
mkdirSync(WORKTREES_ROOT, { recursive: true });

class HarnessWithBinaryThatMayRefuse extends FakeHarness {
  refusal: OpenFleetError | undefined;
  pinnedBinary: string | undefined;
  binaryPath(): string | undefined { return this.pinnedBinary; }
  async refusalOf(): Promise<OpenFleetError | undefined> { return this.refusal; }
}

let server: Awaited<ReturnType<typeof startServer>>;
let sessions: SessionService;
let harness: HarnessWithBinaryThatMayRefuse;
let probe: ReturnType<typeof vi.fn<(path: string) => Promise<VersionProbeResult>>>;
let managerToken: string;
let createdDirectories: string[] = [];

beforeEach(async () => {
  const db = openDatabase(':memory:');
  const bus = new EventBus();
  harness = new HarnessWithBinaryThatMayRefuse();
  probe = vi.fn(async (_path: string): Promise<VersionProbeResult> => ({ exitCode: 0, stdout: "1.0.0", stderr: "" }));
  sessions = new SessionService({ db, bus, harnesses: [harness], baseUrl: 'http://127.0.0.1:0', worktreesRoot: WORKTREES_ROOT, submitKeystrokeDelayMs: 0, binaryHealth: new BinaryHealthCheck({ run: probe }) });
  const managerRepo = new ManagerRepository(db);
  const pulseScheduler = new PulseScheduler({ managers: managerRepo, sessions, bus });
  const managers = new ManagerService({ managers: managerRepo, sessions, bus, scheduler: pulseScheduler });
  const approvals = new ApprovalService({ db, bus });
  const modelTable = { ...DEFAULT_MODEL_TABLE };
  const storeRepo = new DataStoreRepository(db);
  const stores = new DataStoreService({ repo: storeRepo, db, clock: () => new Date().toISOString(), newId });
  const projects = new ProjectRepository(db);
  const noteRepo = new NoteRepository(db);
  const notes = new NoteService({ repo: noteRepo, db, expandMentions, clock: () => new Date().toISOString(), newId });
  const docs = new DocsFolderService({ notes, noteRepo, projects, fs: nodeDocsFolderFs, clock: () => new Date().toISOString() });
  server = await startServer({ host: '127.0.0.1', port: 0, adminToken: 'admin', sessions, approvals, managers, pulseScheduler, bus, modelTable, modelConfigPath: '/tmp/of-unused/config.json', mcp: createMcpHandler({ knowledgeSearch: knowledgeSearchFor(db), governanceQueue: governanceQueueFor(db), sessions, approvals, managers, pulseScheduler, modelTable, stores, storeRepo, notes, noteRepo, docs, projects, workingStates: new WorkingStateService({ db, clock: () => new Date().toISOString(), stateRoot: '/tmp/of-unused/state', maxBytes: 6144 }), worktreesRoot: WORKTREES_ROOT }) });
  const managerDirectory = mkdtempSync(join(WORKTREES_ROOT, 'manager-'));
  createdDirectories.push(managerDirectory);
  await sessions.create({ directory: managerDirectory, name: 'Lead', harness: 'fake', emoji: '🧭' });
  managerToken = harness.launches[0]!.mcpToken;
  harness.pinnedBinary = '/pinned/bin/gemini';
});
afterEach(async () => {
  await server.close();
  createdDirectories.forEach((directory) => rmSync(directory, { recursive: true, force: true }));
  createdDirectories = [];
});

async function createChildThroughMcp(): Promise<{ isError?: boolean; content: { text: string }[] }> {
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${managerToken}` } } }));
  const childDirectory = mkdtempSync(join(WORKTREES_ROOT, 'child-'));
  createdDirectories.push(childDirectory);
  return (await client.callTool({ name: 'create_session', arguments: { name: 'Child', directory: childDirectory } })) as { isError?: boolean; content: { text: string }[] };
}

describe('create_session through the MCP tool for a harness that refuses the directory', () => {
  it('refuses before the binary is probed, and creates no session', async () => {
    harness.refusal = new OpenFleetError('invalid_body', REFUSAL_MESSAGE);
    const sessionsBefore = sessions.list().length;

    const result = await createChildThroughMcp();

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain(REFUSAL_MESSAGE);
    expect(probe).not.toHaveBeenCalled();
    expect(sessions.list()).toHaveLength(sessionsBefore);
  });

  it('probes the binary once and creates the session when the harness accepts', async () => {
    const result = await createChildThroughMcp();

    expect(result.isError).not.toBe(true);
    expect(probe).toHaveBeenCalledTimes(1);
  });
});
