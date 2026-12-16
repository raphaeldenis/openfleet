import { describe, expect, it } from 'vitest';
import { acquireSessionGate, type SessionGateAcquisition } from './geminiSessionGate.js';

const BOUND_MS = 100;
const EVENT_LOOP_DELAY_PAST_THE_BOUND_MS = 150;

function acquire(key: string): Promise<SessionGateAcquisition> {
  return acquireSessionGate({ key, maxWaitMs: BOUND_MS, abandonSignal: new AbortController().signal });
}

function blockTheEventLoopFor(durationMs: number): void {
  const endsAtMs = performance.now() + durationMs;
  while (performance.now() < endsAtMs) { /* the event loop is busy: no timer can fire */ }
}

describe('acquireSessionGate', () => {
  it('hands the gate over when the holder ends within the bound', async () => {
    const holder = await acquire('ends-within-the-bound');
    const waiter = acquire('ends-within-the-bound');

    if (holder.kind === 'acquired') holder.release();

    const acquisition = await waiter;
    if (acquisition.kind === 'acquired') acquisition.release();

    expect(acquisition.kind).toBe('acquired');
  });

  it('refuses a waiter whose holder ends only after the bound because the event loop was late, even though the holder ended first', async () => {
    const holder = await acquire('late-event-loop');
    const waiter = acquire('late-event-loop');

    if (holder.kind === 'acquired') holder.release();
    blockTheEventLoopFor(EVENT_LOOP_DELAY_PAST_THE_BOUND_MS);

    expect(await waiter).toEqual({ kind: 'timed_out' });
  });
});
