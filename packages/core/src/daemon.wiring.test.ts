import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { Server } from 'node:http';
import { join } from 'node:path';
import { E2E_FLAG_ENV, E2E_FLAG_ON } from '@openfleet/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LONG_WALL_CLOCK_WAIT_MS } from './__testing__/wallClockWait.js';
import { loadConfig, type Config } from './config.js';
import { startDaemon, type Daemon, type DaemonOptions } from './daemon.js';
import { defaultCommandPolicySettings } from './policy/commandPolicySettings.js';
import { openDatabase } from './db/database.js';
import { ArbiterRunner } from './escalation/arbiterRunner.js';
import { makeRepo } from './git/testRepo.js';
import { createFakeGemini, SESSION_ID as GEMINI_SESSION_ID, startHookServer, waitFor } from './harness/geminiCli/geminiCli.testkit.js';
import { sessionHomeFor } from './harness/geminiCli/geminiHome.js';
import { ManagerRepository } from './managers/managerRepository.js';
import { PulseScheduler } from './managers/pulseScheduler.js';
import { SessionRepository } from './sessions/sessionRepository.js';
import { SessionService } from './sessions/sessionService.js';
import { createTempDirTracker } from './tempDirTracker.js';
import { TranscriptUsageIngestion } from './usage/transcriptUsageIngestion.js';

const tempDirs = createTempDirTracker();
let daemon: Daemon | undefined;
let adminToken: string;
let bootedConfig: Config;

async function bootDaemon(configJson?: object, { seedPreviousRun, e2e = true, commandPolicy, usageIngestion }: { seedPreviousRun?: (config: Config) => void; e2e?: boolean; commandPolicy?: DaemonOptions['commandPolicy']; usageIngestion?: boolean } = {}): Promise<Daemon> {
  const home = tempDirs.make('of-daemon-wiring-');
  if (configJson) writeFileSync(join(home, 'config.json'), JSON.stringify(configJson));
  const config = loadConfig({ OPENFLEET_HOME: home, OPENFLEET_PORT: '0', ...(e2e ? { [E2E_FLAG_ENV]: E2E_FLAG_ON } : {}) });
  seedPreviousRun?.(config);
  bootedConfig = config;
  adminToken = config.adminToken;
  daemon = await startDaemon(config, { commandPolicy, usageIngestion });
  return daemon;
}
afterEach(async () => { vi.restoreAllMocks(); await daemon?.close(); daemon = undefined; tempDirs.removeAll(); });

const api = (path: string, init: RequestInit = {}) => fetch(`${daemon!.server.url}${path}`, { ...init, headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}`, ...(init.headers ?? {}) } });
const createSession = async (extra: Record<string, unknown> = {}) => (await (await api('/api/sessions', { method: 'POST', body: JSON.stringify({ directory: '/tmp', name: 'Boss', harness: 'fake', emoji: '🤖', ...extra }) })).json()) as { id: string };
const hookTokenOf = (sessionId: string) => (daemon!.db.prepare('SELECT hook_token FROM sessions WHERE id = ?').get(sessionId) as { hook_token: string }).hook_token;
const postHook = async (sessionId: string, body: Record<string, unknown>) => {
  const response = await fetch(`${daemon!.server.url}/hooks/${hookTokenOf(sessionId)}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session_id: 'c', ...body }) });
  return response.json() as Promise<{ decision?: string; hookSpecificOutput?: { additionalContext: string } }>;
};

async function firstWsFrame(): Promise<{ workingStateMaxAgeMinutes?: number; managers: { pulseSeconds: number }[] }> {
  const { ticket } = (await (await api('/api/ws-ticket', { method: 'POST' })).json()) as { ticket: string };
  const ws = new WebSocket(`${daemon!.server.url.replace('http', 'ws')}/ws?ticket=${ticket}`);
  const frame = await new Promise<string>((resolve) => ws.addEventListener('message', (message) => resolve(String(message.data)), { once: true }));
  ws.close();
  return JSON.parse(frame);
}

describe('usage ingestion at the Stop hook is opt-in', () => {
  const stopOfNewSession = async () => {
    const { id } = await createSession();
    await postHook(id, { hook_event_name: 'Stop' });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    return id;
  };

  it('ingests nothing when the daemon boots without the option', async () => {
    const ingestAtStop = vi.spyOn(TranscriptUsageIngestion.prototype, 'ingestAtStop').mockImplementation(() => {});
    await bootDaemon();

    await stopOfNewSession();

    expect(ingestAtStop).not.toHaveBeenCalled();
  });

  it('ingests the transcript of the session at its Stop when the option is on', async () => {
    const ingestAtStop = vi.spyOn(TranscriptUsageIngestion.prototype, 'ingestAtStop').mockImplementation(() => {});
    await bootDaemon(undefined, { usageIngestion: true });

    const sessionId = await stopOfNewSession();

    expect(ingestAtStop.mock.calls).toEqual([[sessionId]]);
  });

  it('forgets the cursor of a session when it closes', async () => {
    const forget = vi.spyOn(TranscriptUsageIngestion.prototype, 'forget');
    await bootDaemon(undefined, { usageIngestion: true });
    const { id } = await createSession();

    await api(`/api/sessions/${id}/close`, { method: 'POST', body: JSON.stringify({}) });

    expect(forget.mock.calls).toEqual([[id]]);
  });
});

