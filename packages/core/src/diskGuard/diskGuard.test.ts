import { OpenFleetError } from '@openfleet/shared';
import { describe, expect, it } from 'vitest';
import { recentLogLines } from '../logger.js';
import { DiskGuard, GIB, type DiskLowAlert } from './diskGuard.js';

const THRESHOLDS = { minFreeGiB: 20, rearmFreeGiB: 25 };

function guardWithFreeGiB({ initialFreeGiB, watchedPaths = ['/home', '/worktrees'] }: { initialFreeGiB: number; watchedPaths?: string[] }) {
  const state = { freeGiB: initialFreeGiB, probedPaths: [] as string[] };
  const alerts: DiskLowAlert[] = [];
  const guard = new DiskGuard({
    probe: (path) => {
      state.probedPaths.push(path);
      return state.freeGiB * GIB;
    },
    thresholds: THRESHOLDS,
    watchedPaths,
    onLow: (alert) => alerts.push(alert),
  });
  return { guard, state, alerts };
}

async function refusalOf(action: () => Promise<void>): Promise<OpenFleetError> {
  try {
    await action();
  } catch (error) {
    return error as OpenFleetError;
  }
  throw new Error('expected the guard to refuse');
}

describe('DiskGuard', () => {
  it('refuses with disk_space_low when the free space is under the threshold', async () => {
    const { guard } = guardWithFreeGiB({ initialFreeGiB: 19.9 });

    const refusal = await refusalOf(() => guard.assertEnoughDiskSpace());

    expect(refusal).toBeInstanceOf(OpenFleetError);
    expect(refusal.code).toBe('disk_space_low');
    expect(refusal.options.detail).toEqual({ freeGiB: 19.9, minGiB: 20 });
  });

  it('allows exactly the threshold and anything above', async () => {
    const { guard } = guardWithFreeGiB({ initialFreeGiB: 20 });

    await expect(guard.assertEnoughDiskSpace()).resolves.toBeUndefined();
  });

  it('judges the fullest of the watched filesystems', async () => {
    const probedFreeGiB = new Map([['/home', 500], ['/worktrees', 12]]);
    const guard = new DiskGuard({ probe: (path) => probedFreeGiB.get(path)! * GIB, thresholds: THRESHOLDS, watchedPaths: ['/home', '/worktrees'], onLow: () => {} });

    expect((await refusalOf(() => guard.assertEnoughDiskSpace())).options.detail).toEqual({ freeGiB: 12, minGiB: 20 });
  });

  it('warns of a failed measurement without naming a call when only the free space is asked', async () => {
    const guard = new DiskGuard({ probe: () => { throw new Error('statfs exploded'); }, thresholds: THRESHOLDS, watchedPaths: ['/home'], onLow: () => {} });
    const logLinesBefore = recentLogLines().length;

    await guard.fullestFreeBytes();

    const warning = recentLogLines().slice(logLinesBefore).join('\n');
    expect(warning).toContain('disk guard: the free space could not be measured (reason: probe_threw)');
    expect(warning).not.toContain('call');
  });

  it('allows and logs a warning when the probe throws', async () => {
    const guard = new DiskGuard({ probe: () => { throw new Error('statfs exploded'); }, thresholds: THRESHOLDS, watchedPaths: ['/home'], onLow: () => {} });
    const logLinesBefore = recentLogLines().length;

    await expect(guard.assertEnoughDiskSpace()).resolves.toBeUndefined();

    expect(recentLogLines().slice(logLinesBefore).join('\n')).toContain('disk guard: the free space could not be measured (reason: probe_threw)');
  });

  it('never puts the text of the probe failure or a path in its warning', async () => {
    const guard = new DiskGuard({ probe: () => { throw new Error('statfs failed on /Users/someone/secret-project'); }, thresholds: THRESHOLDS, watchedPaths: ['/home'], onLow: () => {} });
    const logLinesBefore = recentLogLines().length;

    await guard.assertEnoughDiskSpace();

    const warning = recentLogLines().slice(logLinesBefore).join('\n');
    expect(warning).toContain('probe_threw');
    expect(warning).not.toContain('secret-project');
    expect(warning).not.toContain('/Users');
  });

  it.each([['NaN', Number.NaN], ['a negative number', -5 * GIB], ['Infinity', Number.POSITIVE_INFINITY], ['a bigint', 5n], ['a numeric string', '5000000000']])('allows and warns with a safe code when the probe answers %s', async (_label, value) => {
    const alerts: DiskLowAlert[] = [];
    const guard = new DiskGuard({ probe: () => value as never, thresholds: THRESHOLDS, watchedPaths: ['/home'], onLow: (alert) => alerts.push(alert) });
    const logLinesBefore = recentLogLines().length;

    await expect(guard.assertEnoughDiskSpace()).resolves.toBeUndefined();

    expect(recentLogLines().slice(logLinesBefore).join('\n')).toContain('probe_returned_invalid_value');
    expect(alerts).toEqual([]);
  });

  it('treats one invalid volume as a failed measurement even when another volume is low', async () => {
    const answers = new Map<string, unknown>([['/home', Number.NaN], ['/worktrees', 3 * GIB]]);
    const guard = new DiskGuard({ probe: (path) => answers.get(path) as number, thresholds: THRESHOLDS, watchedPaths: ['/home', '/worktrees'], onLow: () => {} });

    await expect(guard.assertEnoughDiskSpace()).resolves.toBeUndefined();
  });

  it('keeps the newer reading when an older one answers after it', async () => {
    const answers: Array<(freeBytes: number) => void> = [];
    let isHeld = false;
    const guard = new DiskGuard({ probe: () => (isHeld ? new Promise<number>((resolve) => answers.push(resolve)) : 5 * GIB), thresholds: THRESHOLDS, watchedPaths: ['/home'], onLow: () => {} });
    await expect(guard.assertEnoughDiskSpace()).rejects.toThrow();
    isHeld = true;

    const older = guard.fullestFreeBytes();
    const newer = guard.fullestFreeBytes();
    await new Promise((resolve) => setImmediate(resolve));
    answers[1]!(10 * GIB);
    await newer;
    answers[0]!(3 * GIB);
    await older;
    const alert = guard.activeAlert();
    await new Promise((resolve) => setImmediate(resolve));
    answers[2]!(Number.NaN);

    expect((await alert)?.freeGiB).toBe(10);
  });

  it.each([
    ['allows when the newer reading is fine', { olderFreeGiB: 3, newerFreeGiB: 100, olderVerdict: 'allowed' }],
    ['refuses when the newer reading is low', { olderFreeGiB: 100, newerFreeGiB: 3, olderVerdict: 'refused' }],
  ])('%s, for a call whose own older reading answers after it', async (_label, { olderFreeGiB, newerFreeGiB, olderVerdict }) => {
    const answers: Array<(freeBytes: number) => void> = [];
    const guard = new DiskGuard({ probe: () => new Promise<number>((resolve) => answers.push(resolve)), thresholds: THRESHOLDS, watchedPaths: ['/home'], onLow: () => {} });
    const verdictOf = (call: Promise<void>) => call.then(() => 'allowed', () => 'refused');

    const older = verdictOf(guard.assertEnoughDiskSpace());
    const newer = verdictOf(guard.assertEnoughDiskSpace());
    await new Promise((resolve) => setImmediate(resolve));
    answers[1]!(newerFreeGiB * GIB);
    await newer;
    answers[0]!(olderFreeGiB * GIB);

    expect(await older).toBe(olderVerdict);
  });

  it('alerts once for ten refusals in a row', async () => {
    const { guard, alerts } = guardWithFreeGiB({ initialFreeGiB: 19 });

    for (let call = 0; call < 10; call++) await refusalOf(() => guard.assertEnoughDiskSpace());

    expect(alerts).toEqual([{ freeGiB: 19, minGiB: 20 }]);
  });

  it('stays disarmed at 22 GiB, rearms at 25 GiB, then alerts again on the next refusal', async () => {
    const { guard, state, alerts } = guardWithFreeGiB({ initialFreeGiB: 19 });
    await refusalOf(() => guard.assertEnoughDiskSpace());

    state.freeGiB = 22;
    await guard.assertEnoughDiskSpace();
    state.freeGiB = 19;
    await refusalOf(() => guard.assertEnoughDiskSpace());
    expect(alerts).toHaveLength(1);

    state.freeGiB = 26;
    await guard.assertEnoughDiskSpace();
    state.freeGiB = 18.5;
    await refusalOf(() => guard.assertEnoughDiskSpace());

    expect(alerts).toEqual([{ freeGiB: 19, minGiB: 20 }, { freeGiB: 18.5, minGiB: 20 }]);
  });

  it('allows a call between the threshold and the rearm level', async () => {
    const { guard, state } = guardWithFreeGiB({ initialFreeGiB: 19 });
    await refusalOf(() => guard.assertEnoughDiskSpace());

    state.freeGiB = 22;

    await expect(guard.assertEnoughDiskSpace()).resolves.toBeUndefined();
  });
});
