import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { E2E_FLAG_ENV, E2E_FLAG_ON } from '@openfleet/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, type Config } from './config.js';
import { startDaemon, type Daemon } from './daemon.js';
import { createTempDirTracker } from './tempDirTracker.js';

const tempDirs = createTempDirTracker();
let daemon: Daemon | undefined;
let config: Config;
let projectDirectory: string;

beforeEach(() => {
  const claudeConfigDirectory = tempDirs.make('of-usage-close-claude-');
  vi.stubEnv('CLAUDE_CONFIG_DIR', claudeConfigDirectory);
  projectDirectory = join(claudeConfigDirectory, 'projects', 'proj');
  mkdirSync(projectDirectory, { recursive: true });
  config = loadConfig({ OPENFLEET_HOME: tempDirs.make('of-usage-close-home-'), OPENFLEET_PORT: '0', [E2E_FLAG_ENV]: E2E_FLAG_ON });
});

afterEach(async () => {
  await stopDaemon();
  vi.unstubAllEnvs();
  tempDirs.removeAll();
});

const bootDaemon = async () => { daemon = await startDaemon(config, { usageIngestion: true }); };
const stopDaemon = async () => {
  await daemon?.close();
  daemon = undefined;
};

const api = async (path: string, init: RequestInit = {}) => (await fetch(`${daemon!.server.url}${path}`, { ...init, headers: { 'content-type': 'application/json', authorization: `Bearer ${config.adminToken}` } })).json();
const post = (path: string) => api(path, { method: 'POST', body: JSON.stringify({}) });

const createSession = async (): Promise<string> => ((await api('/api/sessions', { method: 'POST', body: JSON.stringify({ directory: '/tmp', name: 'Boss', harness: 'fake', emoji: '🤖' }) })) as { id: string }).id;
const closeSession = (id: string) => post(`/api/sessions/${id}/close`);
const reopenSession = (id: string) => post(`/api/sessions/${id}/reopen`);
const usageOf = (id: string) => api(`/api/sessions/${id}/usage`);

const transcriptOf = (id: string) => join(projectDirectory, `${id}.jsonl`);

const writeAssistantLine = (sessionId: string, messageId: string) =>
  appendFileSync(transcriptOf(sessionId), `${JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { id: messageId, model: 'model-a', usage: { input_tokens: 100, output_tokens: 10 } } })}\n`);

const postHook = async (sessionId: string, hookEventName: string) => {
  const { hook_token: hookToken } = daemon!.db.prepare('SELECT hook_token FROM sessions WHERE id = ?').get(sessionId) as { hook_token: string };
  await fetch(`${daemon!.server.url}/hooks/${hookToken}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session_id: sessionId, transcript_path: transcriptOf(sessionId), hook_event_name: hookEventName }) });
};

const stopAndAwaitIngestion = async (sessionId: string, expectedInputTokens: number) => {
  await postHook(sessionId, 'Stop');
  await vi.waitFor(async () => expect(await usageOf(sessionId)).toMatchObject({ inputTokens: expectedInputTokens }));
};

const countedOnce = (messageCount: number) => ({ inputTokens: 100 * messageCount, outputTokens: 10 * messageCount });

describe('the usage of the last transcript lines of a session', () => {
  it('is counted when the session closes right after a Stop', async () => {
    await bootDaemon();
    const id = await createSession();
    writeAssistantLine(id, 'm1');
    await stopAndAwaitIngestion(id, 100);
    writeAssistantLine(id, 'm2');
    await postHook(id, 'Stop');

    await closeSession(id);

    await vi.waitFor(async () => expect(await usageOf(id)).toEqual(countedOnce(2)));
  });

  it('is counted when the session closes before any Stop', async () => {
    await bootDaemon();
    const id = await createSession();
    await postHook(id, 'UserPromptSubmit');
    writeAssistantLine(id, 'm1');

    await closeSession(id);

    await vi.waitFor(async () => expect(await usageOf(id)).toEqual(countedOnce(1)));
  });

  it('is counted when the daemon shuts down in the middle of a turn', async () => {
    await bootDaemon();
    const id = await createSession();
    await postHook(id, 'UserPromptSubmit');
    writeAssistantLine(id, 'm1');

    await stopDaemon();
    await bootDaemon();

    expect(await usageOf(id)).toEqual(countedOnce(1));
  });

  it('is counted once across a close, a reopen, a daemon restart and another close', async () => {
    await bootDaemon();
    const id = await createSession();
    await postHook(id, 'UserPromptSubmit');
    writeAssistantLine(id, 'm1');
    await closeSession(id);
    await reopenSession(id);
    await postHook(id, 'SessionStart');
    writeAssistantLine(id, 'm2');
    await stopAndAwaitIngestion(id, 200);

    await stopDaemon();
    await bootDaemon();
    await postHook(id, 'SessionStart');
    await closeSession(id);
    await stopDaemon();
    await bootDaemon();

    expect(await usageOf(id)).toEqual(countedOnce(2));
  });
});
