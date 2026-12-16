const holders = new Map<string, Promise<void>>();

export type SessionGateAcquisition =
  | { kind: 'acquired'; release: () => void }
  | { kind: 'timed_out' }
  | { kind: 'abandoned' };

type WaitOutcome = 'holder_ended' | 'timed_out' | 'abandoned';

/**
 * Hands the session home to one turn at a time, across every handle of this process.
 * Waits at most `maxWaitMs` for the holder to end, and stops waiting as soon as `abandonSignal` aborts.
 */
export async function acquireSessionGate({ key, maxWaitMs, abandonSignal }: { key: string; maxWaitMs: number; abandonSignal: AbortSignal }): Promise<SessionGateAcquisition> {
  const deadlineAtMs = performance.now() + maxWaitMs;
  for (let holder = holders.get(key); holder !== undefined; holder = holders.get(key)) {
    const outcome = await waitForHolder({ holder, maxWaitMs: deadlineAtMs - performance.now(), abandonSignal });
    if (outcome === 'abandoned') return { kind: 'abandoned' };
    const isPastTheDeadline = outcome === 'timed_out' || performance.now() >= deadlineAtMs;
    if (isPastTheDeadline) return { kind: 'timed_out' };
  }
  let endOfTurn: () => void = () => undefined;
  const held = new Promise<void>((resolveHeld) => { endOfTurn = resolveHeld; });
  holders.set(key, held);
  return { kind: 'acquired', release: () => { holders.delete(key); endOfTurn(); } };
}

function waitForHolder({ holder, maxWaitMs, abandonSignal }: { holder: Promise<void>; maxWaitMs: number; abandonSignal: AbortSignal }): Promise<WaitOutcome> {
  return new Promise((resolveOutcome) => {
    const settle = (outcome: WaitOutcome): void => {
      clearTimeout(timer);
      abandonSignal.removeEventListener('abort', onAbandon);
      resolveOutcome(outcome);
    };
    const onAbandon = (): void => settle('abandoned');
    const timer = setTimeout(() => settle('timed_out'), Math.max(0, maxWaitMs));
    abandonSignal.addEventListener('abort', onAbandon, { once: true });
    if (abandonSignal.aborted) onAbandon();
    void holder.then(() => settle('holder_ended'));
  });
}
