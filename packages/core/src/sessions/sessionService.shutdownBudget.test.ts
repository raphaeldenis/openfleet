import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../db/database.js';
import { EventBus } from '../events/eventBus.js';
import { FakeHarness } from '../harness/fakeHarness.js';
import { recentLogLines } from '../logger.js';
import { RELEASE_GRACE_MS } from '../power/caffeinatePowerApi.js';
import { STREAMS_CLOSE_GRACE_MS, TERMINATION_GRACE_MS } from '../playbooks/scriptStepProcess.js';
import { AWAITED_STOPS_CEILING_MS, RELEASED_TRANSCRIPT_READS_CEILING_MS } from '../process/boundedStops.js';
import { DEFAULT_GUARD_TIMEOUT_MS } from '../process/shutdownHandler.js';
import { DEFAULT_CLEAR_FLUSH_GRACE_MS, SHUTDOWN_CLOSE_ESCALATE_MS, SHUTDOWN_FORCE_KILL_GRACE_MS, SessionService } from './sessionService.js';

// What server.close, todos.stop and the wait for the leftover listing (at most 3000 ms from the start of the shutdown, in parallel with the rest) may take after closeAll.
// server.close measured 0.1 ms with sessions open; this is a stated rest, not a measurement.
const REST_AFTER_CLOSE_ALL_MS = 800;

const SPEC = { directory: '/tmp', name: 'worker', emoji: '🤖', harness: 'fake' } as const;
const WORST_CASE_CLOSE_ALL_MS = SHUTDOWN_CLOSE_ESCALATE_MS + SHUTDOWN_FORCE_KILL_GRACE_MS;
const hook = (sessionId: string, event: object) => ({ kind: 'hook' as const, event: { session_id: sessionId, ...event } as never });

function bootDaemon() {
  const harness = new FakeHarness();
  const service = new SessionService({ db: openDatabase(':memory:'), bus: new EventBus(), harnesses: [harness], baseUrl: 'http://127.0.0.1:0', worktreesRoot: '/tmp/of-wt', launchOutputTimeoutMs: 600_000, firstStartTimeoutMs: 600_000 });
  return { service, harness };
}

async function sessionWithProcessDeafToKill() {
  const { service, harness } = bootDaemon();
  const session = await service.create(SPEC);
  harness.markPrompted(session.id);
  service.applyInput(session.id, hook(session.id, { hook_event_name: 'SessionStart' }));
  harness.handles[0]!.neverDies = true;
  return { service, harness, session };
}

