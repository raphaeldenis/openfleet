import { appendFileSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { E2E_FLAG_ENV, E2E_FLAG_ON } from '@openfleet/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LONG_WALL_CLOCK_WAIT_MS } from './__testing__/wallClockWait.js';
import { loadConfig, type Config } from './config.js';
import { startDaemon, type Daemon, type DaemonOptions } from './daemon.js';
import { FakeHandle } from './harness/fakeHarness.js';
import { recentLogLines } from './logger.js';
import { createTempDirTracker } from './tempDirTracker.js';

const heldReads = vi.hoisted(() => ({ until: undefined as Promise<void> | undefined, asked: 0 }));

vi.mock('./todos/transcriptChunkReader.js', async (importOriginal) => {
  const reader = await importOriginal<typeof import('./todos/transcriptChunkReader.js')>();
  const readTranscriptChunkAsync: typeof reader.readTranscriptChunkAsync = async (path, request) => {
    heldReads.asked += 1;
    await heldReads.until;
    return reader.readTranscriptChunkAsync(path, request);
  };
  return { ...reader, readTranscriptChunkAsync };
});

// An hour-long window keeps every Stop after the first waiting, however slow the machine is.
vi.mock('./usage/perSessionTrailingThrottle.js', async (importOriginal) => {
  const throttle = await importOriginal<typeof import('./usage/perSessionTrailingThrottle.js')>();
  class HourLongWindowThrottle extends throttle.PerSessionTrailingThrottle {
    constructor(options: ConstructorParameters<typeof throttle.PerSessionTrailingThrottle>[0]) {
      super({ ...options, windowMs: 60 * 60 * 1000 });
    }
  }
  return { ...throttle, PerSessionTrailingThrottle: HourLongWindowThrottle };
});

const holdTranscriptReads = (): (() => void) => {
  let release!: () => void;
  heldReads.until = new Promise<void>((resolve) => { release = resolve; });
  return release;
};

const tempDirs = createTempDirTracker();
let daemon: Daemon | undefined;
let config: Config;
let projectDirectory: string;
let userHome: string;

beforeEach(() => {
  heldReads.until = undefined;
  heldReads.asked = 0;
  userHome = realpathSync(tempDirs.make('of-usage-close-user-'));
  vi.stubEnv('HOME', userHome);
  const claudeConfigDirectory = join(userHome, '.claude');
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

const bootDaemon = async (options: DaemonOptions = {}) => { daemon = await startDaemon(config, { ...options, usageIngestion: true }); };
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

// Only the MCP tool `create_session` takes a config_dir.
const spawnChildWithConfigDir = async (configDir: string) => {
  const parentId = await createSession();
  const { mcp_token: mcpToken } = daemon!.db.prepare('SELECT mcp_token FROM sessions WHERE id = ?').get(parentId) as { mcp_token: string };
  const client = new Client({ name: 'usage-config-dir', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${daemon!.server.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${mcpToken}` } } }));
  const directory = join(config.worktreesRoot, 'zorbulax');
  mkdirSync(directory, { recursive: true });
  const result = await client.callTool({ name: 'create_session', arguments: { directory, name: 'Zorbulax', config_dir: configDir } });
  await client.close();
  const [{ text }] = result.content as [{ text: string }];
  expect(result.isError, text).not.toBe(true);
  return (JSON.parse(text) as { id: string }).id;
};

const writeAssistantLine = (sessionId: string, messageId: string) =>
  appendFileSync(transcriptOf(sessionId), `${JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { id: messageId, model: 'model-a', usage: { input_tokens: 100, output_tokens: 10 } } })}\n`);

const postHook = async (sessionId: string, hookEventName: string, { cliSessionId = sessionId, ...payload }: { cliSessionId?: string; source?: string; reason?: string; stop_hook_active?: boolean } = {}) => {
  const { hook_token: hookToken } = daemon!.db.prepare('SELECT hook_token FROM sessions WHERE id = ?').get(sessionId) as { hook_token: string };
  await fetch(`${daemon!.server.url}/hooks/${hookToken}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session_id: cliSessionId, transcript_path: transcriptOf(cliSessionId), hook_event_name: hookEventName, ...payload }) });
};

const waitForDaemon = (assertion: () => void | Promise<void>) => vi.waitFor(assertion, { timeout: LONG_WALL_CLOCK_WAIT_MS });

