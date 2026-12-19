import { describe, expect, it, vi } from 'vitest';
import type { PtyUsage } from './ptyUsage.js';
import { createPtyUsageWarning, probePtyUsageReadingLimitOnce } from './ptyUsageWarning.js';

function warningOverUsages(usages: Array<PtyUsage | undefined>) {
  const warnings: string[] = [];
  const remainingUsages = [...usages];
  const warning = createPtyUsageWarning({ probe: () => remainingUsages.shift(), warn: (line) => warnings.push(line) });
  return { warning, warnings };
}

describe('warning before the machine runs out of ptys', () => {
  it('stays silent while usage is under 80 % of the limit', () => {
    const { warning, warnings } = warningOverUsages([{ inUse: 408, limit: 511 }]);

    warning.checkBeforeSpawn();

    expect(warnings).toEqual([]);
  });

  it('names the usage and the limit once usage reaches 80 % of the limit', () => {
    const { warning, warnings } = warningOverUsages([{ inUse: 409, limit: 511 }]);

    warning.checkBeforeSpawn();

    expect(warnings).toEqual(['pty usage is high: 409 of 511 in use (80 % warning threshold)']);
  });

  it('warns once per crossing, not once per creation', () => {
    const { warning, warnings } = warningOverUsages([{ inUse: 420, limit: 511 }, { inUse: 450, limit: 511 }, { inUse: 500, limit: 511 }]);

    warning.checkBeforeSpawn();
    warning.checkBeforeSpawn();
    warning.checkBeforeSpawn();

    expect(warnings).toHaveLength(1);
  });

  it('warns again when usage falls under the threshold and crosses it anew', () => {
    const { warning, warnings } = warningOverUsages([{ inUse: 420, limit: 511 }, { inUse: 100, limit: 511 }, { inUse: 430, limit: 511 }]);

    warning.checkBeforeSpawn();
    warning.checkBeforeSpawn();
    warning.checkBeforeSpawn();

    expect(warnings).toEqual(['pty usage is high: 420 of 511 in use (80 % warning threshold)', 'pty usage is high: 430 of 511 in use (80 % warning threshold)']);
  });

  it('stays silent when the usage cannot be known', () => {
    const { warning, warnings } = warningOverUsages([undefined]);

    warning.checkBeforeSpawn();

    expect(warnings).toEqual([]);
  });

  it('warns when usage sits exactly on 80 % of the limit', () => {
    const { warning, warnings } = warningOverUsages([{ inUse: 400, limit: 500 }]);

    warning.checkBeforeSpawn();

    expect(warnings).toEqual(['pty usage is high: 400 of 500 in use (80 % warning threshold)']);
  });

  it('does not warn again when a failed read comes between two high readings', () => {
    const high = { inUse: 450, limit: 511 };
    const { warning, warnings } = warningOverUsages([high, undefined, high]);

    warning.checkBeforeSpawn();
    warning.checkBeforeSpawn();
    warning.checkBeforeSpawn();

    expect(warnings).toHaveLength(1);
  });
});

describe('probing the pty usage of the machine for each creation', () => {
  it('reads the pty limit once and lists the devices every time', () => {
    const readLimit = vi.fn(() => '511\n');
    const listDevices = vi.fn(() => ['ttys000', 'ttys001', 'null']);
    const probe = probePtyUsageReadingLimitOnce({ platform: 'darwin', readLimit, listDevices });

    const firstUsage = probe();
    const secondUsage = probe();

    expect(firstUsage).toEqual({ inUse: 2, limit: 511 });
    expect(secondUsage).toEqual({ inUse: 2, limit: 511 });
    expect(readLimit).toHaveBeenCalledTimes(1);
    expect(listDevices).toHaveBeenCalledTimes(2);
  });

  it('reads the limit again after a failed read', () => {
    const readLimit = vi.fn().mockImplementationOnce(() => { throw new Error('sysctl timed out'); }).mockImplementation(() => '511');
    const probe = probePtyUsageReadingLimitOnce({ platform: 'darwin', readLimit, listDevices: () => ['ttys000'] });

    const failedUsage = probe();
    const recoveredUsage = probe();

    expect(failedUsage).toBeUndefined();
    expect(recoveredUsage).toEqual({ inUse: 1, limit: 511 });
  });
});
