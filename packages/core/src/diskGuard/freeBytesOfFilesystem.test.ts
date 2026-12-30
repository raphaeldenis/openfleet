import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recentLogLines } from '../logger.js';
import { DiskGuard } from './diskGuard.js';
import { freeBytesOfFilesystem } from './freeBytesOfFilesystem.js';

/** A network mount that stopped answering: a synchronous call holds the event loop, an asynchronous one never settles. */
const deadMount = vi.hoisted(() => ({ statfsCalls: 0, syncBlockMs: 200, answersWithBytes: undefined as number | undefined }));

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  statfsSync: () => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, deadMount.syncBlockMs);
    throw new Error('the mount stopped answering');
  },
}));

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  // A real stat answers on the libuv pool, which the faked deadline timer does not wait for.
  stat: async () => ({}),
  statfs: () => {
    deadMount.statfsCalls++;
    const { answersWithBytes } = deadMount;
    return answersWithBytes === undefined ? new Promise(() => {}) : Promise.resolve({ bavail: answersWithBytes, bsize: 1 });
  },
}));

const LONGER_THAN_ANY_DEADLINE_MS = 60_000;

/** How the measurement ended, caught at once so a rejection is never left unhandled while the clock advances. */
const outcomeOf = async (path: string): Promise<'measured' | 'failed'> => {
  try {
    await freeBytesOfFilesystem(path);
    return 'measured';
  } catch {
    return 'failed';
  }
};

beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
afterEach(() => vi.useRealTimers());

describe('the default free-space probe on a mount that never answers', () => {
  it('lets the event loop run, then fails the measurement at its deadline', async () => {
    let hasEventLoopTurned = false;
    setImmediate(() => { hasEventLoopTurned = true; });

    const settlement = outcomeOf('/').then((outcome) => ({ outcome, hasEventLoopTurned }));
    await vi.advanceTimersByTimeAsync(LONGER_THAN_ANY_DEADLINE_MS);

    expect(await settlement).toEqual({ outcome: 'failed', hasEventLoopTurned: true });
  });

  it('makes the guard allow the call, as for any failed measurement', async () => {
    const guard = new DiskGuard({ probe: (path) => freeBytesOfFilesystem(path, { deadlineMs: 10 }), thresholds: { minFreeGiB: 20, rearmFreeGiB: 25 }, watchedPaths: ['/var'], onLow: () => {} });
    const logLinesBefore = recentLogLines().length;

    const verdict = guard.assertEnoughDiskSpace();
    await vi.advanceTimersByTimeAsync(10);

    await expect(verdict).resolves.toBeUndefined();
    expect(recentLogLines().slice(logLinesBefore).join('\n')).toContain('the free space could not be measured, the call is allowed (reason: probe_threw)');
  });

  it('measures again once a measurement is settled', async () => {
    deadMount.answersWithBytes = 1;
    const first = await freeBytesOfFilesystem('/tmp');
    deadMount.answersWithBytes = 2;
    const second = await freeBytesOfFilesystem('/tmp');
    deadMount.answersWithBytes = undefined;

    expect([first, second]).toEqual([1, 2]);
  });

  it('keeps one measurement in flight per path, however many calls wait for it', async () => {
    deadMount.statfsCalls = 0;

    const together = [outcomeOf('/usr'), outcomeOf('/usr')];
    await vi.advanceTimersByTimeAsync(LONGER_THAN_ANY_DEADLINE_MS);
    const later = outcomeOf('/usr');
    await vi.advanceTimersByTimeAsync(LONGER_THAN_ANY_DEADLINE_MS);

    expect(await Promise.all([...together, later])).toEqual(['failed', 'failed', 'failed']);
    expect(deadMount.statfsCalls).toBe(1);
  });
});