describe('operator gets every daemon feature when the daemon boots from its config', () => {
  it('offers neither the fake harness nor the fake-output route unless the e2e flag is set (AUD-18)', async () => {
    await bootDaemon(undefined, { e2e: false });

    const created = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ directory: '/tmp', name: 'Boss', harness: 'fake', emoji: '🤖' }) });
    const fakeOutput = await api('/api/sessions/any/fake-output', { method: 'POST', body: JSON.stringify({ data: 'x' }) });

    expect(created.status).toBe(400);
    expect(await created.json()).toMatchObject({ error: 'unknown_harness', detail: expect.stringContaining('fake') });
    expect(fakeOutput.status).toBe(404);
    expect(await (await api('/api/sessions')).json()).toEqual([]);
  });

  it('leaves no git worktree or branch behind when the requested harness is not registered (AUD-18)', async () => {
    await bootDaemon(undefined, { e2e: false });
    const repoPath = makeRepo();

    const created = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ directory: repoPath, name: 'Boss', harness: 'fake', emoji: '🤖', repoPath, branchName: 'task/CCM-9' }) });

    expect(created.status).toBe(400);
    expect(existsSync(bootedConfig.worktreesRoot) ? readdirSync(bootedConfig.worktreesRoot) : []).toEqual([]);
    expect(execFileSync('git', ['-C', repoPath, 'branch', '--list', 'task/CCM-9'], { encoding: 'utf8' })).toBe('');
  });

  it('logs one warning at boot when the e2e test surface is enabled, and none when it is off', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await bootDaemon(undefined, { e2e: false });
    await daemon!.close();
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('e2e test surface enabled'));

    await bootDaemon(undefined, { e2e: true });

    const e2eWarnings = warn.mock.calls.filter(([line]) => String(line).includes('e2e test surface enabled (OPENFLEET_E2E=1): fake harness, fake-output route and fake-propose-law route are registered'));
    expect(e2eWarnings).toHaveLength(1);
  });

  it('refuses the end of a turn that has no working state', async () => {
    await bootDaemon();
    const session = await createSession();
    await postHook(session.id, { hook_event_name: 'UserPromptSubmit' });

    const answer = await postHook(session.id, { hook_event_name: 'Stop' });

    expect(answer.decision).toBe('block');
  });

  it('gives a cleared session its working state back as additional context', async () => {
    await bootDaemon();
    const session = await createSession();

    const answer = await postHook(session.id, { hook_event_name: 'SessionStart', source: 'clear' });

    expect(answer.hookSpecificOutput?.additionalContext).toBeTruthy();
  });

  it('serves the working-state route (a session without state answers no_state, not a missing route)', async () => {
    await bootDaemon();
    const session = await createSession();

    const response = await api(`/api/sessions/${session.id}/working-state`);

    expect((await response.json())).toMatchObject({ error: 'no_state', kind: 'not_found', retry: 'never' });
  });

  it('tells connected clients the working-state max age configured in config.json', async () => {
    await bootDaemon({ workingState: { maxAgeMinutes: 45 } });

    const snapshot = await firstWsFrame();

    expect(snapshot.workingStateMaxAgeMinutes).toBe(45);
  });

  it('serves the todos a session made through its hooks, and lists them in the snapshot of a connecting client', async () => {
    await bootDaemon();
    const session = await createSession();
    await postHook(session.id, { hook_event_name: 'PostToolUse', tool_name: 'TaskCreate', tool_use_id: 'toolu_1', tool_input: { subject: 'Wire it' }, tool_response: { task: { id: '1', subject: 'Wire it' } } });

    const todos = await (await api(`/api/sessions/${session.id}/todos`)).json();
    const snapshot = await firstWsFrame() as { todoSummaries?: { sessionId: string }[] };

    expect(todos).toMatchObject({ sessionId: session.id, items: [{ id: '1', content: 'Wire it', status: 'pending' }], counts: { total: 1, pending: 1 } });
    expect(snapshot.todoSummaries?.map((summary) => summary.sessionId)).toEqual([session.id]);
  });

  it('gives a manager created without a pulse the configured default heartbeat', async () => {
    await bootDaemon({ managers: { heartbeatDefaultSeconds: 777 } });

    await createSession({ name: 'Lead', manager: { childrenCap: 1, mission: 'x' } });
    const snapshot = await firstWsFrame();

    expect(snapshot.managers[0]?.pulseSeconds).toBe(777);
  });

  it('records a design link typed by the human as a handover and reminds the agent to note it', async () => {
    await bootDaemon();
    const session = await createSession();
    const designLink = 'https://claude.ai/design/abc123XYZ';

    const answer = await postHook(session.id, { hook_event_name: 'UserPromptSubmit', prompt: `Here is the design ${designLink} please build it` });
    const handovers = (await (await api(`/api/sessions/${session.id}/handovers`)).json()) as { kind: string; value: string }[];

    expect(handovers).toEqual([expect.objectContaining({ kind: 'design_link', value: designLink })]);
    expect(answer.hookSpecificOutput?.additionalContext).toContain(`Handover recorded: ${designLink}`);
  });

  it('lets an agent replace its working state through the MCP route', async () => {
    await bootDaemon();
    const session = await createSession();
    const mcpToken = (daemon!.db.prepare('SELECT mcp_token FROM sessions WHERE id = ?').get(session.id) as { mcp_token: string }).mcp_token;
    const client = new Client({ name: 'wiring-test', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${daemon!.server.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${mcpToken}` } } }));

    await client.callTool({ name: 'update_working_state', arguments: { plan: ['ship the wiring'], todo: [], remaining: [], questions_for_human: [], internal_questions: [], blockers: [] } });
    const stored = (await (await api(`/api/sessions/${session.id}/working-state`)).json()) as { plan?: string[] };
    await client.close();

    expect(stored.plan).toEqual(['ship the wiring']);
  });
});

const seedProject = () => daemon!.db.prepare("INSERT INTO projects (id, name, docs_folder_path, created_at) VALUES ('p1', 'One', NULL, 't0')").run();
const assignProject = (sessionId: string) => daemon!.db.prepare("UPDATE sessions SET project_id = 'p1' WHERE id = ?").run(sessionId);
const mcpTokenOf = (sessionId: string) => (daemon!.db.prepare('SELECT mcp_token FROM sessions WHERE id = ?').get(sessionId) as { mcp_token: string }).mcp_token;
const sessionStateOf = (sessionId: string) => (daemon!.db.prepare('SELECT state FROM sessions WHERE id = ?').get(sessionId) as { state: string }).state;

async function connectMcp(sessionId: string) {
  const client = new Client({ name: 'wiring-test', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${daemon!.server.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${mcpTokenOf(sessionId)}` } } }));
  return client;
}
async function callMcpTool<T = Record<string, unknown>>(sessionId: string, name: string, args: Record<string, unknown> = {}): Promise<T> {
  const client = await connectMcp(sessionId);
  const result = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  await client.close();
  const text = result.content[0]!.text;
  if (result.isError) throw new Error(`${name} failed: ${text}`);
  return JSON.parse(text) as T;
}

