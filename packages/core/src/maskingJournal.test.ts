import { applyRanges, cleaningRules } from '@openfleet/shared';
import { describe, expect, it } from 'vitest';
import { cutHeadsOf, exhaustivePlacements, historicalCleaning, longTexts, maskingCorpus } from './__fixtures__/maskingCorpus.js';
import * as frozen from './__fixtures__/redactOnMain.js';
import { cutCredentialRanges, historicalReadingOf, secretRanges } from './redact.js';
import { syntheticToken } from './syntheticTokens.js';

const corpus = () => [...maskingCorpus({ count: 20_000 }), ...exhaustivePlacements(), ...longTexts()];

const cleaning = historicalCleaning;
const cleaned = (text: string) => text.replace(/\r\n?/g, '\n').replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/[\n\t]+/g, ' ');

describe('secretRanges', () => {
  it('rewrites every text of the corpus as the frozen rules do', () => {
    const different = corpus().filter((text) => applyRanges(text, secretRanges(text)) !== frozen.maskedSecrets(text));

    expect(different.slice(0, 3)).toEqual([]);
  });

  it('covers the token alone when the words before it stay as written', () => {
    expect(secretRanges('Bearer abcdefgh')).toEqual([{ start: 7, end: 15, mask: '***' }]);
  });

  it('covers a prefix that the rules rewrite', () => {
    expect(secretRanges('bearer abcdefgh')).toEqual([{ start: 0, end: 15, mask: 'Bearer ***' }]);
  });
});

describe('cutCredentialRanges', () => {
  it('rewrites every cut head of the corpus as the frozen rules do', () => {
    const heads = cutHeadsOf(corpus());

    const different = heads.filter((head) => applyRanges(head, cutCredentialRanges(head)) !== frozen.maskingCutCredential(head));

    expect(different.slice(0, 3)).toEqual([]);
  });

  it('covers the remains of a token the cut left short', () => {
    const remains = syntheticToken({ shape: 'github', bodyLength: 5 });

    expect(cutCredentialRanges(`key ${remains}`)).toEqual([{ start: 4, end: 4 + remains.length, mask: '***' }]);
  });
});

describe('historicalReadingOf', () => {
  const readingEqualsTheChain = (composition: Parameters<typeof historicalReadingOf>[1], chain: (text: string) => string) =>
    [...corpus(), ...cutHeadsOf(maskingCorpus({ count: 500, seed: 5 }))].filter((text) => applyRanges(text, historicalReadingOf(text, composition).ranges) !== chain(text)).slice(0, 3);

  it('replays a path that cleans before it masks', () => {
    expect(readingEqualsTheChain([...cleaningRules(cleaning), secretRanges], (text) => frozen.maskedSecrets(cleaned(text)))).toEqual([]);
  });

  it('replays a path that masks before it cleans', () => {
    expect(readingEqualsTheChain([secretRanges, ...cleaningRules(cleaning)], (text) => cleaned(frozen.maskedSecrets(text)))).toEqual([]);
  });

  it('replays a path that masks a cut head, cleans it, then masks', () => {
    const chain = (text: string) => frozen.maskedSecrets(cleaned(frozen.maskingCutCredential(text)));

    expect(readingEqualsTheChain([cutCredentialRanges, ...cleaningRules(cleaning), secretRanges], chain)).toEqual([]);
  });
});
