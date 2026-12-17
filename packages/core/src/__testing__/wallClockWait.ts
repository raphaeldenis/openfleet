/** How long a test waits on real time for real child processes to act, so a loaded machine does not turn a slow start into a failure; the effective bound of a wait is the smaller of this constant and the enclosing test's timeout (20 s in vitest core unless the test raises its own). */
export const LONG_WALL_CLOCK_WAIT_MS = 30_000;
