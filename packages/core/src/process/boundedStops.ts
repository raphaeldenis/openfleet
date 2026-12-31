import { log } from '../logger.js';

/**
 * The time the daemon shutdown gives the stops it waits for (playbook runner, CI watch, worktree GC, integration poller), all together, before it closes the sessions.
 * It is at least the grace of a playbook script (SIGTERM, then SIGKILL after 2000 ms, plus 200 ms for its streams), so a script is killed before the wait is given up.
 */
export const AWAITED_STOPS_CEILING_MS = 2200;

/**
 * The time the daemon shutdown gives the transcript reads of the sessions it has just closed, all together.
 * It is waited for beside the power release, and is no longer than it, so the worst case of the shutdown is unchanged.
 */
export const CLOSED_SESSION_READS_CEILING_MS = 2000;

export interface BoundedStops {
  ceilingMs: number;
  /** Every stop by name; they all start together. */
  stops: Record<string, () => Promise<void>>;
  /** Called once with the names, and only the names, of the stops still running at the ceiling. */
  onUnfinished: (names: string[]) => void;
}

/** Starts every stop at once and resolves when all have ended or failed, or at the ceiling, whichever comes first. Never rejects. */
export async function stopsWithin({ ceilingMs, stops, onUnfinished }: BoundedStops): Promise<void> {
  const unfinished = new Set(Object.keys(stops));
  const ended = Object.entries(stops).map(async ([name, stop]) => {
    try {
      await stop();
    } catch {
      log('error', `shutdown: the stop of ${name} failed`);
    } finally {
      unfinished.delete(name);
    }
  });
  let timer: NodeJS.Timeout | undefined;
  const ceilingReached = new Promise<'ceiling'>((resolve) => { timer = setTimeout(() => resolve('ceiling'), ceilingMs); });
  try {
    const outcome = await Promise.race([Promise.all(ended).then(() => 'ended' as const), ceilingReached]);
    const isSomeStopStillRunning = outcome === 'ceiling' && unfinished.size > 0;
    if (isSomeStopStillRunning) onUnfinished([...unfinished]);
  } finally {
    clearTimeout(timer);
  }
}