const stopAndAwaitIngestion = async (sessionId: string, expectedInputTokens: number) => {
  await postHook(sessionId, 'Stop');
  await waitForDaemon(async () => expect(await usageOf(sessionId)).toMatchObject({ inputTokens: expectedInputTokens }));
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

    await waitForDaemon(async () => expect(await usageOf(id)).toEqual(countedOnce(2)));
  });

  it.each([
    { where: 'outside the Claude directory of the daemon', folder: '.claude-quenthira' },
    { where: 'inside it, but outside its projects folder', folder: '.claude/profiles/work' },
  ])('is deliberately not counted for a config_dir $where: the route answers null', async ({ folder }) => {
    await bootDaemon();
    const configDir = join(userHome, folder);
    mkdirSync(configDir, { recursive: true });
    const id = await spawnChildWithConfigDir(configDir);
    projectDirectory = join(configDir, 'projects', 'proj');
    mkdirSync(projectDirectory, { recursive: true });
    await postHook(id, 'UserPromptSubmit');
    writeAssistantLine(id, 'm1');
    await postHook(id, 'Stop');
    await closeSession(id);

    // A shutdown waits for the reads a close starts.
    await stopDaemon();
    await bootDaemon();

    expect(await usageOf(id)).toBeNull();
  });

  it('is counted when the session closes before any Stop', async () => {
    await bootDaemon();
    const id = await createSession();
    await postHook(id, 'UserPromptSubmit');
    writeAssistantLine(id, 'm1');

    await closeSession(id);

    await waitForDaemon(async () => expect(await usageOf(id)).toEqual(countedOnce(1)));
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

  it('is counted when a permission mode switch asked mid-turn relaunches the session at its Stop', async () => {
    await bootDaemon();
    const id = await createSession();
    await postHook(id, 'SessionStart');
    await postHook(id, 'UserPromptSubmit');
    writeAssistantLine(id, 'm1');
    const switched = await api(`/api/sessions/${id}/permission-mode`, { method: 'POST', body: JSON.stringify({ mode: 'plan' }) });

    await postHook(id, 'Stop', { stop_hook_active: true });
    const afterStop = { switched, state: daemon!.db.prepare('SELECT state FROM sessions WHERE id = ?').get(id) };
    expect(afterStop).toEqual({ switched: { status: 'deferred' }, state: { state: 'starting' } });
    await closeSession(id);

    await waitForDaemon(async () => expect(await usageOf(id)).toEqual(countedOnce(1)));
  });

  it('is counted when an interrupted turn is followed by /clear', async () => {
    await bootDaemon();
    const id = await createSession();
    const clearedConversationId = '00000000-0000-4000-8000-000000000001';
    await postHook(id, 'SessionStart');
    await postHook(id, 'UserPromptSubmit');
    writeAssistantLine(id, 'm1');

    await postHook(id, 'SessionEnd', { reason: 'clear' });
    await postHook(id, 'SessionStart', { cliSessionId: clearedConversationId, source: 'clear' });
    await closeSession(id);

    await waitForDaemon(async () => expect(await usageOf(id)).toEqual(countedOnce(1)));
  });

  it('is counted when the CLI exits by itself', async () => {
    await bootDaemon();
    const id = await createSession();
    await postHook(id, 'UserPromptSubmit');
    writeAssistantLine(id, 'm1');

    await api(`/api/sessions/${id}/fake-exit`, { method: 'POST', body: JSON.stringify({ code: 0 }) });

    await waitForDaemon(async () => expect(await usageOf(id)).toEqual(countedOnce(1)));
  });

  it('is read while the close is already answered', async () => {
    await bootDaemon();
    const id = await createSession();
    await postHook(id, 'UserPromptSubmit');
    writeAssistantLine(id, 'm1');
    const releaseReads = holdTranscriptReads();

    await closeSession(id);
    const whileTheReadIsHeld = { readsAsked: heldReads.asked, usage: await usageOf(id) };
    releaseReads();

    expect(whileTheReadIsHeld).toEqual({ readsAsked: 1, usage: null });
    await waitForDaemon(async () => expect(await usageOf(id)).toEqual(countedOnce(1)));
  });

  it('is waited for by a daemon shutdown', async () => {
    await bootDaemon();
    const id = await createSession();
    await postHook(id, 'UserPromptSubmit');
    writeAssistantLine(id, 'm1');
    const releaseReads = holdTranscriptReads();
    let hasStopped = false;

    const stopping = stopDaemon().then(() => { hasStopped = true; });
    await waitForDaemon(() => expect(heldReads.asked).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 500));
    const hasStoppedWhileTheReadIsHeld = hasStopped;
    releaseReads();
    await stopping;
    await bootDaemon();

    expect(hasStoppedWhileTheReadIsHeld).toBe(false);
    expect(await usageOf(id)).toEqual(countedOnce(1));
  });

  it('is given up, and logged, when its read outlasts the daemon shutdown', async () => {
    await bootDaemon();
    const id = await createSession();
    await postHook(id, 'UserPromptSubmit');
    writeAssistantLine(id, 'm1');
    holdTranscriptReads();

    await stopDaemon();

    expect(recentLogLines().filter((line) => line.includes('usage_close_abandoned') && line.includes(id))).toHaveLength(1);
  });

  it('is counted when the CLI being relaunched writes it while dying', async () => {
    await bootDaemon();
    const id = await createSession();
    await postHook(id, 'SessionStart');
    await postHook(id, 'UserPromptSubmit');
    const DYING_CLI_DELAY_MS = 200;
    const kill = FakeHandle.prototype.kill;
    const dyingCli = vi.spyOn(FakeHandle.prototype, 'kill').mockImplementationOnce(function (this: FakeHandle, options) {
      setTimeout(() => {
        writeAssistantLine(id, 'm1');
        kill.call(this, options);
      }, DYING_CLI_DELAY_MS);
    });
    await api(`/api/sessions/${id}/permission-mode`, { method: 'POST', body: JSON.stringify({ mode: 'plan' }) });

    await postHook(id, 'Stop', { stop_hook_active: true });

    await waitForDaemon(async () => expect(await usageOf(id)).toEqual(countedOnce(1)));
    dyingCli.mockRestore();
  });

  it('reads nothing at a SessionStart that names the same transcript again', async () => {
    await bootDaemon();
    const id = await createSession();
    await postHook(id, 'SessionStart');

    await postHook(id, 'SessionStart', { source: 'resume' });

    expect(heldReads.asked).toBe(0);
  });

  it('reads no replaced transcript at a hook other than SessionStart', async () => {
    await bootDaemon();
    const id = await createSession();
    await postHook(id, 'SessionStart');

    await postHook(id, 'UserPromptSubmit', { cliSessionId: '00000000-0000-4000-8000-000000000002' });

    expect(heldReads.asked).toBe(0);
  });

  it('delays a daemon shutdown by the ceiling at most, beside the power release', async () => {
    const POWER_RELEASE_MS = 1500;
    const releasePowerSlowly = () => new Promise<void>((resolve) => { setTimeout(resolve, POWER_RELEASE_MS); });
    await bootDaemon({ power: { api: { acquire: () => ({ release: () => {} }), close: releasePowerSlowly } } });
    const id = await createSession();
    await postHook(id, 'UserPromptSubmit');
    writeAssistantLine(id, 'm1');
    holdTranscriptReads();
    const startedAt = performance.now();

    await stopDaemon();
    const shutdownMs = performance.now() - startedAt;

    expect(shutdownMs).toBeGreaterThanOrEqual(1900);
    // A wait for the reads after the power release, instead of beside it, takes about 3500 ms.
    expect(shutdownMs).toBeLessThan(3400);
  });

  it('is counted once across a close, a reopen, a daemon restart and another close', async () => {
    await bootDaemon();
    const id = await createSession();
    await postHook(id, 'UserPromptSubmit');
    writeAssistantLine(id, 'm1');
    await closeSession(id);
    await waitForDaemon(async () => expect(await usageOf(id)).toEqual(countedOnce(1)));
    await reopenSession(id);
    await postHook(id, 'SessionStart');
    writeAssistantLine(id, 'm2');

    await stopDaemon();
    await bootDaemon();
    await postHook(id, 'SessionStart');
    await closeSession(id);
    await stopDaemon();
    await bootDaemon();

    expect(await usageOf(id)).toEqual(countedOnce(2));
  });
});
