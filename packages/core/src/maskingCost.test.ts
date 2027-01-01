import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { cleaningRules } from '@openfleet/shared';
import { describe, expect, it } from 'vitest';
import { historicalCleaning } from './__fixtures__/maskingCorpus.js';
import * as frozen from './__fixtures__/redactOnMain.js';
import { cpuMillisecondsToRun, expectLinearGrowth } from './__testing__/linearGrowth.js';
import { createSecretMasker } from './playbooks/kernel/secretMasker.js';
import { maskedCommandSecrets } from './policy/commandSecrets.js';
import { cutCredentialRanges, historicalReadingOf, maskedSecrets, maskingCutCredential, secretRanges } from './redact.js';
import { syntheticBody, tokenPrefixOf } from './syntheticTokens.js';

const KIB = 1024;
const MIB = 1024 * KIB;
const BUDGET = { smallSize: 256 * KIB, largeSize: MIB, rounds: 3, ceilingMilliseconds: 10_000 };
const TIMEOUT_MILLISECONDS = 300_000;
// Below 1 MiB some readings take a few milliseconds, near the noise floor: they are measured on larger texts, same factor and same bound, and a ratio that goes unjudged fails.
const COMMAND_BUDGET = { ...BUDGET, smallSize: MIB, largeSize: 4 * MIB, requiresMeasuredRatio: true };
// The reading with a cleaning allocates enough for one collection to weigh on a pass: it keeps the best of more passes,
// and its bound is 10x, between the 4x of a linear cost and the 16x of a quadratic one.
const CLEANED_READING_BUDGET = { ...COMMAND_BUDGET, rounds: 15, maxGrowthRatio: 10 };
const BUDGETS_BY_RUN: Partial<Record<string, typeof BUDGET>> = { maskedCommandSecrets: COMMAND_BUDGET, 'a historical reading with a cleaning': CLEANED_READING_BUDGET };
const budgetOf = (runName: string) => BUDGETS_BY_RUN[runName] ?? BUDGET;

const ZERO_WIDTH_SPACE = '\u200b';
const PREFIX = tokenPrefixOf('openai');

const HOSTILE_UNITS: Record<string, string> = {
  'unrendered characters alone': ZERO_WIDTH_SPACE,
  'a spread-out prefix': `s${ZERO_WIDTH_SPACE}k${ZERO_WIDTH_SPACE}-`,
  'repeated prefixes': `x${ZERO_WIDTH_SPACE}${PREFIX}`,
  'repeated secret keys': `token:${ZERO_WIDTH_SPACE} `,
  'unfinished colour sequences': '\u001b[',
  'unfinished title sequences': '\u001b]0;',
  'string introducers': '\u009d',
  'tag characters': '\u{E0041}',
  'repeated token headers': `${tokenPrefixOf('jwt')}${ZERO_WIDTH_SPACE}`,
  'many ranges': 'token=abcd1234&',
  'many cut tails': `${PREFIX}ab `,
};

const exactMasker = createSecretMasker([{ name: 'KEY', value: syntheticBody({ length: 32 }) }], { maxInputChars: 2 * MIB });

const RUNS: Record<string, (text: string) => unknown> = {
  maskedSecrets,
  maskingCutCredential,
  maskedCommandSecrets,
  'the exact value masker': (text) => exactMasker.mask(text),
  secretRanges,
  cutCredentialRanges,
  'a historical reading with a cleaning': (text) => historicalReadingOf(text, [...cleaningRules(historicalCleaning), secretRanges]),
};

const repeatedTo = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);

describe('masking: time grows linearly when the text grows fourfold', () => {
  it.each(Object.keys(HOSTILE_UNITS))('on %s', (unitName) => {
    const unit = HOSTILE_UNITS[unitName]!;

    for (const [runName, run] of Object.entries(RUNS)) {
      expect(() => expectLinearGrowth(cpuMillisecondsToRun((size) => repeatedTo(unit, size), run), budgetOf(runName)), runName).not.toThrow();
    }
  }, TIMEOUT_MILLISECONDS);
});

setFlagsFromString('--expose-gc');
const collectGarbage = runInNewContext('gc') as () => void;

/** What the heap gains from a collected start until the result is returned, garbage not yet collected included; a collection during the work lowers it. */
const heapMibGainedBy = (work: () => unknown): number => {
  collectGarbage();
  const before = process.memoryUsage().heapUsed;
  const result = work();
  const gained = (process.memoryUsage().heapUsed - before) / MIB;
  expect(result).toBeDefined();
  return Math.round(gained);
};

const MEMORY_CEILING_MIB = 256;

describe('masking: memory on 1 MiB', () => {
  it.each(['many ranges', 'repeated secret keys', 'unrendered characters alone'])('on %s', (unitName) => {
    const text = repeatedTo(HOSTILE_UNITS[unitName]!, MIB);
    const gained = {
      onMain: heapMibGainedBy(() => frozen.maskedSecrets(text)),
      maskedSecrets: heapMibGainedBy(() => maskedSecrets(text)),
      reading: heapMibGainedBy(() => historicalReadingOf(text, [secretRanges])),
      readingWithCleaning: heapMibGainedBy(() => historicalReadingOf(text, [...cleaningRules(historicalCleaning), secretRanges])),
    };

    process.stdout.write(`memory MiB on ${unitName}: ${JSON.stringify(gained)}\n`);

    expect(Math.max(...Object.values(gained))).toBeLessThan(MEMORY_CEILING_MIB);
  });
});
