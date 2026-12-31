import { applyRanges } from '@openfleet/shared';
import { describe, expect, it } from 'vitest';
import { cutHeadsOf, exhaustivePlacements, longTexts, maskingCorpus } from './__fixtures__/maskingCorpus.js';
import * as frozen from './__fixtures__/redactOnMain.js';
import { cutCredentialRanges, secretRanges } from './redact.js';
import { syntheticToken } from './syntheticTokens.js';

const corpus = () => [...maskingCorpus({ count: 20_000 }), ...exhaustivePlacements(), ...longTexts()];

const range = (start: number, end: number, mask = '***') => ({ start, end, mask });

const providerKey = syntheticToken({ shape: 'openai', bodyLength: 32 });
const unfinishedJwt = `${syntheticToken({ shape: 'jwt', bodyLength: 8 })}.${syntheticToken({ shape: 'jwt', bodyLength: 2 })}`;
const cutToken = syntheticToken({ shape: 'github', bodyLength: 5 });

describe('secretRanges', () => {
  it('rewrites every text of the corpus as the frozen rules do', () => {
    const different = corpus().filter((text) => applyRanges(text, secretRanges(text)) !== frozen.maskedSecrets(text));

    expect(different.slice(0, 3)).toEqual([]);
  });

  it.each([
    ['a known format', `key ${providerKey}`, range(4, 4 + providerKey.length)],
    ['a bearer token', 'Bearer abcdefgh', range(7, 15)],
    ['a prefix the rule rewrites', 'bearer abcdefgh', range(0, 15, 'Bearer ***')],
    ['a basic credential behind an authorization header', 'Authorization: Basic abcdefgh', range(21, 29)],
    ['a basic credential', 'Basic Zm9vOmJhcg==', range(6, 18)],
    ['the credentials of a URL', 'https://user:pass@example.test', range(8, 17)],
    ['a value after a colon', 'password: hunter22', range(10, 18)],
    ['a cookie value', 'Cookie: a=hunter22', range(10, 18)],
    ['a query parameter value', '?token=abc', range(7, 10)],
    ['a hook segment', '/hooks/abcdef', range(7, 13)],
  ])('reports the exact range of %s', (_rule, text, expected) => {
    expect(secretRanges(text)).toEqual([expected]);
  });
});

describe('cutCredentialRanges', () => {
  it('rewrites every cut head of the corpus as the frozen rules do', () => {
    const heads = cutHeadsOf(corpus());

    const different = heads.filter((head) => applyRanges(head, cutCredentialRanges(head)) !== frozen.maskingCutCredential(head));

    expect(different.slice(0, 3)).toEqual([]);
  });

  it.each([
    ['a basic credential', 'Basic abc', range(6, 9)],
    ['the credentials of a URL', 'https://user:pa', range(8, 15)],
    ['an unfinished token of three segments', `x ${unfinishedJwt}`, range(2, 2 + unfinishedJwt.length)],
    ['a token left under its minimum length', `key ${cutToken}`, range(4, 4 + cutToken.length)],
  ])('reports the exact range of %s', (_rule, head, expected) => {
    expect(cutCredentialRanges(head)).toEqual([expected]);
  });
});
