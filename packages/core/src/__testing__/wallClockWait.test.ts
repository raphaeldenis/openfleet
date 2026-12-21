import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LONG_WALL_CLOCK_WAIT_MS, settleWithinLongWait } from './wallClockWait.js';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('settleWithinLongWait', () => {
  it('returns what the work settles with and leaves no deadline pending', async () => {
    const answer = await settleWithinLongWait({ what: 'the answer', work: Promise.resolve(503) });

    expect(answer).toBe(503);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('names what did not settle once the long wall-clock wait passes', async () => {
    const neverSettling = new Promise<never>(() => undefined);

    const wait = settleWithinLongWait({ what: 'the answer', work: neverSettling });
    const rejection = expect(wait).rejects.toThrow(`the answer did not settle in ${LONG_WALL_CLOCK_WAIT_MS} ms`);
    await vi.advanceTimersByTimeAsync(LONG_WALL_CLOCK_WAIT_MS);

    await rejection;
  });

  it('rethrows the failure of the work and leaves no deadline pending', async () => {
    const failing = Promise.reject(new Error('the work failed'));

    await expect(settleWithinLongWait({ what: 'the answer', work: failing })).rejects.toThrow('the work failed');
    expect(vi.getTimerCount()).toBe(0);
  });
});