async function openWsFrames() {
  const { ticket } = (await (await api('/api/ws-ticket', { method: 'POST' })).json()) as { ticket: string };
  const ws = new WebSocket(`${daemon!.server.url.replace('http', 'ws')}/ws?ticket=${ticket}`);
  const frames: { type: string }[] = [];
  ws.addEventListener('message', (message) => frames.push(JSON.parse(String(message.data))));
  await new Promise((resolve) => ws.addEventListener('open', resolve, { once: true }));
  const waitForFrame = (type: string) => vi.waitFor(() => { const frame = frames.find((candidate) => candidate.type === type); if (!frame) throw new Error(`no ${type} frame yet`); return frame; }, { timeout: LONG_WALL_CLOCK_WAIT_MS, interval: 25 });
  return { waitForFrame, close: () => ws.close() };
}

const childDirectoryUnderWorktreesRoot = (name: string) => { const directory = join(bootedConfig.worktreesRoot, name); mkdirSync(directory, { recursive: true }); return directory; };
const createRootSession = async () => { const session = await createSession(); assignProject(session.id); return session; };
const spawnManagerThroughMcp = (parentId: string, { pulseSeconds = 3600 }: { pulseSeconds?: number } = {}) =>
  callMcpTool<{ id: string }>(parentId, 'create_session', { directory: childDirectoryUnderWorktreesRoot('lead'), name: 'Lead', manager: { pulse_seconds: pulseSeconds, children_cap: 2, mission: 'lead the fleet' } });

describe('operator reaches every REST surface of a booted daemon', () => {
  it('lists the projects', async () => {
    await bootDaemon();
    seedProject();

    const page = (await (await api('/api/projects')).json()) as { items: { name: string }[] };

    expect(page.items.map((project) => project.name)).toEqual(['One']);
  });

  it('creates and lists notes (notes, note repository and docs folder are all wired)', async () => {
    await bootDaemon();
    seedProject();

    const created = await api('/api/notes', { method: 'POST', body: JSON.stringify({ projectId: 'p1', title: 'Plan', bodyMd: '# plan' }) });
    const listed = (await (await api('/api/notes?projectId=p1')).json()) as { total: number };

    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ title: 'Plan', docsRelativePath: null });
    expect(listed.total).toBe(1);
  });

  it('creates and lists data stores (data store service and repository are both wired)', async () => {
    await bootDaemon();
    seedProject();

    const created = await api('/api/data-stores', { method: 'POST', body: JSON.stringify({ projectId: 'p1', displayName: 'Inventory' }) });
    const listed = (await (await api('/api/data-stores?projectId=p1')).json()) as { items: { displayName: string }[] };

    expect(created.status).toBe(201);
    expect(listed.items.map((store) => store.displayName)).toEqual(['Inventory']);
  });

  it('serves the model table configured in config.json', async () => {
    await bootDaemon({ models: { haiku: 'claude-haiku-from-config' } });

    const models = (await (await api('/api/models')).json()) as { haiku: string };

    expect(models.haiku).toBe('claude-haiku-from-config');
  });

  it('persists a model change into config.json under the daemon home', async () => {
    await bootDaemon();

    const response = await api('/api/models', { method: 'PUT', body: JSON.stringify({ sonnet: 'claude-sonnet-from-put' }) });

    expect(response.status).toBe(200);
    expect(JSON.parse(readFileSync(join(bootedConfig.home, 'config.json'), 'utf8')).models.sonnet).toBe('claude-sonnet-from-put');
  });

  it('pulses a manager on demand', async () => {
    await bootDaemon();
    const lead = await createSession({ name: 'Lead', manager: { childrenCap: 1, mission: 'x' } });

    const response = await api(`/api/managers/${lead.id}/pulse`, { method: 'POST' });

    expect(response.status).toBe(200);
  });
});

