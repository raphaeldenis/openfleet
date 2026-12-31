import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { E2E_FLAG_ENV, E2E_FLAG_ON } from '@openfleet/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, type Config } from '../config.js';
import { startDaemon, type Daemon } from '../daemon.js';
import { openDatabase } from '../db/database.js';
import { makeRepo } from '../git/testRepo.js';
import { createWorktree } from '../git/worktrees.js';
import { childEnvironmentForGit } from '../process/childEnvironment.js';
import { ProjectRepository } from '../projects/projectRepository.js';
import { createTempDirTracker } from '../tempDirTracker.js';

const PROJECT_ID = randomUUID();

const directories = createTempDirTracker();
let daemon: Daemon;
let config: Config;
let home: string;
let client: Client | undefined;

const api = (path: string, init: RequestInit = {}) => fetch(`${daemon.server.url}${path}`, {
  ...init, headers: { 'content-type': 'application/json', authorization: `Bearer ${config.adminToken}`, ...init.headers },
});
const tokenOf = (sessionId: string) => (daemon.db.prepare('SELECT mcp_token FROM sessions WHERE id = ?').get(sessionId) as { mcp_token: string }).mcp_token;
const stateOf = async (sessionId: string): Promise<string> => (await (await api(`/api/sessions/${sessionId}`)).json()).state;

async function connect(sessionId: string): Promise<Client> {
  const connected = new Client({ name: 'foreign-repository', version: '0.0.0' });
  await connected.connect(new StreamableHTTPClientTransport(new URL(`${daemon.server.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${tokenOf(sessionId)}` } } }));
  return connected;
}

async function aRootSessionIn(directory: string): Promise<string> {
  const response = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ directory, name: 'Root', harness: 'fake', emoji: '🤖', projectId: PROJECT_ID }) });
  expect(response.status).toBeLessThan(300);
  return (await response.json()).id;
}

async function startTheDaemon(): Promise<void> {
  daemon = await startDaemon(config, { claudeConfigPath: join(home, 'harness-config.json'), power: { api: { acquire: () => ({ release: () => {} }) } } });
}

/** Puts a repository of its own at the given path, in place of whatever is there. */
function aNewRepositoryAt(path: string): void {
  rmSync(path, { recursive: true, force: true });
  renameSync(makeRepo(), path);
}

beforeEach(async () => {
  home = directories.make('of-foreign-repo-');
  config = loadConfig({ OPENFLEET_HOME: home, OPENFLEET_PORT: '0', [E2E_FLAG_ENV]: E2E_FLAG_ON });
  mkdirSync(config.worktreesRoot, { recursive: true });
  const seedDb = openDatabase(config.dbPath);
  new ProjectRepository(seedDb).insert({ id: PROJECT_ID, name: 'Fleet', docsFolderPath: null, createdAt: 't0' });
  seedDb.close();
  await startTheDaemon();
});

afterEach(async () => {
  await client?.close();
  client = undefined;
  await daemon?.close();
  directories.removeAll();
});

describe('remove_worktree from a session reopened in a folder another repository took over', () => {
  it.each([
    ['the same daemon', async () => {}],
    ['a restarted daemon', async () => { await daemon.close(); await startTheDaemon(); }],
  ])('refuses to remove a worktree of that other repository and leaves it on disk, with %s', async (_daemon, restartIfNeeded) => {
    const folder = join(realpathSync(directories.make('of-taken-over-')), 'checkout');
    aNewRepositoryAt(folder);
    const sessionId = await aRootSessionIn(folder);
    expect((await api(`/api/sessions/${sessionId}/close`, { method: 'POST' })).status).toBeLessThan(300);
    await vi.waitFor(async () => expect(await stateOf(sessionId)).toBe('closed'));

    aNewRepositoryAt(folder);
    appendFileSync(join(folder, '.git', 'info', 'exclude'), '.env\n');
    const otherWorktree = realpathSync((await createWorktree({ repoPath: folder, branchName: 'merged-work', worktreesRoot: config.worktreesRoot })).path);
    const ignoredFile = join(otherWorktree, '.env');
    writeFileSync(ignoredFile, 'KEPT=invented\n');
    const uncommitted = execFileSync('git', ['status', '--porcelain'], { cwd: otherWorktree, env: childEnvironmentForGit(process.env), encoding: 'utf8' });
    expect(uncommitted).toBe('');

    await restartIfNeeded();
    expect((await api(`/api/sessions/${sessionId}/reopen`, { method: 'POST' })).status).toBe(200);
    client = await connect(sessionId);
    const result = await client.callTool({ name: 'remove_worktree', arguments: { path: otherWorktree } }) as { content: { text: string }[]; isError?: boolean };

    const outcome = { isRefused: result.isError === true, isWorktreeKept: existsSync(otherWorktree), isIgnoredFileKept: existsSync(ignoredFile) };
    expect(outcome, result.content[0]!.text.replaceAll(config.worktreesRoot, '<worktrees>')).toEqual({ isRefused: true, isWorktreeKept: true, isIgnoredFileKept: true });
    expect(result.content[0]!.text).toContain('(reason: project_unverified)');
  });
});
