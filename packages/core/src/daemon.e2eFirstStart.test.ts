import { E2E_FLAG_ENV, E2E_FLAG_ON } from '@openfleet/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from './config.js';
import { startDaemon, type Daemon } from './daemon.js';
import { openDatabase } from './db/database.js';
import { describeError } from './errors/describeError.js';
import { EventBus } from './events/eventBus.js';
import { FakeHarness } from './harness/fakeHarness.js';
import { DEFAULT_LAUNCH_OUTPUT_TIMEOUT_MS, SessionService } from './sessions/sessionService.js';
import { createTempDirTracker } from './tempDirTracker.js';

const ONE_SECOND_MS = 1_000;
const FIVE_MINUTES_MS = 5 * 60_000;
const ONE_DAY_MS = 24 * 60 * 60_000;
const PAST_THE_DEFAULT_FIRST_START_TIMEOUT_AND_ESCALATION_MS = 60_000 + 30_000 + 10_000;
const fakeSessionSpec = { name: 'Alpha', emoji: '🧪', directory: '/tmp', harness: 'fake' } as const;

const tempDirs = createTempDirTracker();
let daemon: Daemon | undefined;

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await daemon?.close().catch(() => undefined);
  daemon = undefined;
  tempDirs.removeAll();
});

async function bootE2eDaemon() {
  const config = loadConfig({ OPENFLEET_HOME: tempDirs.make('of-e2e-first-start-'), OPENFLEET_PORT: '0', [E2E_FLAG_ENV]: E2E_FLAG_ON });
  daemon = await startDaemon(config);
  const api = (path: string, init: RequestInit = {}) => fetch(`${daemon!.server.url}${path}`, { ...init, headers: { 'content-type': 'application/json', authorization: `Bearer ${config.adminToken}` } });
  const createSession = async () => (await (await api('/api/sessions', { method: 'POST', body: JSON.stringify(fakeSessionSpec) })).json()) as { id: string };
  const readSession = async (id: string) => (await (await api(`/api/sessions/${id}`)).json()) as { state: string; closeReason?: string };
  return { createSession, readSession };
}

describe('a fake session that never reports its SessionStart', () => {
  it('stays open for 5 minutes in a daemon started with the e2e flag', async () => {
    const { createSession, readSession } = await bootE2eDaemon();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const session = await createSession();

    await vi.advanceTimersByTimeAsync(FIVE_MINUTES_MS);

    expect(await readSession(session.id)).toMatchObject({ state: 'starting' });
  });

  it('is closed as resume_timeout 24 hours after its latest launch attempt in a daemon started with the e2e flag, not before', async () => {
    const { createSession, readSession } = await bootE2eDaemon();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const session = await createSession();
    const relaunchedByTheLaunchWatchdogAt = DEFAULT_LAUNCH_OUTPUT_TIMEOUT_MS;
    const justBeforeTheFirstStartTimeout = ONE_DAY_MS + relaunchedByTheLaunchWatchdogAt - ONE_SECOND_MS;

    await vi.advanceTimersByTimeAsync(justBeforeTheFirstStartTimeout);
    const sessionJustBefore = await readSession(session.id);
    await vi.advanceTimersByTimeAsync(2 * ONE_SECOND_MS);
    const sessionJustAfter = await readSession(session.id);

    expect(sessionJustBefore).toMatchObject({ state: 'starting' });
    expect(sessionJustAfter).toMatchObject({ state: 'closed', closeReason: 'resume_timeout' });
  });

  it('is closed as resume_timeout under the default FakeHarness, outside the e2e wiring', async () => {
    vi.useFakeTimers();
    const sessions = new SessionService({ db: openDatabase(':memory:'), bus: new EventBus(), harnesses: [new FakeHarness()], baseUrl: 'http://127.0.0.1:0', worktreesRoot: '/tmp/of-wt', describeError });
    const session = await sessions.create(fakeSessionSpec);

    await vi.advanceTimersByTimeAsync(PAST_THE_DEFAULT_FIRST_START_TIMEOUT_AND_ESCALATION_MS);

    expect(sessions.get(session.id)).toMatchObject({ state: 'closed', closeReason: 'resume_timeout' });
  });
});
