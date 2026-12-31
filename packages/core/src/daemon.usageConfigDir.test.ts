import { appendFileSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { E2E_FLAG_ENV, E2E_FLAG_ON } from '@openfleet/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, type Config } from './config.js';
import { startDaemon, type Daemon } from './daemon.js';
import { createTempDirTracker } from './tempDirTracker.js';

const tempDirs = createTempDirTracker();
let daemon: Daemon;
let config: Config;
let userHome: string;

beforeEach(async () => {
  userHome = realpathSync(tempDirs.make('of-usage-profile-user-'));
  vi.stubEnv('HOME', userHome);
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(userHome, '.claude'));
  mkdirSync(join(userHome, '.claude', 'projects'), { recursive: true });
  config = loadConfig({ OPENFLEET_HOME: tempDirs.make('of-usage-profile-state-'), OPENFLEET_PORT: '0', [E2E_FLAG_ENV]: E2E_FLAG_ON });
  daemon = await startDaemon(config, { usageIngestion: true });
});

afterEach(async () => {
  await daemon.close();
  vi.unstubAllEnvs();
  tempDirs.removeAll();
});

const api = async (path: string, init: RequestInit = {}) =>
  (await fetch(`${daemon.server.url}${path}`, { ...init, headers: { 'content-type': 'application/json', authorization: `Bearer ${config.adminToken}` } })).json();

const tokensOf = (sessionId: string) => daemon.db.prepare('SELECT hook_token, mcp_token FROM sessions WHERE id = ?').get(sessionId) as { hook_token: string; mcp_token: string };

const spawnChild = async ({ configDir }: { configDir?: string }) => {
  const parent = (await api('/api/sessions', { method: 'POST', body: JSON.stringify({ directory: '/tmp', name: 'quenthira', harness: 'fake', emoji: '🤖' }) })) as { id: string };
  const client = new Client({ name: 'usage-profile', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${daemon.server.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${tokensOf(parent.id).mcp_token}` } } }));
  const directory = join(config.worktreesRoot, 'zorbulax');
  mkdirSync(directory, { recursive: true });
  const result = await client.callTool({ name: 'create_session', arguments: { directory, name: 'Zorbulax', config_dir: configDir } });
  await client.close();
  const [{ text }] = result.content as [{ text: string }];
  expect(result.isError, text).not.toBe(true);
  return JSON.parse(text) as { id: string; configProfile?: string };
};

const runOneTurnThenClose = async ({ sessionId, cliDirectory }: { sessionId: string; cliDirectory: string }) => {
  const projectDirectory = join(cliDirectory, 'projects', '-tmp-zorbulax');
  mkdirSync(projectDirectory, { recursive: true });
  const transcript = join(projectDirectory, `${sessionId}.jsonl`);
  const postHook = (hookEventName: string) =>
    fetch(`${daemon.server.url}/hooks/${tokensOf(sessionId).hook_token}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session_id: sessionId, transcript_path: transcript, hook_event_name: hookEventName }) });

  await postHook('UserPromptSubmit');
  appendFileSync(transcript, `${JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { id: 'm1', model: 'model-a', usage: { input_tokens: 100, output_tokens: 10 } } })}\n`);
  await postHook('Stop');
  await api(`/api/sessions/${sessionId}/close`, { method: 'POST', body: '{}' });
};

const usageOf = (sessionId: string) => api(`/api/sessions/${sessionId}/usage`);

describe('the usage of a session', () => {
  it('is counted from the default Claude directory', async () => {
    const child = await spawnChild({});

    await runOneTurnThenClose({ sessionId: child.id, cliDirectory: join(userHome, '.claude') });

    await vi.waitFor(async () => expect(await usageOf(child.id)).toEqual({ inputTokens: 100, outputTokens: 10 }));
  });

  it('is deliberately not counted for a session launched with its own config_dir: the route answers null', async () => {
    const profile = join(userHome, '.claude-quenthira');
    mkdirSync(profile);
    const child = await spawnChild({ configDir: profile });
    expect(child.configProfile).toBe('.claude-quenthira');

    await runOneTurnThenClose({ sessionId: child.id, cliDirectory: profile });

    expect(await usageOf(child.id)).toBeNull();
  });
});
