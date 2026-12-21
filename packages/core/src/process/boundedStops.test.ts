import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recentLogLines } from '../logger.js';
import { AWAITED_STOPS_CEILING_MS, stopsWithin } from './boundedStops.js';
import { installShutdownHandler } from './shutdownHandler.js';

const neverEnds = () => new Promise<void>(() => {});
const endsAfter = (delayMs: number) => () => new Promise<void>((resolve) => { setTimeout(resolve, delayMs); });

function trackSettlement(promise: Promise<void>) {
  const state = { settled: false };
  void promise.then(() => { state.settled = true; });
  return state;
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('stopsWithin', () => {
  it('starts every stop before any of them has ended', () => {
    const started: string[] = [];
    const recordingStop = (name: string) => () => { started.push(name); return neverEnds(); };

    void stopsWithin({ ceilingMs: AWAITED_STOPS_CEILING_MS, stops: { playbookRunner: recordingStop('playbookRunner'), ciWatch: recordingStop('ciWatch') }, onUnfinished: () => {} });

    expect(started).toEqual(['playbookRunner', 'ciWatch']);
  });

  it('resolves as soon as every stop has ended, without naming any', async () => {
    const onUnfinished = vi.fn();
    const waiting = trackSettlement(stopsWithin({ ceilingMs: AWAITED_STOPS_CEILING_MS, stops: { playbookRunner: endsAfter(100), ciWatch: endsAfter(300) }, onUnfinished }));

    await vi.advanceTimersByTimeAsync(300);

    expect(waiting.settled).toBe(true);
    expect(onUnfinished).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resolves at the ceiling, not before, when a stop never ends', async () => {
    const waiting = trackSettlement(stopsWithin({ ceilingMs: AWAITED_STOPS_CEILING_MS, stops: { ciWatch: neverEnds }, onUnfinished: () => {} }));

    await vi.advanceTimersByTimeAsync(AWAITED_STOPS_CEILING_MS - 1);
    expect(waiting.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(waiting.settled).toBe(true);
  });

  it('names the stops that did not end at the ceiling and only those', async () => {
    const onUnfinished = vi.fn();
    void stopsWithin({ ceilingMs: AWAITED_STOPS_CEILING_MS, stops: { playbookRunner: endsAfter(10), ciWatch: neverEnds, worktreeGc: neverEnds }, onUnfinished });

    await vi.advanceTimersByTimeAsync(AWAITED_STOPS_CEILING_MS);

    expect(onUnfinished).toHaveBeenCalledExactlyOnceWith(['ciWatch', 'worktreeGc']);
  });

  it('journals by name a stop that throws synchronously and does not block the others', async () => {
    const onUnfinished = vi.fn();
    const throwsAtOnce = (): Promise<void> => { throw new Error('boom'); };
    const logLinesBefore = recentLogLines().length;
    const waiting = trackSettlement(stopsWithin({ ceilingMs: AWAITED_STOPS_CEILING_MS, stops: { ciWatch: throwsAtOnce, worktreeGc: endsAfter(10) }, onUnfinished }));

    await vi.advanceTimersByTimeAsync(10);

    const journal = recentLogLines().slice(logLinesBefore).join('\n');
    expect(journal).toContain('shutdown: the stop of ciWatch failed');
    expect(waiting.settled).toBe(true);
    expect(onUnfinished).not.toHaveBeenCalled();
  });

  it('does not wait on, and does not name, a stop that failed', async () => {
    const onUnfinished = vi.fn();
    const waiting = trackSettlement(stopsWithin({ ceilingMs: AWAITED_STOPS_CEILING_MS, stops: { ciWatch: () => Promise.reject(new Error('boom')) }, onUnfinished }));

    await vi.advanceTimersByTimeAsync(0);

    expect(waiting.settled).toBe(true);
    expect(onUnfinished).not.toHaveBeenCalled();
  });
});

describe('a shutdown whose stop never ends', () => {
  const fakeProcess = () => {
    const listeners = new Map<string, () => void>();
    const proc = { on: (event: string, listener: () => void) => { listeners.set(event, listener); }, exit: vi.fn() } as unknown as NodeJS.Process;
    return { proc, fire: (event: string) => listeners.get(event)?.() };
  };

  it('calls closeAll at the ceiling and exits 0, not 3', async () => {
    const { proc, fire } = fakeProcess();
    const closeAll = vi.fn(() => Promise.resolve());
    installShutdownHandler(async () => {
      await stopsWithin({ ceilingMs: AWAITED_STOPS_CEILING_MS, stops: { ciWatch: neverEnds }, onUnfinished: () => {} });
      await closeAll();
    }, proc);

    fire('SIGTERM');
    await vi.advanceTimersByTimeAsync(AWAITED_STOPS_CEILING_MS - 1);
    expect(closeAll).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(closeAll).toHaveBeenCalledOnce();
    expect(proc.exit).toHaveBeenCalledExactlyOnceWith(0);
  });
});
