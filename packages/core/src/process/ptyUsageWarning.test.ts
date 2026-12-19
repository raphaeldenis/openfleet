import { describe, expect, it } from 'vitest';
import type { PtyUsage } from './ptyUsage.js';
import { createPtyUsageWarning } from './ptyUsageWarning.js';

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
});
