import { E2E_FLAG_ENV, E2E_FLAG_ON } from '@openfleet/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LONG_WALL_CLOCK_WAIT_MS } from './__testing__/wallClockWait.js';
import { loadConfig } from './config.js';
import { startDaemon, type Daemon } from './daemon.js';
import { createTempDirTracker } from './tempDirTracker.js';

const tempDirs = createTempDirTracker();
let daemon: Daemon | undefined;
let adminToken: string;

async function bootDaemon(): Promise<void> {
  const config = loadConfig({ OPENFLEET_HOME: tempDirs.make('of-stale-approval-'), OPENFLEET_PORT: '0', [E2E_FLAG_ENV]: E2E_FLAG_ON });
  adminToken = config.adminToken;
  daemon = await startDaemon(config);
}
afterEach(async () => { await daemon?.close(); daemon = undefined; tempDirs.removeAll(); });

const api = async <T>(path: string, body?: unknown): Promise<T> => {
  const response = await fetch(`${daemon!.server.url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  expect(response.status).toBeLessThan(300);
  return response.json() as Promise<T>;
};

const stateOf = async (sessionId: string): Promise<string> =>
  (await api<{ id: string; state: string }[]>('/api/sessions')).find((session) => session.id === sessionId)!.state;

/** A session at rest whose permission request was answered in its terminal: the CLI dropped the hook, the daemon still holds the request. */
async function sessionAtRestWithStaleRequest(extra: Record<string, unknown> = {}) {
  const session = await api<{ id: string }>('/api/sessions', { directory: '/tmp', name: 'Gimli', emoji: '⛏️', harness: 'fake', ...extra });
  const { hookToken } = await api<{ hookToken: string }>(`/api/sessions/${session.id}/tokens`);
  const postHook = (event: Record<string, unknown>, signal?: AbortSignal) =>
    fetch(`${daemon!.server.url}/hooks/${hookToken}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session_id: 'x', ...event }), signal });

  await postHook({ hook_event_name: 'SessionStart' });
  const toolCall = { tool_name: 'Bash', tool_input: { command: 'rm -rf dist' } };
  const cli = new AbortController();
  const abandonedHook = postHook({ hook_event_name: 'PermissionRequest', ...toolCall }, cli.signal).catch(() => undefined);
  const [request] = await vi.waitFor(async () => {
    const pending = await api<{ id: string }[]>('/api/approvals');
    expect(pending).toHaveLength(1);
    return pending;
  });
  cli.abort();
  await abandonedHook;
  await postHook({ hook_event_name: 'PostToolUse', ...toolCall, tool_response: {} });
  await postHook({ hook_event_name: 'Stop', stop_hook_active: true });
  expect(await stateOf(session.id)).toBe('idle');

  const approveStaleRequest = () => api(`/api/approvals/${request!.id}/decide`, { behavior: 'allow' });
  return { sessionId: session.id, approveStaleRequest };
}

describe('deciding a request that the terminal already answered, on a session at rest', () => {
  it('leaves the session idle', async () => {
    await bootDaemon();
    const { sessionId, approveStaleRequest } = await sessionAtRestWithStaleRequest();

    await approveStaleRequest();

    expect(await stateOf(sessionId)).toBe('idle');
  });

  it('delivers the next message to the session at once', async () => {
    await bootDaemon();
    const { sessionId, approveStaleRequest } = await sessionAtRestWithStaleRequest();

    await approveStaleRequest();
    const sent = await api<{ status: string }>(`/api/sessions/${sessionId}/messages`, { body: 'carry on' });

    expect(sent.status).toBe('delivered');
  });

  it('keeps pulsing a manager', async () => {
    await bootDaemon();
    const { sessionId, approveStaleRequest } = await sessionAtRestWithStaleRequest({ manager: { childrenCap: 1, mission: 'x', pulseSeconds: 1 } });
    const lastPulseAt = async () => (await api<{ manager: { lastPulseAt?: string } }>(`/api/managers/${sessionId}`)).manager.lastPulseAt;

    await approveStaleRequest();
    const lastPulseAtDecision = await lastPulseAt();

    await vi.waitFor(async () => expect(await lastPulseAt()).not.toBe(lastPulseAtDecision), { timeout: LONG_WALL_CLOCK_WAIT_MS, interval: 200 });
  });
});