describe('agent reaches every MCP tool family of a booted daemon', () => {
  it('reads and writes notes', async () => {
    await bootDaemon();
    seedProject();
    const session = await createRootSession();

    await callMcpTool(session.id, 'create_note', { title: 'Plan', body_md: '# plan' });
    const listed = await callMcpTool<{ count: number }>(session.id, 'list_notes');

    expect(listed.count).toBe(1);
  });

  it('creates, describes and queries a data store', async () => {
    await bootDaemon();
    seedProject();
    const session = await createRootSession();

    const store = await callMcpTool<{ id: string }>(session.id, 'create_data_store', { display_name: 'Inventory' });
    const described = await callMcpTool<{ displayName: string }>(session.id, 'describe_data_store', { store: store.id });
    const queried = await callMcpTool<{ count: number }>(session.id, 'query_data_store', { store: store.id });

    expect(described.displayName).toBe('Inventory');
    expect(queried.count).toBe(0);
  });

  it('spawns a manager and lets it pulse itself', async () => {
    await bootDaemon();
    const session = await createSession();
    const lead = await spawnManagerThroughMcp(session.id);

    const pulsed = await callMcpTool<{ pulsed: boolean }>(lead.id, 'pulse_now');

    expect(pulsed.pulsed).toBe(true);
  });

  it('resolves a model rung against the configured model table when spawning a child', async () => {
    await bootDaemon({ models: { opus: 'claude-opus-from-config' } });
    const session = await createSession();

    const child = await callMcpTool<{ model: string }>(session.id, 'create_session', { directory: childDirectoryUnderWorktreesRoot('worker'), name: 'Worker', model: 'opus' });

    expect(child.model).toBe('claude-opus-from-config');
  });

  it('shows the pending permission of a child to its parent (when the operator keeps the approval flow for unwatched sessions)', async () => {
    const settings = defaultCommandPolicySettings();
    await bootDaemon(undefined, { commandPolicy: { settings: { ...settings, unattended: { ...settings.unattended, askBecomesDeny: false } } } });
    const parent = await createSession();
    const child = await callMcpTool<{ id: string }>(parent.id, 'create_session', { directory: childDirectoryUnderWorktreesRoot('worker'), name: 'Worker' });
    const hookAnswer = postHook(child.id, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: {} });

    await vi.waitFor(async () => expect(((await (await api('/api/approvals')).json()) as unknown[]).length).toBe(1));
    const status = await callMcpTool<{ children: { pendingPermission?: { toolName: string } }[] }>(parent.id, 'get_argus_status');
    const [approval] = (await (await api('/api/approvals')).json()) as { id: string }[];
    await api(`/api/approvals/${approval!.id}/decide`, { method: 'POST', body: JSON.stringify({ behavior: 'allow' }) });
    await hookAnswer;

    expect(status.children[0]?.pendingPermission?.toolName).toBe('"Bash" (written by the child)');
  });
});

describe('manager links of a booted daemon', () => {
  const MANAGER_SPEC = { childrenCap: 1, mission: 'x' };
  const OWN_PROJECT_ID = '11111111-1111-4111-8111-111111111111';

  it('binds a table and links a note of the manager\'s own project', async () => {
    await bootDaemon();
    daemon!.db.prepare("INSERT INTO projects (id, name, docs_folder_path, created_at) VALUES (?, 'Own', NULL, 't0')").run(OWN_PROJECT_ID);
    const lead = await createSession({ name: 'Lead', projectId: OWN_PROJECT_ID, manager: MANAGER_SPEC });
    const store = (await (await api('/api/data-stores', { method: 'POST', body: JSON.stringify({ projectId: OWN_PROJECT_ID, displayName: 'Log' }) })).json()) as { id: string };
    const note = (await (await api('/api/notes', { method: 'POST', body: JSON.stringify({ projectId: OWN_PROJECT_ID, title: 'Mission', bodyMd: '# mission' }) })).json()) as { id: string };

    await callMcpTool(lead.id, 'set_argus_log_store', { store_id: store.id });
    const linked = await api(`/api/managers/${lead.id}`, { method: 'PATCH', body: JSON.stringify({ missionNoteId: note.id }) });

    expect(linked.status).toBe(200);
    const profile = (await (await api(`/api/managers/${lead.id}`)).json()) as { manager: { logStoreId?: string; missionNoteId?: string } };
    expect(profile.manager).toMatchObject({ logStoreId: store.id, missionNoteId: note.id });
  });
});

