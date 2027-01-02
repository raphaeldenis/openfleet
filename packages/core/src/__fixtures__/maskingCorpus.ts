// A seeded corpus of texts around the masking rules. Every token is built at run time and every value is invented.
import type { Cleaning } from '@openfleet/shared';
import { syntheticBody, syntheticJwt, syntheticToken } from '../syntheticTokens.js';

const joined = (...fragments: string[]): string => fragments.join('');
const bodyOf = (length: number, seed: number): string => syntheticBody({ length, seed });

export const knownFormatTokens = (): string[] => [
  syntheticToken({ shape: 'openai', bodyLength: 32 }),
  syntheticToken({ shape: 'anthropic', bodyLength: 40, seed: 2 }),
  syntheticToken({ shape: 'github', bodyLength: 36, seed: 3 }),
  syntheticToken({ shape: 'githubFineGrained', bodyLength: 60, seed: 4 }),
  syntheticToken({ shape: 'aws', bodyLength: 16, seed: 5 }),
  syntheticToken({ shape: 'awsSession', bodyLength: 16, seed: 6 }),
  syntheticToken({ shape: 'slackBot', bodyLength: 20, seed: 7 }),
  syntheticToken({ shape: 'slackUser', bodyLength: 20, seed: 8 }),
  syntheticToken({ shape: 'slackRefresh', bodyLength: 20, seed: 9 }),
  syntheticToken({ shape: 'gitlab', bodyLength: 24, seed: 10 }),
  syntheticJwt({ segmentBodyLength: 20, seed: 11 }),
  joined('xa', 'pp-', bodyOf(20, 12)),
  joined('AI', 'za', bodyOf(35, 13)),
  joined('np', 'm_', bodyOf(36, 14)),
  joined('s', 'k_live_', bodyOf(24, 15)),
  joined('wh', 'sec_', bodyOf(24, 16)),
  joined('h', 'f_', bodyOf(32, 17)),
  joined('hooks.sla', 'ck.com/services/T0/B0/', bodyOf(20, 18)),
  joined('disc', 'ord.com/api/webhooks/', '1'.repeat(18), '/', bodyOf(32, 19)),
  joined('S', 'G.', bodyOf(22, 20), '.', bodyOf(43, 21)),
  joined('-----BEGIN PRIVATE', ' KEY-----\n', bodyOf(40, 22), '\n-----END PRIVATE', ' KEY-----'),
];

// Invented values holding the characters that read as syntax: space, `*`, `~`, `$`.
const PLAIN_SECRETS = ['wordpass99', 'pass~word', 'pa$$word1', 'star*star*', 'two words here', 'quenthira9', 'Zm9vOmJhcg==', 'abc', '123456789', 'null'];
const PASSPHRASE = 'amber falcon river';

const SCHEMES = ['Bearer', 'bearer', 'BEARER', 'Basic', 'Token', 'Digest'];
const SEPARATORS = [' ', '  ', '\n', '\r\n', '\r\n ', '\t', ':', '=', '%20', '\u0085', '\u2028', '\u200B', '\u0001', ''];
const KEYS = ['token', 'password', 'api_key', 'x-api-key', 'accessToken', 'tokens', 'secrets', 'client_secret', 'Authorization', 'Proxy-Authorization', 'Cookie', 'Set-Cookie', 'ticket', 'maxTokens', 'tokenizer'];

const LEGITIMATE = [
  'the build passed', 'token count: 450000', 'see https://example.test/a?page=2', 'family 👨‍👩‍👧', 'heart ❤️', 'می‌روم', 'क्‍ष', '葛\u{E0100}', '﻿start', 'line one\r\nline two', 'é日', 'the token: is expired', '/hooks/:token', 'Basic setup steps',
];

const NOISE = ['\u0000', '\u0007', '\u001b[31m', '\u001b[0m', '\u009b1m', '\u001b]0;title\u0007', '\u001b(B', '\u0085', '\u009f', '\u00ad', '\u200b', '\u200d', '\ufeff', '\u{E0041}', '\u2028', '\u2800', '\ufe0f'];

const SYNTAX = ['?', '#', '@', '://', '=', '&', ';', ':', '%', '%3F', '%23', '%40', '%2F', '%3D', '***', '[secret:NAME]', '[truncated]', ' ', '\n', '"', "'", '`', '\\"', '\\', '{', '}', '[', ']', ',', '/hooks/', '.eyJ'];

type Random = <Item>(items: readonly Item[]) => Item;
const randomPickerFrom = (initialSeed: number): { pick: Random; below: (bound: number) => number } => {
  let seed = initialSeed;
  const below = (bound: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 8) % bound;
  };
  return { below, pick: (items) => items[below(items.length)]! };
};

