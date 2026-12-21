/** How long a test waits on real time for real child processes to act, so a loaded machine does not turn a slow start into a failure; the effective bound of a wait is the smaller of this constant and the enclosing test's timeout (20 s in vitest core unless the test raises its own). */
export const LONG_WALL_CLOCK_WAIT_MS = 30_000;


/** Returns what the awaited work settles with, or rejects with `what` named once the long wall-clock wait passes; the deadline is cleared as soon as the work settles. */
export async function settleWithinLongWait<T>({ what, work }: { what: string; work: Promise<T> }): Promise<T> {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const deadlineReached = new Promise<never>((_, reject) => {
    deadline = setTimeout(() => reject(new Error(`${what} did not settle in ${LONG_WALL_CLOCK_WAIT_MS} ms`)), LONG_WALL_CLOCK_WAIT_MS);
  });
  try {
    return await Promise.race([work, deadlineReached]);
  } finally {
    clearTimeout(deadline);
  }
}