describe('manager heartbeat of a booted daemon', () => {
  it('announces a created manager to connected clients', async () => {
    await bootDaemon();
    const frames = await openWsFrames();

    const response = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ directory: '/tmp', name: 'Lead', harness: 'fake', emoji: '🤖', manager: { childrenCap: 1, mission: 'x' } }) });

    expect(response.status).toBeLessThan(300);
    await frames.waitForFrame('manager.created');
    frames.close();
  });

  it('pulses a manager one interval after its session changed state', async () => {
    await bootDaemon();
    const session = await createSession();
    const lead = await spawnManagerThroughMcp(session.id, { pulseSeconds: 1 });
    const frames = await openWsFrames();

    await postHook(lead.id, { hook_event_name: 'SessionStart', source: 'startup' });

    await frames.waitForFrame('manager.pulsed');
    frames.close();
  });
});

const OLD_TIMESTAMP = '2026-01-01T00:00:00.000Z';

type SeededSession = { id: string; state: string; createdAt?: string; parentId?: string; role?: string };
function seedPreviousRun(config: Config, { sessions = [], managerIds = [], pendingApprovalOf }: { sessions?: SeededSession[]; managerIds?: string[]; pendingApprovalOf?: string } = {}): void {
  const db = openDatabase(config.dbPath);
  const sessionRepository = new SessionRepository(db);
  for (const { id, state, createdAt = OLD_TIMESTAMP, parentId, role } of sessions) {
    sessionRepository.insert({ id, name: id, emoji: '🤖', directory: '/tmp', worktree: null, model: null, parent_id: parentId ?? null, role: role ?? null, harness: 'fake',
      state: state as never, state_since: OLD_TIMESTAMP, hook_token: `hook-${id}`, mcp_token: `mcp-${id}`, permission_mode: null, branch: null, created_at: createdAt });
    sessionRepository.setDirectoryRealpath(id, realpathSync.native('/tmp'));
  }
  for (const sessionId of managerIds) new ManagerRepository(db).insert({ sessionId, pulseSeconds: 3600, childrenCap: 2, missionText: 'lead', createdAt: OLD_TIMESTAMP });
  if (pendingApprovalOf) db.prepare("INSERT INTO approvals (id, session_id, tool_name, tool_input_json, status, created_at) VALUES ('old-approval', ?, 'Bash', 'null', 'pending', ?)").run(pendingApprovalOf, OLD_TIMESTAMP);
  db.close();
}

