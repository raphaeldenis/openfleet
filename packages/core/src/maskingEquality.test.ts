// The masking outputs of the frozen rules, held two ways: against the frozen copy on a large corpus, and as recorded digests that outlive the copy.
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { cutHeadsOf, exhaustivePlacements, loggedFields, longTexts, maskingCorpus } from './__fixtures__/maskingCorpus.js';
import * as frozen from './__fixtures__/redactOnMain.js';
import { log, recentLogLines } from './logger.js';
import { maskedCommandSecrets } from './policy/commandSecrets.js';
import { maskedSecrets, maskingCutCredential } from './redact.js';

const largeCorpus = () => [...maskingCorpus({ count: 20_000 }), ...exhaustivePlacements(), ...longTexts()];
const recordedCorpus = () => [...maskingCorpus({ count: 800, seed: 4242 }), ...exhaustivePlacements(), ...longTexts()];

const digestOf = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16);
const digestsOf = (texts: readonly string[], mask: (text: string) => string): string => texts.map((text) => digestOf(mask(text))).join('\n');

const lastLoggedRecordWithoutItsTime = (): string => {
  const { ts: _time, ...record } = JSON.parse(recentLogLines().at(-1)!) as Record<string, unknown>;
  return JSON.stringify(record);
};
const loggedLineOf = (fields: unknown): string => {
  log('info', 'masking', fields);
  return lastLoggedRecordWithoutItsTime();
};

beforeAll(() => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterAll(() => {
  vi.restoreAllMocks();
});

describe('masking: same output as the frozen rules', () => {
  it('masks every text of a large corpus as the frozen rules do', () => {
    const different = largeCorpus().filter((text) => maskedSecrets(text) !== frozen.maskedSecrets(text));

    expect(different.slice(0, 3)).toEqual([]);
  });

  it('masks every cut head of the corpus as the frozen rules do', () => {
    const different = cutHeadsOf(largeCorpus()).filter((head) => maskingCutCredential(head) !== frozen.maskingCutCredential(head));

    expect(different.slice(0, 3)).toEqual([]);
  });
});

describe('masking: recorded outputs', () => {
  it('keeps the recorded outputs of maskedSecrets', async () => {
    await expect(digestsOf(recordedCorpus(), maskedSecrets)).toMatchFileSnapshot('__fixtures__/maskingVectors/maskedSecrets.txt');
  });

  it('keeps the recorded outputs of maskingCutCredential', async () => {
    await expect(digestsOf(cutHeadsOf(recordedCorpus()), maskingCutCredential)).toMatchFileSnapshot('__fixtures__/maskingVectors/maskingCutCredential.txt');
  });

  it('keeps the recorded outputs of maskedCommandSecrets', async () => {
    await expect(digestsOf(recordedCorpus(), maskedCommandSecrets)).toMatchFileSnapshot('__fixtures__/maskingVectors/maskedCommandSecrets.txt');
  });

  it('keeps the recorded log lines of fields whose keys and values span lines', async () => {
    const lines = loggedFields({ count: 500 }).map(loggedLineOf);

    await expect(lines.map(digestOf).join('\n')).toMatchFileSnapshot('__fixtures__/maskingVectors/loggedLines.txt');
  });

  it('keeps the log line of a scheme split from a key over two lines', () => {
    expect(loggedLineOf({ 'Bearer\ntok\u200Ben': 'quenthira9' })).toMatchInlineSnapshot(`"{"level":"info","msg":"masking","detail":{"Bearertoken":"***"}}"`);
    expect(loggedLineOf({ 'Bearer\nsec\tret': 'quenthira9' })).toMatchInlineSnapshot(`"{"level":"info","msg":"masking","detail":{"Bearersecret":"***"}}"`);
  });

  it('keeps the log line of a scheme cut from a secret-named key', () => {
    expect(loggedLineOf({ 'Bearer\npassword: word': 'quenthira9' })).toMatchInlineSnapshot(`"{"level":"info","msg":"masking","detail":{"Bearerpassword: ***":"***"}}"`);
  });

  it('keeps the log line of a value holding a tilde after a cut scheme', () => {
    expect(loggedLineOf({ 'Bearer\npassword: pass~word': 'quenthira9' })).toMatchInlineSnapshot(`"{"level":"info","msg":"masking","detail":{"Bearerpassword: ***":"***"}}"`);
  });
});