function trackSettlement(promise: Promise<void>) {
  const state = { settled: false };
  void promise.then(() => { state.settled = true; });
  return state;
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('the daemon shutdown budget', () => {
  it('the awaited stops, closeAll, the power release and the rest stay under the shutdown guard', () => {
    const closeAllWorstCaseMs = DEFAULT_CLEAR_FLUSH_GRACE_MS + SHUTDOWN_CLOSE_ESCALATE_MS + SHUTDOWN_FORCE_KILL_GRACE_MS;
    const powerReleaseWorstCaseMs = 2 * RELEASE_GRACE_MS;

    const afterCloseAllMs = Math.max(powerReleaseWorstCaseMs, RELEASED_TRANSCRIPT_READS_CEILING_MS);
    const closeAllAndPowerMs = closeAllWorstCaseMs + afterCloseAllMs;
    const boundedMs = AWAITED_STOPS_CEILING_MS + closeAllAndPowerMs;

    expect(closeAllAndPowerMs).toBe(7000);
    expect(boundedMs).toBe(9200);
    expect(boundedMs + REST_AFTER_CLOSE_ALL_MS).toBeLessThanOrEqual(DEFAULT_GUARD_TIMEOUT_MS);
  });

  it('the ceiling of the awaited stops covers the grace of a playbook script, so the script is killed before the wait is given up', () => {
    const scriptGraceMs = TERMINATION_GRACE_MS + STREAMS_CLOSE_GRACE_MS;

    expect(AWAITED_STOPS_CEILING_MS).toBeGreaterThanOrEqual(scriptGraceMs);
  });

  describe('closeAll on a process that survives SIGKILL', () => {
    it('resolves once the shutdown escalation and the shutdown grace after the force kill have passed', async () => {
      const { service, session } = await sessionWithProcessDeafToKill();
      const shutdown = trackSettlement(service.closeAll());

      await vi.advanceTimersByTimeAsync(WORST_CASE_CLOSE_ALL_MS - 1);
      expect(shutdown.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect(shutdown.settled).toBe(true);
      expect(service.get(session.id)?.state).toBe('closed');
    });

    it('sends the force kill at the shutdown escalation delay', async () => {
      const { service, harness } = await sessionWithProcessDeafToKill();
      void service.closeAll();

      await vi.advanceTimersByTimeAsync(SHUTDOWN_CLOSE_ESCALATE_MS - 1);
      expect(harness.handles[0]!.forceKilled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect(harness.handles[0]!.forceKilled).toBe(true);
    });

    it('warns kill_failed with the time it actually waited after the force kill', async () => {
      const { service } = await sessionWithProcessDeafToKill();
      const logLinesBefore = recentLogLines().length;
      void service.closeAll();

      await vi.advanceTimersByTimeAsync(WORST_CASE_CLOSE_ALL_MS);

      const warning = recentLogLines().slice(logLinesBefore).find((line) => line.includes('kill_failed'));
      expect(warning).toContain(`${SHUTDOWN_FORCE_KILL_GRACE_MS} ms`);
    });

    it('warns kill_failed with the session id', async () => {
      const { service, session } = await sessionWithProcessDeafToKill();
      const logLinesBefore = recentLogLines().length;
      void service.closeAll();

      await vi.advanceTimersByTimeAsync(WORST_CASE_CLOSE_ALL_MS);

      const warning = recentLogLines().slice(logLinesBefore).find((line) => line.includes('kill_failed'));
      expect(warning).toContain(session.id);
    });
  });

  describe('the kill waits of ordinary closes', () => {
    it('leave no timer armed when the shutdown begins', async () => {
      const { service } = bootDaemon();
      for (const name of ['first', 'second', 'third']) {
        const session = await service.create({ ...SPEC, name });
        await service.close(session.id);
      }
      const armedTimersBeforeShutdown = vi.getTimerCount();

      void service.closeAll();

      expect(vi.getTimerCount()).toBe(armedTimersBeforeShutdown);
    });
  });

  describe('an ordinary close outside a shutdown on a process that survives SIGKILL', () => {
    const ORDINARY_TERM_WAIT_MS = 5000;
    const ORDINARY_FORCE_KILL_GRACE_MS = 10_000;

    it('keeps the ordinary waits: the force kill at 5 seconds, the closure 10 seconds after it', async () => {
      const { service, harness, session } = await sessionWithProcessDeafToKill();
      const close = trackSettlement(service.close(session.id));

      await vi.advanceTimersByTimeAsync(ORDINARY_TERM_WAIT_MS - 1);
      expect(harness.handles[0]!.forceKilled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(harness.handles[0]!.forceKilled).toBe(true);
      await vi.advanceTimersByTimeAsync(ORDINARY_FORCE_KILL_GRACE_MS - 1);
      expect(close.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect(close.settled).toBe(true);
      expect(service.get(session.id)?.state).toBe('closed');
    });
  });

  describe('the exit subscriptions of a close on a process that survives SIGKILL', () => {
    const ORDINARY_TERM_WAIT_MS = 5000;
    const ORDINARY_FORCE_KILL_GRACE_MS = 10_000;

    function countExitSubscriptionsStillLiveOn(handle: { onExit: (listener: never) => () => void }) {
      const originalOnExit = handle.onExit.bind(handle);
      const state = { live: 0 };
      handle.onExit = (listener) => {
        state.live += 1;
        const unsubscribe = originalOnExit(listener);
        let isReleased = false;
        return () => {
          if (!isReleased) state.live -= 1;
          isReleased = true;
          unsubscribe();
        };
      };
      return state;
    }

    it('leave no exit subscriber on the handle once the close gave up waiting', async () => {
      const { service, harness, session } = await sessionWithProcessDeafToKill();
      const subscriptions = countExitSubscriptionsStillLiveOn(harness.handles[0]!);
      const close = trackSettlement(service.close(session.id));

      await vi.advanceTimersByTimeAsync(ORDINARY_TERM_WAIT_MS + ORDINARY_FORCE_KILL_GRACE_MS);

      expect(close.settled).toBe(true);
      expect(subscriptions.live).toBe(0);
    });
  });

  describe('a session being relaunched when the shutdown begins', () => {
    const MS_INTO_THE_TERM_WAIT_WHEN_SHUTDOWN_BEGINS = 1000;
    const MS_INTO_THE_KILL_WAIT_WHEN_SHUTDOWN_BEGINS = 1000;
    const ORDINARY_TERM_WAIT_MS = 5000;

    it('is closed within the shutdown budget counted from the start of the shutdown, without launching a new process', async () => {
      const { service, harness, session } = await sessionWithProcessDeafToKill();
      service.updateModel(session.id, 'claude-opus-5-5');
      await vi.advanceTimersByTimeAsync(MS_INTO_THE_TERM_WAIT_WHEN_SHUTDOWN_BEGINS);
      const shutdown = trackSettlement(service.closeAll());

      await vi.advanceTimersByTimeAsync(WORST_CASE_CLOSE_ALL_MS);

      expect(shutdown.settled).toBe(true);
      expect(service.get(session.id)?.state).toBe('closed');
      expect(harness.launches).toHaveLength(1);
    });

    it('is closed without a new process when the old process really exits after the shutdown begins', async () => {
      const { service, harness, session } = await sessionWithProcessDeafToKill();
      harness.handles[0]!.neverDies = false;
      harness.handles[0]!.ignoresGracefulKill = true;
      service.updateModel(session.id, 'claude-opus-5-5');
      await vi.advanceTimersByTimeAsync(MS_INTO_THE_TERM_WAIT_WHEN_SHUTDOWN_BEGINS);
      const shutdown = trackSettlement(service.closeAll());

      await vi.advanceTimersByTimeAsync(SHUTDOWN_CLOSE_ESCALATE_MS);

      expect(shutdown.settled).toBe(true);
      expect(service.get(session.id)?.state).toBe('closed');
      expect(service.get(session.id)?.closeReason).toBe('daemon_shutdown');
      expect(harness.launches).toHaveLength(1);
    });

    it('is closed within the shutdown grace after the force kill when the shutdown begins while that grace runs', async () => {
      const { service, session } = await sessionWithProcessDeafToKill();
      service.updateModel(session.id, 'claude-opus-5-5');
      await vi.advanceTimersByTimeAsync(ORDINARY_TERM_WAIT_MS + MS_INTO_THE_KILL_WAIT_WHEN_SHUTDOWN_BEGINS);
      const shutdown = trackSettlement(service.closeAll());

      await vi.advanceTimersByTimeAsync(SHUTDOWN_FORCE_KILL_GRACE_MS);

      expect(shutdown.settled).toBe(true);
      expect(service.get(session.id)?.state).toBe('closed');
    });
  });
});