describe('daemon boots over what the previous run left behind', () => {
  it('removes a launch directory no session owns any more', async () => {
    const staleLaunchFile = { path: '' };

    await bootDaemon(undefined, { seedPreviousRun: (config) => {
      const launchDirectory = join(config.sessionsRoot, 'gone-session', 'launch');
      mkdirSync(launchDirectory, { recursive: true });
      staleLaunchFile.path = join(launchDirectory, 'settings.json');
      writeFileSync(staleLaunchFile.path, '{}');
    } });

    expect(existsSync(staleLaunchFile.path)).toBe(false);
  });

  it('removes the Gemini settings file (it holds the MCP token) of a turn the previous daemon left, before any session is resumed', async () => {
    const leftSettingsFile = { path: '' };
    const settingsFileWhenResumeStarts: { existed?: boolean } = {};
    vi.spyOn(SessionService.prototype, 'resumeAll').mockImplementation(async () => { settingsFileWhenResumeStarts.existed = existsSync(leftSettingsFile.path); });

    await bootDaemon(undefined, { seedPreviousRun: (config) => {
      const geminiDirectory = join(config.sessionsRoot, 'gemini', 'some-repository', 'sessions', 'gone-session', '.gemini');
      mkdirSync(geminiDirectory, { recursive: true });
      leftSettingsFile.path = join(geminiDirectory, 'settings.json');
      writeFileSync(leftSettingsFile.path, '{"mcpServers":{"openfleet":{"headers":{"Authorization":"Bearer left-by-the-previous-daemon"}}}}');
    } });

    expect(settingsFileWhenResumeStarts.existed).toBe(false);
    expect(existsSync(leftSettingsFile.path)).toBe(false);
  });

  describe('the Gemini login of a repository', () => {
    const FAKE_SETTINGS_TOKEN = 'fake-token-left-by-the-previous-daemon';
    const LOGIN_FILE_NAMES = ['gemini-credentials.json', 'google_accounts.json', 'installation_id', 'projects.json', 'state.json', 'trustedFolders.json'];
    const LOGIN_FILES_WITH_CONTENT = Object.fromEntries(LOGIN_FILE_NAMES.map((name) => [name, `fake content of ${name}`]));
    const REPOSITORY_NAME = 'some-repository';

    const filesUnder = (folder: string): string[] => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
      const path = join(folder, entry.name);
      return entry.isDirectory() ? filesUnder(path) : [path];
    });

    async function bootOverALoginAndLeftSettings() {
      const fakeGemini = createFakeGemini({ root: tempDirs.make('of-fake-gemini-'), turns: [{ mode: 'success' }] });
      const repositoryDirectory = join(tempDirs.make('of-gemini-repository-'), REPOSITORY_NAME);
      mkdirSync(repositoryDirectory);
      const sessionsRootWhenResumeStarts: { entries?: string[] } = {};
      let loginFolder = '';
      vi.spyOn(SessionService.prototype, 'resumeAll').mockImplementation(async () => { sessionsRootWhenResumeStarts.entries = readdirSync(bootedConfig.sessionsRoot); });

      await bootDaemon({ geminiCli: { reservedRepositories: ['acme/some-repository.git'], binaryPath: fakeGemini.binaryPath } }, { seedPreviousRun: (config) => {
        loginFolder = join(config.home, 'gemini-login', REPOSITORY_NAME, '.gemini');
        mkdirSync(loginFolder, { recursive: true });
        Object.entries(LOGIN_FILES_WITH_CONTENT).forEach(([name, content]) => writeFileSync(join(loginFolder, name), content));
        const leftSettings = `{"mcpServers":{"openfleet":{"headers":{"Authorization":"Bearer ${FAKE_SETTINGS_TOKEN}"}}}}`;
        const plantedSettingsFile = join(config.sessionsRoot, 'settings.json');
        const goneSessionGeminiDirectory = join(config.sessionsRoot, 'gemini', REPOSITORY_NAME, 'sessions', 'gone-session', '.gemini');
        mkdirSync(goneSessionGeminiDirectory, { recursive: true });
        writeFileSync(plantedSettingsFile, leftSettings);
        writeFileSync(join(goneSessionGeminiDirectory, 'settings.json'), leftSettings);
        symlinkSync(join(loginFolder, 'gemini-credentials.json'), join(goneSessionGeminiDirectory, 'gemini-credentials.json'));
      } });
      return { loginFolder, repositoryDirectory, sessionsRootWhenResumeStarts };
    }

    it('survives the boot sweep byte for byte while every token the previous daemon left is gone', async () => {
      const { loginFolder, sessionsRootWhenResumeStarts } = await bootOverALoginAndLeftSettings();

      expect(sessionsRootWhenResumeStarts.entries).toEqual([]);
      expect(readdirSync(bootedConfig.sessionsRoot)).toEqual([]);
      const filesHoldingTheToken = filesUnder(bootedConfig.home).filter((file) => !lstatSync(file).isSymbolicLink() && readFileSync(file).includes(FAKE_SETTINGS_TOKEN));
      expect(filesHoldingTheToken).toEqual([]);
      Object.entries(LOGIN_FILES_WITH_CONTENT).forEach(([name, content]) => expect(readFileSync(join(loginFolder, name), 'utf8')).toBe(content));
    });

    async function prepareASessionAfterTheBoot() {
      const { loginFolder, repositoryDirectory } = await bootOverALoginAndLeftSettings();
      const geminiHarness = daemon!.harnesses.find((harness) => harness.id === 'gemini-cli')!;
      const hookServer = await startHookServer();
      const handle = geminiHarness.start({ sessionId: GEMINI_SESSION_ID, directory: repositoryDirectory, hookUrl: hookServer.url, mcpUrl: 'http://127.0.0.1:9/mcp', mcpToken: 'fake-mcp-token', displayName: 'gemini wiring' });

      handle.typeMessage('hello');
      handle.write('\r');
      await waitFor(() => hookServer.eventNames().includes('Stop'), 'the Stop hook');
      handle.kill({ force: true });
      await hookServer.close();

      const geminiDirectory = join(sessionHomeFor({ sessionsRoot: bootedConfig.sessionsRoot, repositoryName: REPOSITORY_NAME, sessionId: GEMINI_SESSION_ID }), '.gemini');
      return { loginFolder, geminiDirectory };
    }

    it('is the login a session prepared after the boot links to', async () => {
      const { loginFolder, geminiDirectory } = await prepareASessionAfterTheBoot();

      Object.keys(LOGIN_FILES_WITH_CONTENT).forEach((name) => expect(readlinkSync(join(geminiDirectory, name))).toBe(join(loginFolder, name)));
    });

    it('lets the session read the own content of each of the six login files through its links', async () => {
      const { geminiDirectory } = await prepareASessionAfterTheBoot();

      const contentReadThroughTheLinks = Object.fromEntries(LOGIN_FILE_NAMES.map((name) => [name, readFileSync(join(geminiDirectory, name), 'utf8')]));
      expect(contentReadThroughTheLinks).toEqual(LOGIN_FILES_WITH_CONTENT);
    });
  });

  describe('the sessions root of the home', () => {
    const FAKE_LOGIN_CONTENT = 'fake login content';
    const bootFromHome = async (home: string): Promise<void> => {
      const config = loadConfig({ OPENFLEET_HOME: home, OPENFLEET_PORT: '0' });
      bootedConfig = config;
      adminToken = config.adminToken;
      daemon = await startDaemon(config);
    };
    const spyOnResumeAll = () => vi.spyOn(SessionService.prototype, 'resumeAll').mockResolvedValue(undefined as never);
    const plantALoginFileIn = (folder: string): string => {
      mkdirSync(folder, { recursive: true });
      chmodSync(folder, 0o755);
      const loginFile = join(folder, 'oauth_creds.json');
      writeFileSync(loginFile, FAKE_LOGIN_CONTENT);
      return loginFile;
    };

    it.each([
      { target: 'the login folder of the home', targetIn: (home: string) => join(home, 'gemini-login') },
      { target: 'a third-party folder outside the home', targetIn: () => tempDirs.make('of-third-party-') },
    ])('refuses to boot when the sessions root is a link to $target, and deletes nothing there', async ({ targetIn }) => {
      const home = tempDirs.make('of-daemon-wiring-');
      const target = targetIn(home);
      const loginFile = plantALoginFileIn(target);
      symlinkSync(target, join(home, 'sessions'));
      const resumeAll = spyOnResumeAll();

      await expect(bootFromHome(home)).rejects.toThrow('refusing a sessions root that is a symbolic link');

      expect(resumeAll).not.toHaveBeenCalled();
      expect(readFileSync(loginFile, 'utf8')).toBe(FAKE_LOGIN_CONTENT);
      expect(lstatSync(target).mode & 0o777).toBe(0o755);
    });

    it('refuses to boot when the login folder is a link to the inside of the sessions root, before the sweep deletes anything', async () => {
      const resumeAll = spyOnResumeAll();
      const fileInsideSessionsRoot = { path: '' };

      await expect(bootDaemon(undefined, { seedPreviousRun: (config) => {
        fileInsideSessionsRoot.path = plantALoginFileIn(join(config.sessionsRoot, 'inside'));
        symlinkSync(join(config.sessionsRoot, 'inside'), join(config.home, 'gemini-login'));
      } })).rejects.toThrow('refusing a login root that is, contains or sits inside the sessions root');

      expect(resumeAll).not.toHaveBeenCalled();
      expect(readFileSync(fileInsideSessionsRoot.path, 'utf8')).toBe(FAKE_LOGIN_CONTENT);
    });

    it('boots and sweeps the stale token when the home sits under a linked ancestor', async () => {
      const realParent = tempDirs.make('of-real-parent-');
      const linkedParent = join(tempDirs.make('of-link-holder-'), 'linked-parent');
      symlinkSync(realParent, linkedParent);
      const staleToken = join(realParent, 'home', 'sessions', 'gone-session', 'settings.json');
      mkdirSync(join(realParent, 'home', 'sessions', 'gone-session'), { recursive: true });
      writeFileSync(staleToken, 'fake stale token');

      await bootFromHome(join(linkedParent, 'home'));

      expect(existsSync(staleToken)).toBe(false);
    });
  });

  it('resumes a session that was generating when the previous daemon stopped', async () => {
    await bootDaemon(undefined, { seedPreviousRun: (config) => seedPreviousRun(config, { sessions: [{ id: 'was-generating', state: 'generating' }] }) });

    expect(sessionStateOf('was-generating')).toBe('starting');
  });

  it('starts the pulse scheduler once every session is resumed', async () => {
    const start = vi.spyOn(PulseScheduler.prototype, 'start');

    await bootDaemon();

    expect(start).toHaveBeenCalledTimes(1);
  });

  it('expires an approval that was still pending in the previous run', async () => {
    await bootDaemon(undefined, { seedPreviousRun: (config) => seedPreviousRun(config, { sessions: [{ id: 'waiting', state: 'waiting_permission' }], pendingApprovalOf: 'waiting' }) });

    const pending = (await (await api('/api/approvals')).json()) as unknown[];

    expect(pending).toEqual([]);
  });
});

