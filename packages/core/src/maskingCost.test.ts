import { loadavg } from 'node:os';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { cleaningRules } from '@openfleet/shared';
import { describe, expect, it, vi } from 'vitest';
import { historicalCleaning } from './__fixtures__/maskingCorpus.js';
import * as frozen from './__fixtures__/redactOnMain.js';
import { bestCpuMillisecondsOf, cpuMillisecondsToRun, expectLinearGrowth } from './__testing__/linearGrowth.js';
import { createSecretMasker } from './playbooks/kernel/secretMasker.js';
import { maskedCommandSecrets } from './policy/commandSecrets.js';
import { cutCredentialRanges, historicalReadingOf, maskedSecrets, maskingCutCredential, secretRanges } from './redact.js';
import { syntheticBody, tokenPrefixOf } from './syntheticTokens.js';

const KIB = 1024;
const MIB = 1024 * KIB;
const BUDGET = { smallSize: 256 * KIB, largeSize: MIB, rounds: 3, ceilingMilliseconds: 10_000 };
const TIMEOUT_MILLISECONDS = 300_000;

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

describe('masking: time grows linearly from 256 KiB to 1 MiB', () => {
  it.each(Object.keys(HOSTILE_UNITS))('on %s', (unitName) => {
    const unit = HOSTILE_UNITS[unitName]!;

    for (const [runName, run] of Object.entries(RUNS)) {
      expect(() => expectLinearGrowth(cpuMillisecondsToRun((size) => repeatedTo(unit, size), run), BUDGET), runName).not.toThrow();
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

/** `maskedCommandSecrets` as main runs it: the same command reading over the frozen rules. */
const frozenCommandMasking = async (): Promise<(text: string) => string> => {
  vi.resetModules();
  vi.doMock('./redact.js', () => import('./__fixtures__/redactOnMain.js'));
  const commandSecretsOnMain = await import('./policy/commandSecrets.js');
  vi.doUnmock('./redact.js');
  return commandSecretsOnMain.maskedCommandSecrets;
};

const millisecondsOn = (text: string, run: (text: string) => unknown): number => Math.round(bestCpuMillisecondsOf(() => run(text), 3));

describe('masking: CPU time beside the frozen rules, in one process', () => {
  it.each(['many ranges', 'repeated secret keys', 'unrendered characters alone', 'many cut tails', 'tag characters'])('on %s', async (unitName) => {
    const commandOnMain = await frozenCommandMasking();
    const pairs: Record<string, [onMain: (text: string) => unknown, now: (text: string) => unknown]> = {
      maskedSecrets: [frozen.maskedSecrets, maskedSecrets],
      maskingCutCredential: [frozen.maskingCutCredential, maskingCutCredential],
      maskedCommandSecrets: [commandOnMain, maskedCommandSecrets],
    };

    for (const size of [256 * KIB, MIB]) {
      const text = repeatedTo(HOSTILE_UNITS[unitName]!, size);
      for (const [name, [onMain, now]] of Object.entries(pairs)) {
        const spent = { onMain: millisecondsOn(text, onMain), now: millisecondsOn(text, now) };
        const ratio = (spent.now / Math.max(spent.onMain, 1)).toFixed(2);
        process.stdout.write(`CPU ms ${name} on ${unitName}, ${size / KIB} KiB: main ${spent.onMain}, now ${spent.now}, ratio ${ratio}, load ${loadavg()[0]!.toFixed(1)}\n`);

        expect(spent.now).toBeLessThan(BUDGET.ceilingMilliseconds);
      }
    }
  }, TIMEOUT_MILLISECONDS);
});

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
