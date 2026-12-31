import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { E2E_FLAG_ENV, E2E_FLAG_ON } from '@openfleet/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { startDaemon } from '../daemon.js';
import { FakeHarness } from '../harness/fakeHarness.js';
import { createTempDirTracker } from '../tempDirTracker.js';

const tempDirs = createTempDirTracker();
const openClients: Client[] = [];
const daemonClosers: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(openClients.splice(0).map((client) => client.close()));
  await Promise.all(daemonClosers.splice(0).map((closeDaemon) => closeDaemon()));
  tempDirs.removeAll();
});

/** A daemon with one child that crashed and waits for its automatic restart. */
const aDaemonWithAPendingRestart = async () => {
  const config = loadConfig({ OPENFLEET_HOME: tempDirs.make('of-restart-shutdown-'), OPENFLEET_PORT: '0', [E2E_FLAG_ENV]: E2E_FLAG_ON });
  const scheduledRestarts: (() => void)[] = [];
  const daemon = await startDaemon(config, {
    diskGuardProbe: () => Number.MAX_SAFE_INTEGER,
    childRestart: { schedule: (callback) => { scheduledRestarts.push(callback); return () => {}; } },
  });
  // A daemon closes once only: the tests and the cleanup share this one close.
  let closing: Promise<void> | undefined;
  const closeDaemon = () => (closing ??= daemon.close());
  daemonClosers.push(closeDaemon);
  const fakeHarness = daemon.harnesses.find((harness) => harness instanceof FakeHarness) as FakeHarness;
  const api = (path: string, method: string, body: unknown) =>
    fetch(`${daemon.server.url}${path}`, { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json', authorization: `Bearer ${config.adminToken}` } });

  const created = await api('/api/sessions', 'POST', { directory: '/tmp', harness: 'fake', emoji: '🧭', name: 'Lead Heron', manager: { pulseSeconds: 3600, childrenCap: 3, mission: 'Ship the fleet' } });
  const { id: managerId } = (await created.json()) as { id: string };
  await api(`/api/managers/${managerId}`, 'PATCH', { childAutoRestart: true });
  const { mcp_token } = daemon.db.prepare('SELECT mcp_token FROM sessions WHERE id = ?').get(managerId) as { mcp_token: string };
  const client = new Client({ name: 'restart-during-shutdown', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${daemon.server.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${mcp_token}` } } }));
  openClients.push(client);
  await client.callTool({ name: 'get_manager_base', arguments: {} });
  const directory = join(config.worktreesRoot, 'heron-child');
  mkdirSync(directory, { recursive: true });
  const spawned = await client.callTool({ name: 'create_session', arguments: { model: 'sonnet', directory, name: 'heron-child' } });
  const { id: childId } = JSON.parse((spawned.content as { text: string }[])[0]!.text) as { id: string };

  const childHandle = fakeHarness.handles[fakeHarness.launches.findIndex((launch) => launch.sessionId === childId)]!;
  childHandle.emitData('working…');
  childHandle.emitExit(137);

  return {
    closeDaemon,
    fireRestartTimer: scheduledRestarts[0]!,
    childLaunchCount: () => fakeHarness.launches.filter((launch) => launch.sessionId === childId).length,
    restartNotices: () => (daemon.db.prepare("SELECT body FROM message_queue WHERE session_id = ? AND body LIKE '[child_restart%'").all(managerId) as { body: string }[]).map((row) => row.body),
  };
};

describe('a child restart timer that fires while the daemon shuts down', () => {
  it('neither relaunches the child nor tells its manager it was restarted', async () => {
    const { closeDaemon, fireRestartTimer, childLaunchCount, restartNotices } = await aDaemonWithAPendingRestart();

    const shutdown = closeDaemon();
    fireRestartTimer();
    await shutdown;

    expect({ launches: childLaunchCount(), notices: restartNotices() }).toEqual({ launches: 1, notices: [] });
  });

  it('calls off the reopen of a timer that fired just before the shutdown', async () => {
    const { closeDaemon, fireRestartTimer, childLaunchCount, restartNotices } = await aDaemonWithAPendingRestart();

    fireRestartTimer();
    await closeDaemon();

    expect({ launches: childLaunchCount(), notices: restartNotices() }).toEqual({ launches: 1, notices: [] });
  });
});