describe('daemon refuses to boot after its server listens', () => {
  const failPulseSchedulerStart = () => vi.spyOn(PulseScheduler.prototype, 'start').mockImplementation(() => { throw new Error('managers table unreadable'); });

  it('rejects with the failure and closes the sessions and the server it started', async () => {
    failPulseSchedulerStart();
    const closeServer = vi.spyOn(Server.prototype, 'close');
    const closeAll = vi.spyOn(SessionService.prototype, 'closeAll');

    await expect(bootDaemon()).rejects.toThrow('managers table unreadable');

    expect(closeAll).toHaveBeenCalledTimes(1);
    expect(closeServer).toHaveBeenCalled();
  });

  it('closes the sessions a resume just relaunched before it refuses', async () => {
    failPulseSchedulerStart();
    const stop = vi.spyOn(PulseScheduler.prototype, 'stop');
    const closeAll = vi.spyOn(SessionService.prototype, 'closeAll');
    const resumeAll = vi.spyOn(SessionService.prototype, 'resumeAll');

    await expect(bootDaemon()).rejects.toThrow();

    const callOrderOf = (spy: { mock: { invocationCallOrder: number[] } }) => spy.mock.invocationCallOrder[0]!;
    expect(callOrderOf(resumeAll)).toBeLessThan(callOrderOf(stop));
    expect(callOrderOf(stop)).toBeLessThan(callOrderOf(closeAll));
  });

  it('still refuses with the original failure when closing throws', async () => {
    failPulseSchedulerStart();
    vi.spyOn(SessionService.prototype, 'closeAll').mockRejectedValue(new Error('close blew up'));

    await expect(bootDaemon()).rejects.toThrow('managers table unreadable');
  });
});