/** One secret written in each place a rule looks: colon value, cookie, query, header, command, serialized JSON, URL, hook. */
const placedSecrets = (secret: string, { pick }: { pick: Random }): string[] => {
  const key = pick(KEYS);
  const scheme = pick(SCHEMES);
  const separator = pick(SEPARATORS);
  return [
    `${key}: ${secret}`,
    `${key}:${separator}${secret}`,
    `${key}: "${secret}"`,
    `${key}: ['${secret}', 2]`,
    `"${key}":{"value":"${secret}"}`,
    `Cookie: a=${secret}; b="${secret}"`,
    `Set-Cookie: session=${secret}; Path=/; HttpOnly`,
    `https://example.test/p?${key}=${secret}&page=2`,
    `https://example.test/p?next=${encodeURIComponent(`/x?${key}=${secret}`)}`,
    `?a=1?b=2?${key}=${secret}`,
    `https://user:${secret}@example.test/repo`,
    `/hooks/${secret} then %2Fhooks%2F${secret}`,
    `Authorization: ${scheme}${separator}${secret}`,
    `${scheme}${separator}${secret}`,
    `${scheme}${separator}${scheme} ${secret}`,
    `${scheme}${separator}${key}: ${secret}`,
    `Authorization: Digest username="u", response="${secret}"`,
    `curl -H 'Authorization: ${scheme} ${secret}' -u user:${secret} --password ${secret}`,
    JSON.stringify({ [key]: secret, note: `${scheme} ${secret}` }),
    JSON.stringify(JSON.stringify({ [key]: secret })),
    `%42earer%20${secret}`,
    `echo ${scheme}\n${key}: ${secret}`,
  ];
};

const passphraseTexts = (): string[] => [
  `password: "${PASSPHRASE}" and the ${PASSPHRASE} elsewhere`,
  `the river of amber; Cookie: id=falcon; token: ${PASSPHRASE}`,
  `Bearer\npassword: ${PASSPHRASE}\n${PASSPHRASE}`,
];

const withNoiseInside = (text: string, { pick, below }: { pick: Random; below: (bound: number) => number }): string => {
  let noisy = text;
  const insertions = 1 + below(3);
  for (let insertion = 0; insertion < insertions; insertion += 1) {
    const at = below(noisy.length + 1);
    noisy = noisy.slice(0, at) + pick(NOISE) + noisy.slice(at);
  }
  return noisy;
};

/** Returns `count` texts made of placed secrets, legitimate text and syntax, half of them with unrendered characters. */
export const maskingCorpus = ({ count, seed = 139 }: { count: number; seed?: number }): string[] => {
  const random = randomPickerFrom(seed);
  const secrets = [...knownFormatTokens(), ...PLAIN_SECRETS, PASSPHRASE];
  const pieces = [...SYNTAX, ...SCHEMES, ...KEYS, ...LEGITIMATE];
  const onePiece = (): string => {
    const isPlacedSecret = random.below(3) === 0;
    if (!isPlacedSecret) return random.pick(pieces);
    return random.pick(placedSecrets(random.pick(secrets), random));
  };
  const generated = Array.from({ length: count }, () => {
    const text = Array.from({ length: 1 + random.below(8) }, onePiece).join(random.pick(['', ' ', '\n', ', ']));
    return random.below(2) === 0 ? text : withNoiseInside(text, random);
  });
  return [...passphraseTexts(), ...generated];
};

/** Every known format and every plain value in every place, so that no rule depends on the draw. */
export const exhaustivePlacements = (): string[] => {
  const random = randomPickerFrom(7);
  return [...knownFormatTokens(), ...PLAIN_SECRETS].flatMap((secret) => placedSecrets(secret, random));
};

const BEYOND_THE_VALUE_LIMIT = 17 * 1024;

export const longTexts = (): string[] => [
  `password: "${'a1 '.repeat(BEYOND_THE_VALUE_LIMIT / 3)}" after`,
  `Cookie: id="${'b'.repeat(BEYOND_THE_VALUE_LIMIT)}" after`,
  `tokens: ["${'c'.repeat(BEYOND_THE_VALUE_LIMIT)}", "tail"]`,
  `Authorization: Digest response="${'d'.repeat(BEYOND_THE_VALUE_LIMIT)}", nonce="x"`,
  `${'?q='.repeat(3000)}token=${'e'.repeat(64)}`,
];

/** Heads of a longer text: each text cut at several places. */
export const cutHeadsOf = (texts: readonly string[]): string[] => texts.flatMap((text) => [0.25, 0.5, 0.75, 0.9].map((part) => text.slice(0, Math.floor(text.length * part))));

/** A cleaning as a path composes it: line breaks made one, controls and formats removed, the remaining breaks turned into spaces. */
export const historicalCleaning: Cleaning = [[/\r\n?/g, '\n'], [/[\p{Cc}\p{Cf}]/gu, ''], [/[\n\t]+/g, () => ' ']];

/** Object keys and values carrying line breaks and tabs, as a logger receives them. */
export const loggedFields = ({ count, seed = 11 }: { count: number; seed?: number }): Record<string, string>[] => {
  const random = randomPickerFrom(seed);
  const secrets = [...PLAIN_SECRETS, PASSPHRASE, ...knownFormatTokens().slice(0, 4)];
  const keyOf = (): string => `${random.pick(SCHEMES)}${random.pick(['\n', '\r', '\t', '\r\n', ' ', '\u200b'])}${random.pick(['', `${random.pick(KEYS)}: `])}${random.pick(secrets)}`;
  return Array.from({ length: count }, () => ({ [keyOf()]: random.pick(secrets), [random.pick(KEYS)]: keyOf(), note: maskingCorpus({ count: 1, seed: seed + 1 + random.below(1000) }).at(-1)! }));
};
