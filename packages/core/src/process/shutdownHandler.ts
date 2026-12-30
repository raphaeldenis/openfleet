import { EXIT_CODES } from './exitCodes.js';

export const DEFAULT_GUARD_TIMEOUT_MS = 10_000;
/**
 * The time a close keeps when the boot ends after the signal. The total cap wins over it: a boot that ends more than
 * 8.5 s after the signal leaves close less than 3 s, and a dragging stop can then precede session closing.
 */
export const MIN_CLOSE_WINDOW_MS = 3_000;
/** From the signal to the forced exit, at most. Stays below the delay after which the desktop app kills the daemon. */
export const MAX_SHUTDOWN_TOTAL_MS = 11_500;

export interface ShutdownHandlerOptions {
  guardTimeoutMs?: number;
  /** Settles when the boot is over: a signal received before that moves the guard so that close keeps its window. */
  bootSettled?: Promise<unknown>;
  /** Called once, when the first signal starts the shutdown. */
  onShutdownBegin?: () => void;
}

// SIGINT and SIGTERM both map to the same shutdown, and a second signal (a user pressing Ctrl-C twice, or
// a supervisor sending TERM then KILL's gentler cousin again) must not run it a second time in parallel —
// closeAll()-ing every session twice concurrently is at best redundant, at worst racing itself (AUD-08).
// A shutdown that rejects or hangs must still exit the process with a failure code rather than leaving the
// daemon stuck or crashing on an unhandled rejection (AUD-08).
export function installShutdownHandler(shutdown: () => Promise<void>, proc: NodeJS.Process = process, options: ShutdownHandlerOptions = {}): () => void {
  const guardTimeoutMs = options.guardTimeoutMs ?? DEFAULT_GUARD_TIMEOUT_MS;
  let shuttingDown = false;
  let isBootOver = false;
  let onBootOver = (): void => {};
  const markBootOver = (): void => { isBootOver = true; onBootOver(); };
  void options.bootSettled?.then(markBootOver, markBootOver);
  const handleSignal = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    options.onShutdownBegin?.();
    let settled = false;
    const signalledAt = performance.now();
    const armGuard = (delayMs: number): NodeJS.Timeout => {
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        proc.exit(EXIT_CODES.shutdownHung);
      }, delayMs);
      timer.unref?.();
      return timer;
    };
    let guard = armGuard(guardTimeoutMs);
    const keepCloseWindow = (): void => {
      if (settled) return;
      const bootDurationMs = performance.now() - signalledAt;
      const deadlineMs = Math.min(bootDurationMs + MIN_CLOSE_WINDOW_MS, MAX_SHUTDOWN_TOTAL_MS);
      const isGuardLongEnough = deadlineMs <= guardTimeoutMs;
      if (isGuardLongEnough) return;
      clearTimeout(guard);
      guard = armGuard(deadlineMs - bootDurationMs);
    };
    if (!isBootOver) onBootOver = keepCloseWindow;
    void shutdown().then(
      () => { if (settled) return; settled = true; clearTimeout(guard); proc.exit(EXIT_CODES.cleanShutdown); },
      () => { if (settled) return; settled = true; clearTimeout(guard); proc.exit(EXIT_CODES.failed); },
    );
  };
  for (const signal of ['SIGINT', 'SIGTERM'] as const) proc.on(signal, handleSignal);
  return handleSignal;
}
