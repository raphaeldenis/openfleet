import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installShutdownHandler, MAX_SHUTDOWN_TOTAL_MS } from './shutdownHandler.js';

function fakeProcess() {
  const listeners = new Map<string, () => void>();
  const proc = {
    on: vi.fn((event: string, listener: () => void) => { listeners.set(event, listener); }),
    exit: vi.fn(),
  } as unknown as NodeJS.Process;
  return { proc, fire: (event: string) => listeners.get(event)?.() };
}

describe('installShutdownHandler', () => {
  it('listens on both SIGINT and SIGTERM', () => {
    const { proc } = fakeProcess();

    installShutdownHandler(async () => {}, proc);

    expect(proc.on).toHaveBeenCalledWith('SIGINT', expect.any(Function));
    expect(proc.on).toHaveBeenCalledWith('SIGTERM', expect.any(Function));
  });

  it('runs the shutdown callback once even when a second signal arrives before the first finishes (AUD-08)', async () => {
    const { proc, fire } = fakeProcess();
    let resolveShutdown = () => {};
    const shutdown = vi.fn(() => new Promise<void>((resolve) => { resolveShutdown = resolve; }));
    installShutdownHandler(shutdown, proc);

    fire('SIGTERM');
    fire('SIGINT'); // arrives while the first shutdown is still in flight

    expect(shutdown).toHaveBeenCalledTimes(1);
    resolveShutdown();
    await vi.waitFor(() => expect(proc.exit).toHaveBeenCalledWith(0));
    expect(proc.exit).toHaveBeenCalledTimes(1);
  });

  it('does not run the shutdown callback again once it has already completed', async () => {
    const { proc, fire } = fakeProcess();
    const shutdown = vi.fn(() => Promise.resolve());
    installShutdownHandler(shutdown, proc);

    fire('SIGTERM');
    await vi.waitFor(() => expect(proc.exit).toHaveBeenCalledTimes(1));
    fire('SIGINT');

    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(proc.exit).toHaveBeenCalledTimes(1);
  });

  it('exits with code 1 when the shutdown callback rejects (AUD-08)', async () => {
    const { proc, fire } = fakeProcess();
    const shutdown = vi.fn(() => Promise.reject(new Error('sessions.closeAll() failed')));
    installShutdownHandler(shutdown, proc);

    fire('SIGTERM');

    await vi.waitFor(() => expect(proc.exit).toHaveBeenCalledWith(1));
    expect(proc.exit).toHaveBeenCalledTimes(1);
  });

  it('tells the process the shutdown began, once, before it runs the shutdown callback', () => {
    const { proc, fire } = fakeProcess();
    const order: string[] = [];
    installShutdownHandler(() => { order.push('shutdown'); return new Promise<void>(() => {}); }, proc, { onShutdownBegin: () => order.push('began') });

    fire('SIGTERM');
    fire('SIGINT');

    expect(order).toEqual(['began', 'shutdown']);
  });

  it('exits with code 0 when the shutdown callback resolves', async () => {
    const { proc, fire } = fakeProcess();
    installShutdownHandler(() => Promise.resolve(), proc);

    fire('SIGTERM');

    await vi.waitFor(() => expect(proc.exit).toHaveBeenCalledWith(0));
  });

  it('force-exits with code 3 if shutdown has not settled by the guard timeout: a supervisor may restart, nothing was half-written (AUD-08)', async () => {
    vi.useFakeTimers();
    const { proc, fire } = fakeProcess();
    const shutdown = vi.fn(() => new Promise<void>(() => {})); // never settles
    installShutdownHandler(shutdown, proc, { guardTimeoutMs: 10_000 });

    fire('SIGTERM');
    expect(proc.exit).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(10_000);

    expect(proc.exit).toHaveBeenCalledWith(3);
    expect(proc.exit).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
});

describe('installShutdownHandler, signal during boot', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function signalDuringBoot() {
    const { proc, fire } = fakeProcess();
    let finishBoot = () => {};
    const bootSettled = new Promise<void>((resolve) => { finishBoot = resolve; });
    const closeNeverEnds = async () => { await bootSettled; await new Promise<void>(() => {}); };
    installShutdownHandler(closeNeverEnds, proc, { bootSettled });
    fire('SIGTERM');
    return { proc, finishBoot };
  }

  async function expectForcedExitAt(proc: NodeJS.Process, millisecondsFromNow: number) {
    await vi.advanceTimersByTimeAsync(millisecondsFromNow - 1);
    expect(proc.exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(proc.exit).toHaveBeenCalledExactlyOnceWith(3);
  }

  it.each([
    { bootEndsAt: 9_900, forcedExitAt: 11_500 },
    { bootEndsAt: 9_500, forcedExitAt: 11_500 },
    { bootEndsAt: 8_000, forcedExitAt: 11_000 },
    { bootEndsAt: 1_000, forcedExitAt: 10_000 },
  ])('exits with code 3 at $forcedExitAt ms when the boot ends $bootEndsAt ms after the signal and the close hangs', async ({ bootEndsAt, forcedExitAt }) => {
    const { proc, finishBoot } = signalDuringBoot();

    await vi.advanceTimersByTimeAsync(bootEndsAt);
    finishBoot();

    await expectForcedExitAt(proc, forcedExitAt - bootEndsAt);
  });

  it('exits with code 3 at 10 s when the boot never ends', async () => {
    const { proc } = signalDuringBoot();

    await expectForcedExitAt(proc, 10_000);
  });

  it('keeps the guard delay when the boot ended before the signal', async () => {
    const { proc, fire } = fakeProcess();
    installShutdownHandler(() => new Promise<void>(() => {}), proc, { guardTimeoutMs: 500, bootSettled: Promise.resolve() });
    await vi.advanceTimersByTimeAsync(0);

    fire('SIGTERM');

    await expectForcedExitAt(proc, 500);
  });

  it('caps the total below the delay after which the desktop app kills the daemon', () => {
    const desktopSupervisor = readFileSync(join(import.meta.dirname, '../../../../apps/desktop/src-tauri/src/daemon.rs'), 'utf8');
    const graceSeconds = /GRACE_BEFORE_SIGKILL: Duration = Duration::from_secs\((\d+)\)/.exec(desktopSupervisor)?.[1];

    expect(MAX_SHUTDOWN_TOTAL_MS).toBeLessThan(Number(graceSeconds) * 1000);
  });
});