describe('daemon shutdown', () => {
  it('closes every session and stops answering', async () => {
    await bootDaemon();
    const session = await createSession();
    const { url } = daemon!.server;

    await daemon!.close();

    expect(sessionStateOf(session.id)).toBe('closed');
    await expect(fetch(`${url}/health`)).rejects.toThrow();
  });

  it('stops the pulse scheduler, then closes the sessions, then closes the server', async () => {
    await bootDaemon();
    const stop = vi.spyOn(PulseScheduler.prototype, 'stop');
    const closeAll = vi.spyOn(SessionService.prototype, 'closeAll');
    const closeServer = vi.spyOn(Server.prototype, 'close');

    await daemon!.close();

    const firstCallOrderOf = (spy: { mock: { invocationCallOrder: number[] } }) => spy.mock.invocationCallOrder[0]!;
    expect(firstCallOrderOf(stop)).toBeLessThan(firstCallOrderOf(closeAll));
    expect(firstCallOrderOf(closeAll)).toBeLessThan(firstCallOrderOf(closeServer));
  });

  it('stops the arbiter runner before it closes the sessions', async () => {
    await bootDaemon();
    const stopArbiters = vi.spyOn(ArbiterRunner.prototype, 'stop');
    const closeAll = vi.spyOn(SessionService.prototype, 'closeAll');

    await daemon!.close();

    expect(stopArbiters).toHaveBeenCalledTimes(1);
    expect(stopArbiters.mock.invocationCallOrder[0]!).toBeLessThan(closeAll.mock.invocationCallOrder[0]!);
  });

  it('wakes no manager for the children that close with it', async () => {
    const CHILD_CREATED_BEFORE_ITS_MANAGER = '2025-12-31T00:00:00.000Z';
    await bootDaemon(undefined, { seedPreviousRun: (config) => seedPreviousRun(config, { managerIds: ['lead'], sessions: [
      { id: 'lead', state: 'idle', role: 'manager' },
      { id: 'worker', state: 'idle', parentId: 'lead', createdAt: CHILD_CREATED_BEFORE_ITS_MANAGER },
    ] }) });

    await daemon!.close();

    const wakes = daemon!.db.prepare("SELECT count(*) AS n FROM message_queue WHERE session_id = 'lead'").get() as { n: number };
    expect(wakes.n).toBe(0);
  });
});

describe('context notice of a booted daemon', () => {
  const originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
  afterEach(() => {
    if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
  });

  it('raises the notice of a manager at the firstAt read from config.json', async () => {
    const claudeConfigDir = tempDirs.make('of-cn-wiring-claude-');
    process.env.CLAUDE_CONFIG_DIR = claudeConfigDir;
    mkdirSync(join(claudeConfigDir, 'projects', 'proj'), { recursive: true });
    await bootDaemon({ contextNotice: { firstAt: 5000, every: 1000 } });
    const manager = await createSession({ name: 'Lead', manager: { childrenCap: 1, mission: 'x' } });
    const transcriptPath = join(claudeConfigDir, 'projects', 'proj', `${manager.id}.jsonl`);
    const usage = { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 6_500 };
    writeFileSync(transcriptPath, `${JSON.stringify({ type: 'assistant', isSidechain: false, message: { role: 'assistant', content: [], usage } })}\n`);

    await postHook(manager.id, { hook_event_name: 'Stop', transcript_path: transcriptPath });

    const sessions = (await (await api('/api/sessions')).json()) as { id: string; contextNoticeTokens?: number }[];
    expect(sessions.find((session) => session.id === manager.id)?.contextNoticeTokens).toBe(6000);
  });

  const noticesAfterRestart = async (contextNotice: object, storedNotices: Record<string, number>, { childIds = [], plainIds = [] }: { childIds?: string[]; plainIds?: string[] } = {}) => {
    const ids = Object.keys(storedNotices);
    const managerIds = ids.filter((id) => !childIds.includes(id) && !plainIds.includes(id));
    const seededSessionOf = (id: string): SeededSession => {
      if (childIds.includes(id)) return { id, state: 'idle', parentId: managerIds[0] };
      if (plainIds.includes(id)) return { id, state: 'idle' };
      return { id, state: 'idle', role: 'manager' };
    };
    await bootDaemon({ contextNotice }, { seedPreviousRun: (config) => {
      seedPreviousRun(config, { managerIds, sessions: ids.map(seededSessionOf) });
      const db = openDatabase(config.dbPath);
      for (const [id, tokens] of Object.entries(storedNotices)) new SessionRepository(db).setContextNoticeTokens(id, tokens);
      db.close();
    } });
    const sessions = (await (await api('/api/sessions')).json()) as { id: string; contextNoticeTokens?: number }[];
    return Object.fromEntries(sessions.map((session) => [session.id, session.contextNoticeTokens]));
  };

  it('drops the stored notice of a session the new settings no longer watch, without waiting for a turn', async () => {
    const notices = await noticesAfterRestart({ roles: { manager: false } }, { lead: 400_000 });

    expect(notices).toEqual({ lead: undefined });
  });

  it('drops the stored notices of a child and a plain session the settings do not watch, and keeps the manager one', async () => {
    const notices = await noticesAfterRestart({ roles: { manager: true, child: false } }, { lead: 400_000, worker: 400_000, solo: 400_000 }, { childIds: ['worker'], plainIds: ['solo'] });

    expect(notices).toEqual({ lead: 400_000, worker: undefined, solo: undefined });
  });

  it('brings each stored notice down to a threshold of the new grid, and drops the one under its first threshold', async () => {
    const notices = await noticesAfterRestart({ firstAt: 200_000, every: 150_000 }, { under: 100_000, between: 450_000, onGrid: 500_000 });

    expect(notices).toEqual({ under: undefined, between: 350_000, onGrid: 500_000 });
  });

  it('keeps a stored notice equal to the first threshold and drops the one just below it', async () => {
    const notices = await noticesAfterRestart({ firstAt: 200_000, every: 150_000 }, { atFirst: 200_000, justBelow: 199_999 });

    expect(notices).toEqual({ atFirst: 200_000, justBelow: undefined });
  });
});
