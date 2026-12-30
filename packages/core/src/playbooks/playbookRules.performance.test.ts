import { describe, it } from 'vitest';
import { cpuMillisecondsToRun, expectLinearGrowth } from '../__testing__/linearGrowth.js';
import { assertPlaybookIsSound } from './playbookRules.js';

const playbookWithInputTokens = (tokenCount: number) => {
  const body = '{{inputs.x}}\n'.repeat(tokenCount);
  const cell = { id: 'c1', kind: 'http' as const, method: 'POST' as const, url: 'https://example.com', headers: {}, body };
  return { inputs: [{ name: 'x', type: 'string' as const, required: false }], flow: { cells: [cell] } };
};

// One check of the small cell can run under the noise floor, where the growth ratio is skipped.
const CHECKS_PER_MEASUREMENT = 10;

const CEILING_MILLISECONDS_PER_CHECK = 2000;

const checkRepeatedly = (playbook: ReturnType<typeof playbookWithInputTokens>) => {
  for (let check = 0; check < CHECKS_PER_MEASUREMENT; check++) assertPlaybookIsSound(playbook);
};

describe('checking a cell with thousands of input tokens', () => {
  it('takes time in proportion to its length', () => {
    const measure = cpuMillisecondsToRun(playbookWithInputTokens, checkRepeatedly);

    const ceilingMilliseconds = CEILING_MILLISECONDS_PER_CHECK * CHECKS_PER_MEASUREMENT;
    expectLinearGrowth(measure, { smallSize: 17_500, largeSize: 70_000, ceilingMilliseconds });
  }, 900_000);
});
