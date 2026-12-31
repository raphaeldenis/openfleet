import { describe, expect, it } from 'vitest';
import { expectBestCpuUnder, expectLinearGrowth, cpuMillisecondsToRun } from './__testing__/linearGrowth.js';
import { MASK, maskedSecrets, maskingCutCredential } from './redact.js';
import { syntheticBody, syntheticJwtParts, syntheticToken, tokenPrefixOf } from './syntheticTokens.js';

const awsKeyId = () => syntheticToken({ shape: 'aws', bodyLength: 16 });
const awsSessionKeyIdFrom = (bodyLength: number) => syntheticToken({ shape: 'awsSession', bodyLength });
const jwtSegment = ({ bodyLength, seed }: { bodyLength: number; seed: number }) => syntheticToken({ shape: 'jwt', bodyLength, seed });
const JWT_HEADER_BODY_LENGTH = 17;
const JWT_PAYLOAD_BODY_LENGTH = 21;
const RS256_HEADER_BODY_LENGTH = 33;
const jwtHeader = () => jwtSegment({ bodyLength: JWT_HEADER_BODY_LENGTH, seed: 1 });
const jwtPayload = () => jwtSegment({ bodyLength: JWT_PAYLOAD_BODY_LENGTH, seed: 2 });

const repeatedTo = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length));

const expectLinearGrowthOn = (
  textOfSize: (size: number) => string,
  run: (text: string) => unknown,
  budget: { smallSize: number; largeSize: number; ceilingMilliseconds?: number } = { smallSize: 64 * 1024, largeSize: 256 * 1024 },
) => expectLinearGrowth(cpuMillisecondsToRun(textOfSize, run), budget);

/** Times `run` on a hostile text of 64 KiB and 256 KiB: 4x the input must stay under the growth bound, whatever the machine's load. */
const expectUnitGrowsLinearly = (unit: string, run: (text: string) => unknown) => expectLinearGrowthOn((size) => repeatedTo(unit, size), run);

/** CPU time, fastest of five runs: the slices other processes take do not count, and one contended run does not decide. */
const HOSTILE_INPUT_CEILING_MILLISECONDS = 250;
const HOSTILE_INPUT_ROUNDS = 5;

describe('maskedSecrets: ReDoS guard on the well-known formats', () => {
  const hostileInputs = [
    ['a run of JWT starts', '-eyJ'],
    ['a run of sk- starts', '-sk-'],
    ['a run of PEM headers', '-----BEGIN PRIVATE KEY-----'],
    ['a run of key-block words', '-----BEGIN A A A A '],
    ['a run of Slack starts', '-xoxb-'],
    ['a run of npm starts', '-npm_'],
    ['a run of glpat starts', '-glpat-'],
    ['a run of AIza starts', '-AIza'],
    ['a run of live-key starts', '-sk_live_'],
  ] as const;

  it.each(hostileInputs)('masks %s at 256 KiB in well under a second', (_name, unit) => {
    const hostile = unit.repeat(Math.ceil((256 * 1024) / unit.length));

    // A distinct text per round: a result remembered by value cannot answer the later rounds for free.
    const textsByRound = Array.from({ length: HOSTILE_INPUT_ROUNDS }, (_round, round) => `${round} ${hostile}`);
    let round = 0;

    expectBestCpuUnder(() => maskedSecrets(textsByRound[round++]!), HOSTILE_INPUT_CEILING_MILLISECONDS, HOSTILE_INPUT_ROUNDS);
  });

  it('scales linearly: a 4x longer run of JWT starts costs less than 8x', () => {
    expectLinearGrowthOn((repeats) => '-eyJ'.repeat(repeats), maskedSecrets, { smallSize: 16_384, largeSize: 65_536 });
  });
});

describe('maskedSecrets: well-known key formats', () => {
  it('masks an Anthropic or OpenAI style sk- key written in prose', () => {
    const masked = maskedSecrets(`use ${syntheticToken({ shape: 'anthropic', bodyLength: 36 })} for the call`);
    expect(masked).toBe(`use ${MASK} for the call`);
  });

  it('masks a GitHub personal access token and a fine-grained one', () => {
    const classic = `ghp_${'a1B2c3D4e5'.repeat(3)}abcdef`;
    const fineGrained = `github_pat_${'A1b2C3d4E5'.repeat(6)}`;
    expect(maskedSecrets(`token ${classic} and ${fineGrained}`)).toBe(`token ${MASK} and ${MASK}`);
  });

  it('masks an AWS access key id', () => {
    expect(maskedSecrets(`key ${awsKeyId()} here`)).toBe(`key ${MASK} here`);
  });

  it('masks a JSON Web Token', () => {
    const { header, payload, signature } = syntheticJwtParts({ headerBodyLength: 17, payloadBodyLength: 24, signatureLength: 43 });
    const jwt = `${header}.${payload}.${signature}`;
    expect(maskedSecrets(`jwt=${jwt}!`)).not.toContain(payload.slice(0, 8));
    expect(maskedSecrets(`value ${jwt}`)).toBe(`value ${MASK}`);
  });

  it('masks a PEM private key block from its header to its footer', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA7\nabcdef\n-----END RSA PRIVATE KEY-----';
    expect(maskedSecrets(`before ${pem} after`)).toBe(`before ${MASK} after`);
  });

  it('masks a PEM header whose footer the text was cut before', () => {
    expect(maskedSecrets('x -----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkq')).toBe(`x ${MASK}`);
  });

  it('leaves the words that only look like a key prefix untouched', () => {
    const plain = 'ask about sk-1, the ghp_ prefix, AKIA alone and eyJ fragments';
    expect(maskedSecrets(plain)).toBe(plain);
  });

  it('keeps masking the previous shapes (Bearer) next to a known key', () => {
    expect(maskedSecrets(`Authorization: Bearer abc.def and ${awsKeyId()}`)).toBe(`Authorization: Bearer ${MASK} and ${MASK}`);
  });

  it.each([['gho_'], ['ghu_'], ['ghs_'], ['ghr_']])('masks a GitHub %s token as well as a ghp_ one', (prefix) => {
    expect(maskedSecrets(`use ${prefix}${'a1B2c3D4e5'.repeat(4)} now`)).toBe(`use ${MASK} now`);
  });

  it('masks an AWS temporary access key id (ASIA)', () => {
    expect(maskedSecrets(`key ${awsSessionKeyIdFrom(16)} here`)).toBe(`key ${MASK} here`);
  });

  it('leaves an AKIA id followed by more word characters alone: it is not a key id', () => {
    const plain = `${awsKeyId()}XTRA`;
    expect(maskedSecrets(plain)).toBe(plain);
  });

  it('does not mask a JWT glued after a dash or an underscore, which keeps the scan linear', () => {
    const { header, payload, signature } = syntheticJwtParts({ headerBodyLength: 17, payloadBodyLength: 24, signatureLength: 12 });
    expect(maskedSecrets(`x-${header}.${payload}.${signature}`)).toContain(payload.slice(0, 8));
  });
});

describe('maskedSecrets: the other provider key formats', () => {
  const credentials = [
    ['a Slack bot token', `xoxb-${'1234567890'.repeat(2)}-AbCdEfGhIj`],
    ['a Slack user token', `xoxp-${'1234567890'.repeat(2)}-AbCdEfGhIj`],
    ['a Slack app token', `xapp-1-A0123456789-${'1234567890'.repeat(2)}`],
    ['a Google API key', `AIza${'AbCdEfGhIj'.repeat(3)}_-AbC`],
    ['an npm token', `npm_${'aB3dE6gH9j'.repeat(3)}aB3dE6`],
    ['a GitLab personal access token', `glpat-${'aB3dE6gH9j'.repeat(2)}`],
    ['a Stripe live secret key', `sk_live_${'aB3dE6gH9j'.repeat(2)}`],
    ['a Stripe live restricted key', `rk_live_${'aB3dE6gH9j'.repeat(2)}`],
  ] as const;

  it.each(credentials)('masks %s', (_name, credential) => {
    expect(maskedSecrets(`use ${credential} now`)).toBe(`use ${MASK} now`);
  });

  it('masks a PGP private key block whose header carries the word BLOCK', () => {
    const pgp = '-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQdGBF\n-----END PGP PRIVATE KEY BLOCK-----';
    expect(maskedSecrets(`before ${pgp} after`)).toBe(`before ${MASK} after`);
  });
});

describe('maskingCutCredential: a well-known credential the head cut left in part', () => {
  const cutCredentials = [
    ['an sk- key', `${tokenPrefixOf('openai')}proj-${syntheticBody({ length: 9 })}`],
    ['a GitHub token', `ghp_${'a1B2c3D4e5'.repeat(2)}`],
    ['a fine-grained GitHub token', 'github_pat_11AAAA'],
    ['an AWS key id', syntheticToken({ shape: 'aws', bodyLength: 8 })],
    ['an AWS temporary key id', awsSessionKeyIdFrom(8)],
    ['a JWT', `${jwtHeader()}.${jwtSegment({ bodyLength: 9, seed: 2 })}`],
    ['a Slack bot token', 'xoxb-1234567'],
    ['a Slack app token', 'xapp-1-A0123'],
    ['a Google API key', 'AIzaSyA1b2C3d4'],
    ['an npm token', 'npm_aB3dE6gH9j'],
    ['a GitLab token', syntheticToken({ shape: 'gitlab', bodyLength: 10 })],
    ['a Stripe live secret key', 'sk_live_aB3dE6'],
    ['a Stripe live restricted key', 'rk_live_aB3dE6'],
  ] as const;

  it('masks a prefix that follows a dash inside the final run', () => {
    expect(maskingCutCredential('Fix CI x-sk-abc')).toBe(`Fix CI x-${MASK}`);
  });

  it.each(cutCredentials)('masks %s at the very end of the head', (_name, credential) => {
    expect(maskingCutCredential(`Fix CI ${credential}`)).toBe(`Fix CI ${MASK}`);
  });

  it('leaves a key prefix in the middle of the head to the ordinary rules', () => {
    expect(maskingCutCredential('the sk-1 prefix, then more')).toBe('the sk-1 prefix, then more');
  });

  it('masks a Slack token after a whitespace run the collapse left behind', () => {
    const head = `Fix CI${' '.repeat(250)}xoxb-12345`;
    expect(maskingCutCredential(head)).toBe(`Fix CI${' '.repeat(250)}${MASK}`);
  });

  it('stays linear on a long run of repeated prefixes ending in a non-credential character', () => {
    expectLinearGrowthOn((repeats) => `${'sk-'.repeat(repeats)}!`, maskingCutCredential, { smallSize: 8192, largeSize: 32768, ceilingMilliseconds: 500 });
  });
});

describe('maskedSecrets: a secret parameter nested inside another parameter or a URL fragment', () => {
  it.each([
    ['a nested query parameter', 'GET /cb?page=a?token=SECRETVAL1', 'GET /cb?page=a?token=***'],
    ['a nested parameter at the start of the text', 'page=a?token=SECRETVAL1', 'page=a?token=***'],
    ['a nested parameter two levels deep', 'GET /cb?next=a?x=b?password=SECRETVAL1', 'GET /cb?next=a?x=b?password=***'],
    ['a nested parameter in a fragment of a value', 'page=a#access_token=SECRETVAL1', 'page=a#access_token=***'],
    ['an OAuth fragment', 'GET /cb#access_token=SECRETVAL1', 'GET /cb#access_token=***'],
    ['an OAuth fragment after other fragment parameters', 'GET /cb#state=1&access_token=SECRETVAL1', 'GET /cb#state=1&access_token=***'],
    ['a fragment that starts the text', '#token=SECRETVAL1', '#token=***'],
    ['a secret key that keeps its whole value, question mark included', 'GET /x?password=ab?cdSECRETVAL1', 'GET /x?password=***'],
    ['a value nested deeper than the check reaches', 'GET /x?page=a?b=c?d=e?f=g?h=i?j=SECRETVAL1', 'GET /x?page=***'],
  ])('masks %s', (_name, text, expected) => {
    expect(maskedSecrets(text)).toBe(expected);
  });

  it.each([['GET /docs#section=intro'], ['GET /x?a=1?b=2'], ['GET /x?page=a#top'], ['see issue #42 and ?q=tokenless']])('leaves %s alone', (text) => {
    expect(maskedSecrets(text)).toBe(text);
  });
});

describe('maskedSecrets: a Bearer prefix written more than once', () => {
  it.each([
    ['Authorization: Bearer Bearer SECRETVAL1', 'Authorization: Bearer ***'],
    ['Authorization: bearer:BEARER=Bearer SECRETVAL1', 'Authorization: Bearer ***'],
    ['Authorization: Bearer%20Bearer%20SECRETVAL1', 'Authorization: Bearer ***'],
  ])('masks the token behind %s', (text, expected) => {
    expect(maskedSecrets(text)).toBe(expected);
  });

  it('leaves the word Bearer in prose alone', () => {
    expect(maskedSecrets('BearerAuth failed, a Bearer')).toBe('BearerAuth failed, a Bearer');
  });
});

describe('maskedSecrets: a URL password holding a raw at-sign', () => {
  it('masks up to the last at-sign of the authority', () => {
    expect(maskedSecrets('connect https://u:p@ssSECRETVAL1@host/x failed')).toBe(`connect https://${MASK}@host/x failed`);
  });

  it('leaves a path holding an at-sign alone', () => {
    expect(maskedSecrets('GET https://host/users/a@b')).toBe('GET https://host/users/a@b');
  });
});

describe('maskedSecrets: webhook URLs and SendGrid keys', () => {
  const secretPart = (length: number) => 'aB3dE6gH9j'.repeat(Math.ceil(length / 10)).slice(0, length);
  const slackWebhook = `hooks.slack.com/services/T${secretPart(8)}/B${secretPart(8)}/${secretPart(24)}`;
  const discordWebhook = `discord.com/api/webhooks/${'1234567890'.repeat(2)}/${secretPart(68)}`;
  const sendGridKey = ['S', 'G'].join('') + `.${secretPart(22)}.${secretPart(43)}`;

  it.each([
    ['a Slack incoming webhook', slackWebhook],
    ['a Discord webhook', discordWebhook],
    ['a legacy Discord webhook host', discordWebhook.replace('discord.com', 'discordapp.com')],
    ['a versioned Discord webhook', discordWebhook.replace('/api/', '/api/v10/')],
    ['a SendGrid key', sendGridKey],
  ])('masks %s', (_name, credential) => {
    expect(maskedSecrets(`call https://${credential} now`)).not.toContain(secretPart(22));
    expect(maskedSecrets(`use ${credential} now`)).toContain(MASK);
  });

  it.each([
    ['a Slack services path without ids', 'hooks.slack.com/services/docs'],
    ['a Discord webhooks doc path', 'discord.com/api/webhooks/overview'],
    ['an SG prefix in prose', 'SG.short.value and SGX'],
  ])('leaves %s alone', (_name, plain) => {
    expect(maskedSecrets(plain)).toBe(plain);
  });
});

describe('maskedSecrets: provider key formats added after the first round', () => {
  const credentials = [
    ['a Slack rotation token', `xoxe-1-${'1234567890'.repeat(2)}`],
    ['a Slack configuration token', `xoxe.xoxp-1-${'1234567890'.repeat(2)}`],
    ['a Slack cookie token', 'xoxd-aB3dE6gH9j%2BaB3dE6gH9j'],
    ['a Slack client token', `xoxc-${'1234567890'.repeat(2)}`],
    ['a Hugging Face token', `hf_${'aB3dE6gH9j'.repeat(3)}aB3d`],
    ['a Stripe test secret key', `sk_test_${'aB3dE6gH9j'.repeat(2)}`],
    ['a Stripe restricted test key', `rk_test_${'aB3dE6gH9j'.repeat(2)}`],
    ['a Stripe webhook secret', `whsec_${'aB3dE6gH9j'.repeat(3)}`],
    ['a Google API key with a longer tail', `AIza${'AbCdEfGhIj'.repeat(3)}_-AbCdEfGhIj`],
    ['a routable GitLab token', `glpat-${'aB3dE6gH9j'.repeat(2)}.01.aB3dE6gH9`],
  ] as const;

  it.each(credentials)('masks %s', (_name, credential) => {
    expect(maskedSecrets(`use ${credential} now`)).toBe(`use ${MASK} now`);
  });

  it.each([
    ['task and risk words', 'the task-list and risk-register, a chf_ value, whsec alone, hf_transfer_enabled and a sk_testing run'],
    ['a short Hugging Face look-alike', 'hf_abcdef is not a token'],
    ['a short whsec look-alike', 'whsec_short is not a secret'],
  ])('leaves %s alone', (_name, plain) => {
    expect(maskedSecrets(plain)).toBe(plain);
  });

  it.each([
    ['a Slack rotation token', `${tokenPrefixOf('slackRefresh')}1-123456`],
    ['a Slack cookie token', 'xoxd-aB3dE6gH9j'],
    ['a Slack configuration token', 'xoxe.xoxp-1-1234'],
    ['a Hugging Face token', 'hf_aB3dE6gH9j'],
    ['a Stripe test secret key', 'sk_test_aB3dE6'],
    ['a Stripe webhook secret', 'whsec_aB3dE6gH'],
  ])('masks %s at the very end of a head cut', (_name, credential) => {
    expect(maskingCutCredential(`Fix CI ${credential}`)).toBe(`Fix CI ${MASK}`);
  });

  it('masks a Slack cookie token cut inside its escapes', () => {
    expect(maskingCutCredential('token xoxd-abc%2Fde')).toBe(`token ${MASK}`);
  });

  it('keeps a long run of escapes before a cut linear', () => {
    const escapes = '%2F'.repeat(200_000);
    expectLinearGrowthOn((size) => escapes.slice(0, size), maskingCutCredential, { smallSize: 50_000, largeSize: 200_000 });
  });
});

describe('maskedSecrets: a regression to quadratic time fails fast', () => {
  const nestedParameterShapes = ['a=?', 'a=#', '?#', 'a=b?c=d?e=f?g=h&', 'a=', 'a=%3F', 'a=%2525%2525%25'];

  it.each(nestedParameterShapes)('masks %j at 64 KiB and 256 KiB with 4x the input costing less than 8x', (unit) => expectUnitGrowsLinearly(unit, maskedSecrets));

  // Each nested `a=` peels three layers off the deep escape, so the decoding recursion runs once per pair.
  const chainBeforeDeepEscape = (pairs: number) => `${'a='.repeat(pairs)}%${'25'.repeat(3 * pairs)}41`;

  it('masks a 64 KiB chain of nested parameters before a deeply escaped byte without throwing', () => {
    expect(() => maskedSecrets(chainBeforeDeepEscape(8_000))).not.toThrow();
  });

  it('masks a chain of nested parameters before a deeply escaped byte in linear time', () => {
    expectLinearGrowthOn(chainBeforeDeepEscape, maskedSecrets, { smallSize: 1_000, largeSize: 4_000 });
  });

  it('masks a value whose escapes nest deeper than the check reaches', () => {
    expect(maskedSecrets(chainBeforeDeepEscape(6))).toBe(`a=${MASK}`);
  });
});

describe('maskedSecrets: the hardened rules stay linear', () => {
  const hostileUnits = [
    '?a=', 'page=a?', 'a=?a=', '#a=', 'a=#a=', 'page=%25?', 'a=%2F?#', 'token=a?',
    'Bearer Bearer ', 'Bearer Bearer', 'Bearer %42earer ',
    '://a@', '://a@@', '://@', '://a@a/',
    'xoxe.', 'xoxe.xoxp-', 'xoxd-', 'hf_', 'whsec_', 'sk_test_', '-AIza', `${tokenPrefixOf('gitlab')}${'a'.repeat(20)}.01.`,
  ];

  it.each(hostileUnits)('masks %j at 256 KiB and 1 MiB with 4x the input costing less than 8x', (unit) =>
    expectLinearGrowthOn((size) => repeatedTo(unit, size), maskedSecrets, { smallSize: 256 * 1024, largeSize: 1024 * 1024 }),
  );
});

describe('maskedSecrets: the JSON and colon forms under a secret-named key', () => {
  it.each([
    ['a JSON string value', '{"token":"SYNTHETIC_SECRET_123"}', `{"token":"${MASK}"}`],
    ['a JSON value after a space, next to a plain field', '{"password": "SYNTHETIC_SECRET_123", "user": "ada"}', `{"password": "${MASK}", "user": "ada"}`],
    ['a single-quoted value', "{'api_key': 'SYNTHETIC_SECRET_123'}", `{'api_key': '${MASK}'}`],
    ['a value holding an escaped quote', '{"token":"SYNTHETIC\\"SECRET_123"}', `{"token":"${MASK}"}`],
    ['a JSON document escaped inside a JSON string', '{"body":"{\\"token\\":\\"SYNTHETIC_SECRET_123\\"}"}', `{"body":"{\\"token\\":\\"${MASK}\\"}"}`],
    ['a quoted value cut by the end of the text', '{"token":"SYNTHETIC_SECRET_123', `{"token":"${MASK}`],
    ['a colon form', 'token: SYNTHETIC_SECRET_123', `token: ${MASK}`],
    ['a password in a sentence', 'login failed, password: SYNTHETIC_SECRET_123 rejected', `login failed, password: ${MASK} rejected`],
    ['an environment dump', 'AWS_SECRET_ACCESS_KEY: SYNTHETIC_SECRET_123', `AWS_SECRET_ACCESS_KEY: ${MASK}`],
    ['an api_key colon form', 'api_key: SYNTHETIC_SECRET_123', `api_key: ${MASK}`],
    ['an API key header', 'X-Api-Key: SYNTHETIC_SECRET_123', `X-Api-Key: ${MASK}`],
    ['a YAML dump', 'client_secret: SYNTHETIC_SECRET_123\nretries: 3', `client_secret: ${MASK}\nretries: 3`],
    ['a value ended by a comma', 'token: SYNTHETIC_SECRET_123, retry in 5s', `token: ${MASK}, retry in 5s`],
    ['a value with no space after the colon', 'token:SYNTHETIC_SECRET_123', `token:${MASK}`],
  ])('masks %s', (_name, text, expected) => {
    expect(maskedSecrets(text)).toBe(expected);
  });

  it.each([
    ['prose where a short word follows the colon', 'the token: is expired'],
    ['a usage counter', 'tokens: 450000'],
    ['a usage counter in JSON', '{"max_tokens": 4096}'],
    ['a null value', '{"token": null}'],
    ['a boolean value', '{"hasToken": true}'],
    ['an empty value', '{"token":""}'],
    ['a key with no value', 'Enter your password:'],
    ['a colon whose key names no secret', 'host: localhost:7331 at 12:30:45'],
    ['an already masked colon form', 'password: ***'],
    ['an already masked JSON value', '{"token":"***"}'],
    ['an already masked Authorization header', 'Authorization: Bearer ***'],
  ])('leaves %s alone', (_name, text) => {
    expect(maskedSecrets(text)).toBe(text);
  });

  it.each([['{"token":"SYNTHETIC_SECRET_123"}'], ['password: SYNTHETIC_SECRET_123'], ['Authorization: Bearer SYNTHETIC_SECRET_123']])('masks %j the same way twice', (text) => {
    const once = maskedSecrets(text);

    expect(maskedSecrets(once)).toBe(once);
  });

  it('masks a quoted value that holds a line break up to the line break only', () => {
    expect(maskedSecrets('{"token":"SYNTHETIC_SECRET_123\nnext line')).toBe(`{"token":"${MASK}\nnext line`);
  });

  it('masks a quoted value of 10000 characters whole', () => {
    expect(maskedSecrets(`{"token":"${'a'.repeat(10_000)}"}`)).toBe(`{"token":"${MASK}"}`);
  });

  it('masks only a bounded start of a quoted value that never closes', () => {
    const endless = `{"token":"${'a'.repeat(100_000)}`;
    const masked = maskedSecrets(endless);

    expect(masked.startsWith(`{"token":"${MASK}`)).toBe(true);
    expect(masked.endsWith('a'.repeat(20_000))).toBe(true);
  });

  it('ends an unquoted value at an ampersand', () => {
    expect(maskedSecrets('token: SYNTHETIC_SECRET_123&page=2')).toBe(`token: ${MASK}&page=2`);
  });

  it.each([['Authorization::='], ['token:***}z='], ['/hooks/=/token=']])('masks %j the same way twice', (text) => {
    const once = maskedSecrets(text);

    expect(maskedSecrets(once)).toBe(once);
  });

  it.each(['token:', 'token: ', '"token":"', 'token:"', 'token:\\', 'a:', 'token:token:', 'token:***', "password: '", 'token:\\"a', 'api_key:1', 'a:b ', ':'])(
    'masks %j at 64 KiB and 256 KiB with 4x the input costing less than 8x',
    (unit) => expectUnitGrowsLinearly(unit, maskedSecrets),
  );
});

describe('maskedSecrets: Cookie and Set-Cookie headers', () => {
  it.each([
    ['a Cookie header', 'Cookie: session=SYNTHETIC_SECRET_123', `Cookie: session=${MASK}`],
    ['every pair of a Cookie header', 'Cookie: a=SECRETVAL1; b=SECRETVAL2; c=SECRETVAL3', `Cookie: a=${MASK}; b=${MASK}; c=${MASK}`],
    ['a Set-Cookie header, keeping its attributes', 'Set-Cookie: session=SYNTHETIC_SECRET_123; HttpOnly', `Set-Cookie: session=${MASK}; HttpOnly`],
    [
      'a Set-Cookie header with Path and Max-Age',
      'Set-Cookie: sid=SECRETVAL1; Path=/; Max-Age=3600; Secure; SameSite=Lax',
      `Set-Cookie: sid=${MASK}; Path=/; Max-Age=3600; Secure; SameSite=Lax`,
    ],
    ['a Set-Cookie header with an Expires date', 'set-cookie: id=SECRETVAL1; Expires=Wed, 21 Oct 2026 07:28:00 GMT', `set-cookie: id=${MASK}; Expires=Wed, 21 Oct 2026 07:28:00 GMT`],
    ['a header inside a dumped response', '< Set-Cookie: session=SECRETVAL1; HttpOnly\r\n< Content-Type: text/html', `< Set-Cookie: session=${MASK}; HttpOnly\r\n< Content-Type: text/html`],
    ['a value holding an equals sign', 'Cookie: sid=SECRETVAL1==', `Cookie: sid=${MASK}`],
  ])('masks %s', (_name, text, expected) => {
    expect(maskedSecrets(text)).toBe(expected);
  });

  it.each([
    ['a cookie that deletes itself', 'Set-Cookie: session=; Max-Age=0'],
    ['the word cookie in prose', 'Cookie banner accepted'],
    ['a Cookie header with no value', 'Cookie: '],
    ['an already masked Cookie header', 'Cookie: session=***; theme=***'],
  ])('leaves %s alone', (_name, text) => {
    expect(maskedSecrets(text)).toBe(text);
  });

  it('does not touch the next line of a Cookie header', () => {
    expect(maskedSecrets('Cookie: a=SECRETVAL1\nx=plain')).toBe(`Cookie: a=${MASK}\nx=plain`);
  });

  it.each([['Cookie: session=SECRETVAL1; theme=dark'], ['Set-Cookie: sid=SECRETVAL1; Path=/']])('masks %j the same way twice', (text) => {
    const once = maskedSecrets(text);

    expect(maskedSecrets(once)).toBe(once);
  });

  it.each([
    ['one long name followed by an empty value', (size: number) => `Cookie: ${'a'.repeat(size)}=;`],
    ['one long name with no value mark', (size: number) => `Cookie: ${'a'.repeat(size)}`],
    ['one long first name of a Set-Cookie header', (size: number) => `Set-Cookie: ${'a'.repeat(size)}=;`],
  ])('masks %s at 64 KiB and 256 KiB with 4x the input costing less than 8x', (_name, hostileTextOfSize) => expectLinearGrowthOn(hostileTextOfSize, maskedSecrets));

  it.each(['Cookie: ', 'Cookie: a=', 'Set-Cookie: a=b;', 'Cookie:a=b;c', 'Cookie', 'Cookie:   ', 'Set-Cookie: a=b; c=d; e', 'Cookie: aaaaaaaaaaaaaaaa'])(
    'masks %j at 64 KiB and 256 KiB with 4x the input costing less than 8x',
    (unit) => expectUnitGrowsLinearly(unit, maskedSecrets),
  );
});

describe('maskedSecrets: a JWT whose signature is missing', () => {
  const header = jwtHeader();
  const payload = jwtPayload();

  it.each([
    ['a JWT cut before its signature', `${header}.${payload}`],
    ['an unsigned JWT with an empty signature', `${header}.${payload}.`],
    ['a JWT with a signature shorter than the usual minimum', `${header}.${payload}.ab`],
  ])('masks %s', (_name, jwt) => {
    expect(maskedSecrets(`use ${jwt} now`)).toBe(`use ${MASK} now`);
  });

  it('leaves a lone JWT header alone', () => {
    expect(maskedSecrets(`header ${header} only`)).toBe(`header ${header} only`);
  });

  it.each(['eyJ', '-eyJaaaaaa.eyJaaaaaa.', 'eyJaaaaaa.eyJaaaaaa', 'eyJaaaaaa.eyJ.'])('masks %j at 64 KiB and 256 KiB with 4x the input costing less than 8x', (unit) =>
    expectUnitGrowsLinearly(unit, maskedSecrets),
  );
});

describe('maskingCutCredential: an incomplete JWT tail, whatever the length of its payload', () => {
  const header = jwtSegment({ bodyLength: RS256_HEADER_BODY_LENGTH, seed: 1 });

  it.each([100, 508, 512, 600, 5000, 5100])('masks a header followed by a %i character payload prefix with no signature', (payloadLength) => {
    const head = `Fix CI ${header}.eyJ${'a'.repeat(payloadLength)}`;

    expect(maskingCutCredential(head)).toBe(`Fix CI ${MASK}`);
    expect(maskedSecrets(maskingCutCredential(head))).toBe(`Fix CI ${MASK}`);
  });

  it('masks a header, a long payload prefix and a cut signature that holds an escape', () => {
    expect(maskingCutCredential(`Fix CI ${header}.eyJ${'a'.repeat(600)}.sig%2Fbb`)).toBe(`Fix CI ${MASK}`);
  });

  it('masks a payload prefix too short for the ordinary JWT rule', () => {
    expect(maskingCutCredential(`Fix CI ${header}.eyJab`)).toBe(`Fix CI ${MASK}`);
  });

  it('keeps what precedes the JWT header', () => {
    expect(maskingCutCredential(`user=ada token=${header}.eyJ${'b'.repeat(900)}`)).toBe(`user=ada token=${MASK}`);
  });

  it('leaves a long ordinary run of word characters alone', () => {
    const plain = `Fix CI ${'a'.repeat(5000)}`;

    expect(maskingCutCredential(plain)).toBe(plain);
  });

  it('leaves a dotted run whose first segment is not a JWT header alone', () => {
    const plain = `Fix CI config.eyJ${'a'.repeat(900)}`;

    expect(maskingCutCredential(plain)).toBe(plain);
  });

  it.each(['-eyJ', '.eyJ', 'eyJa.eyJ', `${tokenPrefixOf('jwt')}${'a'.repeat(8)}.${tokenPrefixOf('jwt')}`, 'sk-', 'a.', '%2F', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'])(
    'cuts %j at 64 KiB and 256 KiB with 4x the input costing less than 8x',
    (unit) => expectUnitGrowsLinearly(unit, maskingCutCredential),
  );
});

describe('maskedSecrets: one rule for the next-line character (U+0085)', () => {
  const nextLine = '\u0085';

  it('masks a Bearer token after a next-line separator', () => {
    expect(maskedSecrets(`Bearer${nextLine}SYNTHETIC_SECRET_123`)).toBe(`Bearer ${MASK}`);
  });

  it('masks a secret parameter that follows a next-line character', () => {
    expect(maskedSecrets(`a=x${nextLine}token=SECRETVAL1`)).toBe(`a=x${nextLine}token=${MASK}`);
  });

  it('ends a URL authority at a next-line character', () => {
    expect(maskedSecrets(`https://u:p${nextLine}x@host/`)).toBe(`https://u:p${nextLine}x@host/`);
  });

  it('ends a hook token at a next-line character', () => {
    expect(maskedSecrets(`/hooks/tok123${nextLine}keep`)).toBe(`/hooks/${MASK}${nextLine}keep`);
  });

  it.each([['\u0085'], ['Bearer\u0085'], ['a=\u0085token=']])('masks %j at 64 KiB and 256 KiB with 4x the input costing less than 8x', (unit) =>
    expectUnitGrowsLinearly(unit, maskedSecrets),
  );
});

describe('maskedSecrets: quoted and folded cookie values', () => {
  it.each([
    ['a quoted Cookie value', 'Cookie: session="SYNTHETIC_SECRET_123"', `Cookie: session="${MASK}"`],
    ['a quoted Set-Cookie value, keeping its attributes', 'Set-Cookie: session="SYNTHETIC_SECRET_123"; Path=/; Max-Age=3600; HttpOnly', `Set-Cookie: session="${MASK}"; Path=/; Max-Age=3600; HttpOnly`],
    ['a quoted value after a plain one', 'Cookie: session=abc; other="SECOND_SECRET_456"', `Cookie: session=${MASK}; other="${MASK}"`],
    ['a single-quoted value', "Cookie: session='SYNTHETIC_SECRET_123'", `Cookie: session='${MASK}'`],
    ['a quoted value holding a semicolon and an equals sign', 'Cookie: s="AAA;b=BBB"; t=2', `Cookie: s="${MASK}"; t=${MASK}`],
    ['a quoted value holding an escaped quote', 'Cookie: s="AA\\"BBSECRET"; t=2', `Cookie: s="${MASK}"; t=${MASK}`],
    ['a folded Cookie header', 'Cookie: a=1;\r\n session=SYNTHETIC_SECRET_123', `Cookie: a=${MASK};\r\n session=${MASK}`],
    ['a folded Cookie header folded with a tab and a bare line feed', 'Cookie: a=1;\n\tsession=SYNTHETIC_SECRET_123', `Cookie: a=${MASK};\n\tsession=${MASK}`],
    ['a quoted value folded over two lines', 'Cookie: a="SECRET_ONE\r\n SECRET_TWO"; b=2', `Cookie: a="${MASK}"; b=${MASK}`],
    ['a quoted value cut by the end of the header', 'Cookie: s="SYNTHETIC_SECRET_123; more', `Cookie: s="${MASK}`],
    ['a quoted value cut by the end of the text', 'Set-Cookie: s="SYNTHETIC_SECRET_123', `Set-Cookie: s="${MASK}`],
    ['a quoted multibyte value', 'Cookie: s="é日😀SECRET"; t=é', `Cookie: s="${MASK}"; t=${MASK}`],
  ])('masks %s', (_name, text, expected) => {
    expect(maskedSecrets(text)).toBe(expected);
  });

  it.each([
    ['an empty quoted value', 'Cookie: s=""; t=""'],
    ['a deleting Set-Cookie header', 'Set-Cookie: session=; Max-Age=0'],
    ['an already masked quoted value', `Cookie: s="${MASK}"`],
    ['the next unfolded line', 'Cookie: a=\nsession=plain'],
  ])('leaves %s alone', (_name, text) => {
    expect(maskedSecrets(text)).toBe(text);
  });

  it('stops an unterminated quoted value at the end of its header line', () => {
    expect(maskedSecrets('Cookie: s="SECRET_VALUE_1\nnext=plain')).toBe(`Cookie: s="${MASK}\nnext=plain`);
  });

  it('masks only a bounded start of a quoted value that never closes', () => {
    const masked = maskedSecrets(`Cookie: s="${'a'.repeat(100_000)}`);

    expect(masked.startsWith(`Cookie: s="${MASK}`)).toBe(true);
    expect(masked.endsWith('a'.repeat(20_000))).toBe(true);
  });

  it.each([['Cookie: s="SYNTHETIC_SECRET_123"; t=x'], ['Set-Cookie: s="SYNTHETIC_SECRET_123"; Path=/'], ['Cookie: a=1;\r\n session=SYNTHETIC_SECRET_123']])('masks %j the same way twice', (text) => {
    const once = maskedSecrets(text);

    expect(maskedSecrets(once)).toBe(once);
  });

  it.each(['Cookie: a="', 'Set-Cookie: a="', 'Cookie: a="b"; ', 'Cookie: a=\\"', "Cookie: a='", 'Cookie: a=1;\r\n ', 'Cookie:\r\n \r\n ', 'Cookie: "', 'Cookie: a="\\'])(
    'masks %j at 64 KiB and 256 KiB with 4x the input costing less than 8x',
    (unit) => expectUnitGrowsLinearly(unit, maskedSecrets),
  );
});

describe('maskedSecrets: authorization schemes other than Basic and Bearer', () => {
  it.each([
    ['a Token credential', 'Authorization: Token SYNTHETIC_SECRET_123', `Authorization: Token ${MASK}`],
    ['a Proxy-Authorization Token credential', 'Proxy-Authorization: Token SYNTHETIC_SECRET_123', `Proxy-Authorization: Token ${MASK}`],
    ['a lowercase scheme', 'authorization: token SYNTHETIC_SECRET_123', `authorization: token ${MASK}`],
    ['a Digest response, keeping the scheme', 'Authorization: Digest username="USER_SECRET_123", response="SYNTHETIC_SECRET_123"', `Authorization: Digest ${MASK}`],
    [
      'every parameter of a full Digest header',
      'Authorization: Digest username="USER_SECRET_123", realm="api", nonce="N0NCE", uri="/x", algorithm=SHA-256, qop=auth, cnonce="CN", nc=1, response="SYNTHETIC_SECRET_123", opaque="OP"',
      `Authorization: Digest ${MASK}`,
    ],
    ['a signature scheme', 'Authorization: AWS4-HMAC-SHA256 Credential=SYNTHETIC/20260101/s3, Signature=abc123', `Authorization: AWS4-HMAC-SHA256 ${MASK}`],
    ['a credential followed by another header line', 'Authorization: Token SYNTHETIC_SECRET_123\nHost: example.com', `Authorization: Token ${MASK}\nHost: example.com`],
    ['a header written inside a JSON message', '{"msg":"Authorization: Token SYNTHETIC_SECRET_123","level":"info"}', `{"msg":"Authorization: Token ${MASK}","level":"info"}`],
    ['a Digest header written inside a JSON message', '{"msg":"Authorization: Digest response=\\"SECRET_VALUE_1\\"","level":"info"}', `{"msg":"Authorization: Digest ${MASK}","level":"info"}`],
    ['a credential followed by trailing padding', 'Authorization: Token SYNTHETIC_SECRET_123  ', `Authorization: Token ${MASK}  `],
    ['a Basic credential', 'Authorization: Basic c3ludGhldGljOmNyZWQ=', `Authorization: Basic ${MASK}`],
    ['a Bearer credential', 'Authorization: Bearer SYNTHETIC_SECRET_123', `Authorization: Bearer ${MASK}`],
    ['a raw credential with no scheme', 'Authorization: SYNTHETIC_SECRET_123', `Authorization: ${MASK}`],
    ['a lone word, read as a raw credential', 'Authorization: Token', `Authorization: ${MASK}`],
  ])('masks %s', (_name, text, expected) => {
    expect(maskedSecrets(text)).toBe(expected);
  });

  it.each([
    ['an already masked Token credential', `Authorization: Token ${MASK}`],
    ['an already masked Bearer credential', `Authorization: Bearer ${MASK}`],
    ['prose where a short word follows the key', 'the authorization: is required'],
  ])('leaves %s alone', (_name, text) => {
    expect(maskedSecrets(text)).toBe(text);
  });

  it.each([['Authorization: Token SYNTHETIC_SECRET_123'], ['Proxy-Authorization: Digest response="SYNTHETIC_SECRET_123"']])('masks %j the same way twice', (text) => {
    const once = maskedSecrets(text);

    expect(maskedSecrets(once)).toBe(once);
  });

  it.each([
    'Authorization: Token ',
    'Authorization: Digest a="',
    'Authorization: Digest a="b", ',
    'Proxy-Authorization: Token a b ',
    'Authorization: aaa ',
    'Authorization: Digest a=\\"',
    'Authorization: Token "',
    'authorization: aaa}',
  ])('masks %j at 64 KiB and 256 KiB with 4x the input costing less than 8x', (unit) => expectUnitGrowsLinearly(unit, maskedSecrets));
});

describe('maskedSecrets: collections under a secret-named key', () => {
  it.each([
    ['an array of strings', '{"token":["SYNTHETIC_SECRET_123","SECOND_SECRET_456"]}', `{"token":${MASK}}`],
    ['an object holding a nested array', '{"token":{"value":"SYNTHETIC_SECRET_123","nested":["Y"]}}', `{"token":${MASK}}`],
    ['a collection between plain fields', '{"user":"ada","token":["A","B"],"retry":3}', `{"user":"ada","token":${MASK},"retry":3}`],
    ['a closing bracket inside a string', '{"token":["A]B","SECRET_TAIL"],"next":1}', `{"token":${MASK},"next":1}`],
    ['a closing brace inside a single-quoted string', "{'token':{'a':'}SECRET_TAIL'},'next':1}", `{'token':${MASK},'next':1}`],
    ['an escaped quote inside a string', '{"token":["A\\"]SECRET_TAIL"],"next":1}', `{"token":${MASK},"next":1}`],
    ['a JSON document escaped inside a JSON string', '{"body":"{\\"token\\":[\\"A\\",\\"B\\"]}"}', `{"body":"{\\"token\\":${MASK}}"}`],
    ['a bracket inside a string of an escaped document', '{"body":"{\\"token\\":[\\"A]\\",\\"SECRET_TAIL\\"]}"}', `{"body":"{\\"token\\":${MASK}}"}`],
    ['an array under an API key', '{"api_key": ["K1", "K2"]}', `{"api_key": ${MASK}}`],
    ['a cookie object', '{"cookie":{"session":"SYNTHETIC_SECRET_123"}}', `{"cookie":${MASK}}`],
    ['a pretty-printed object', '{\n  "token": {\n    "value": "SYNTHETIC_SECRET_123"\n  },\n  "next": 1\n}', `{\n  "token": ${MASK},\n  "next": 1\n}`],
    ['a collection of a colon form', 'token: ["A", "B"] and more', `token: ${MASK} and more`],
    ['an array that never closes', '{"token":["A","B"', `{"token":${MASK}`],
    ['a collection nested deeper than the limit', `{"token":${'['.repeat(40)}"S"${']'.repeat(40)},"after":1}`, `{"token":${MASK}`],
  ])('masks %s', (_name, text, expected) => {
    expect(maskedSecrets(text)).toBe(expected);
  });

  it.each([
    ['a counter whose key holds the word tokens', 'maxTokens: 4096'],
    ['a counter in JSON', '{"max_tokens": 4096}'],
    ['a keyboard layout', 'keyboard: us'],
    ['a collection under a plain key', '{"items":[1,2,3],"name":"x"}'],
    ['prose', 'the token: is expired'],
    ['an already masked collection', `{"token":${MASK}}`],
  ])('leaves %s alone', (_name, text) => {
    expect(maskedSecrets(text)).toBe(text);
  });

  it('keeps masking a plain value after a required marker the way it did before', () => {
    expect(maskedSecrets('password: required')).toBe(`password: ${MASK}`);
  });

  it('masks only a bounded start of an array that never closes', () => {
    const masked = maskedSecrets(`token: [${'a'.repeat(100_000)}`);

    expect(masked.startsWith(`token: ${MASK}`)).toBe(true);
  });

  it('keeps the text after the bound of an array that never closes readable', () => {
    expect(maskedSecrets(`{"token":["A",${'y'.repeat(20_000)} tail`).endsWith(' tail')).toBe(true);
  });

  it.each([['{"token":["SYNTHETIC_SECRET_123","SECOND_SECRET_456"]}'], ['{"token":{"value":"X","nested":["Y"]}}'], ['{"body":"{\\"token\\":[\\"A\\"]}"}']])('masks %j the same way twice', (text) => {
    const once = maskedSecrets(text);

    expect(maskedSecrets(once)).toBe(once);
  });

  it.each(['token:[', 'token:{"a":[', 'token:["', 'token:[\\"', '{"token":[', 'token: [[[[[[[[[[', '"token":{"token":', 'token:[]', 'token:[\'', '\\"token\\":[\\"', 'token:[}'])(
    'masks %j at 64 KiB and 256 KiB with 4x the input costing less than 8x',
    (unit) => expectUnitGrowsLinearly(unit, maskedSecrets),
  );
});

describe('maskedSecrets: an authorization header with padding around its parameters', () => {
  it.each([
    ['spaces around the equals sign', 'Authorization: Digest response = "SYNTHETIC_SECRET_123"', `Authorization: Digest ${MASK}`],
    ['spaces around the equals sign of every parameter', 'Authorization: Digest username = "USER_SECRET_123", response = "SYNTHETIC_SECRET_123"', `Authorization: Digest ${MASK}`],
    ['a tab after the equals sign', 'Authorization: Digest response=\t"SYNTHETIC_SECRET_123"', `Authorization: Digest ${MASK}`],
    ['a space after the equals sign', 'Authorization: Digest response= "SYNTHETIC_SECRET_123"', `Authorization: Digest ${MASK}`],
    ['a space before the equals sign', 'Authorization: Digest response ="SYNTHETIC_SECRET_123"', `Authorization: Digest ${MASK}`],
    ['mixed padding and an unquoted parameter', 'Authorization: Digest qop = auth, response \t= \t"SYNTHETIC_SECRET_123", opaque = "OP"', `Authorization: Digest ${MASK}`],
    ['a single-quoted padded value', "Authorization: Digest response = 'SYNTHETIC_SECRET_123'", `Authorization: Digest ${MASK}`],
    ['a padded value followed by the next header line', 'Authorization: Digest response = "SYNTHETIC_SECRET_123"\nHost: example.com', `Authorization: Digest ${MASK}\nHost: example.com`],
    ['a header written inside a JSON message', '{"msg":"Authorization: Digest response = \\"SECRET_VALUE_1\\"","level":"info"}', `{"msg":"Authorization: Digest ${MASK}","level":"info"}`],
  ])('masks %s', (_name, text, expected) => {
    expect(maskedSecrets(text)).toBe(expected);
  });

  it('still ends the credentials at a quote that follows a word and no equals sign', () => {
    expect(maskedSecrets('Authorization: Token SYNTHETIC_SECRET_123 "after"')).toBe(`Authorization: Token ${MASK} "after"`);
  });

  it.each([['Authorization: Digest response = "SYNTHETIC_SECRET_123"'], ['Authorization: Digest username\t=\t"U", response = "X"']])('masks %j the same way twice', (text) => {
    const once = maskedSecrets(text);

    expect(maskedSecrets(once)).toBe(once);
  });

  it.each(['Authorization: Digest a = "', 'Authorization: Digest a = "b" , ', 'Authorization: Digest a=\t \t"', 'Authorization: Digest a =                "', 'Authorization: Digest a =\\"'])(
    'masks %j at 64 KiB and 256 KiB with 4x the input costing less than 8x',
    (unit) => expectUnitGrowsLinearly(unit, maskedSecrets),
  );
});

describe('maskedSecrets: an authorization header folded over several lines', () => {
  it.each([
    ['a credential folded after the first word', 'Authorization: Token X\r\n SYNTHETIC_SECRET_123', `Authorization: Token ${MASK}`],
    ['a credential folded after the scheme', 'Authorization: Token\r\n SYNTHETIC_SECRET_123', `Authorization: Token\r\n ${MASK}`],
    ['a scheme folded after the colon', 'Authorization:\r\n Token SYNTHETIC_SECRET_123', `Authorization:\r\n Token ${MASK}`],
    ['a continuation folded with a bare line feed and a tab', 'Authorization: Token X\n\tSYNTHETIC_SECRET_123', `Authorization: Token ${MASK}`],
    ['several continuation lines', 'Authorization: Token X\r\n Y\r\n\tSYNTHETIC_SECRET_123', `Authorization: Token ${MASK}`],
    ['a Proxy-Authorization header', 'Proxy-Authorization: Token X\r\n SYNTHETIC_SECRET_123', `Proxy-Authorization: Token ${MASK}`],
    ['a folded Digest parameter list', 'Authorization: Digest username="U",\r\n response="SYNTHETIC_SECRET_123"', `Authorization: Digest ${MASK}`],
    ['the next unfolded header, kept readable', 'Authorization: Token X\r\n SYNTHETIC_SECRET_123\r\nHost: example.com', `Authorization: Token ${MASK}\r\nHost: example.com`],
    ['a folded line holding an equals sign', 'Authorization: Token X\r\n Y=Z', `Authorization: Token ${MASK}`],
    ['a folded multibyte continuation', 'Authorization: Token X\r\n é日😀SECRET', `Authorization: Token ${MASK}`],
  ])('masks %s', (_name, text, expected) => {
    expect(maskedSecrets(text)).toBe(expected);
  });

  it.each([
    ['an already masked folded credential', `Authorization: Token\r\n ${MASK}`],
    ['a folded line after prose', 'the authorization:\r\n is required'],
  ])('leaves %s alone', (_name, text) => {
    expect(maskedSecrets(text).includes('SYNTHETIC')).toBe(false);
    expect(maskedSecrets(text)).toBe(text);
  });

  it.each([['Authorization: Token X\r\n SYNTHETIC_SECRET_123'], ['Authorization:\r\n Token SYNTHETIC_SECRET_123'], ['Authorization: Token\r\n SYNTHETIC_SECRET_123']])('masks %j the same way twice', (text) => {
    const once = maskedSecrets(text);

    expect(maskedSecrets(once)).toBe(once);
  });

  it.each([
    'Authorization: Token a\r\n ',
    'Authorization:\r\n ',
    'Authorization: Token\r\n \r\n ',
    'Authorization:\n\t',
    'Authorization: Token a\n\tb ',
    'Proxy-Authorization:\r\n Token\r\n a\r\n ',
    'Authorization: Digest a="b",\r\n ',
  ])('masks %j at 64 KiB and 256 KiB with 4x the input costing less than 8x', (unit) => expectUnitGrowsLinearly(unit, maskedSecrets));
});

describe('maskedSecrets: a collection under a key that merely holds a secret word', () => {
  it.each([
    ['a tokenizer object', 'tokenizer: {"count":1}'],
    ['a maxTokens object', 'maxTokens: {"count":1}'],
    ['a tokens counter array', 'tokens: [1,2]'],
    ['a password_policy object', 'password_policy: {"count":1}'],
    ['a keyboard array', 'keyboard: [1,2]'],
    ['an author object', 'author: {"count":1}'],
    ['a JSON tokenizer object', '{"tokenizer":{"count":1}}'],
    ['a JSON maxTokens object', '{"maxTokens":{"count":1}}'],
    ['a JSON tokens array', '{"tokens":[1,2]}'],
    ['a JSON password_policy object', '{"password_policy":{"minLength":8}}'],
    ['a secretary object', 'secretary: {"count":1}'],
    ['a ticketCount array', 'ticketCount: [1,2]'],
    ['a cookiejar object', '{"cookiejar":{"size":2}}'],
    ['a numeric counter', 'maxTokens: 4096'],
    ['a token_count object', '{"token_count":{"input":1}}'],
    ['an authorization_policy object', 'authorization_policy: {"mode":"strict"}'],
  ])('leaves %s readable', (_name, text) => {
    expect(maskedSecrets(text)).toBe(text);
  });

  it.each([
    ['a token array', '{"token":["a"]}', `{"token":${MASK}}`],
    ['an api_key object', '{"api_key":{"a":"b"}}', `{"api_key":${MASK}}`],
    ['an accessToken array', '{"accessToken":["a"]}', `{"accessToken":${MASK}}`],
    ['an x-api-key array', 'x-api-key: ["a","b"]', `x-api-key: ${MASK}`],
    ['an apiKey array', '{"apiKey":["a"]}', `{"apiKey":${MASK}}`],
    ['an API_KEY array', '{"API_KEY":["a"]}', `{"API_KEY":${MASK}}`],
    ['an APIKey array', '{"APIKey":["a"]}', `{"APIKey":${MASK}}`],
    ['an apikey array', '{"apikey":["a"]}', `{"apikey":${MASK}}`],
    ['a private_key array', '{"private_key":["a"]}', `{"private_key":${MASK}}`],
    ['a privateKey object', '{"privateKey":{"a":"b"}}', `{"privateKey":${MASK}}`],
    ['a client_secret array', '{"client_secret":["a"]}', `{"client_secret":${MASK}}`],
    ['a password object', '{"password":{"a":"b"}}', `{"password":${MASK}}`],
    ['a passwd array', '{"passwd":["a"]}', `{"passwd":${MASK}}`],
    ['a credentials object', '{"credentials":{"user":"u"}}', `{"credentials":${MASK}}`],
    ['a credential array', '{"credential":["a"]}', `{"credential":${MASK}}`],
    ['an authorization array', '{"authorization":["a"]}', `{"authorization":${MASK}}`],
    ['a dotted key', '{"auth.token":["a"]}', `{"auth.token":${MASK}}`],
    ['a SCREAMING_SNAKE key', '{"ACCESS_TOKEN":["a"]}', `{"ACCESS_TOKEN":${MASK}}`],
    ['a secrets array', '{"secrets":["a"]}', `{"secrets":${MASK}}`],
    ['a passwords array', '{"passwords":["a"]}', `{"passwords":${MASK}}`],
    ['a cookie object', '{"cookie":{"a":"b"}}', `{"cookie":${MASK}}`],
    ['a ticket array', '{"ticket":["a"]}', `{"ticket":${MASK}}`],
    ['a token_value array', '{"token_value":["a"]}', `{"token_value":${MASK}}`],
    ['a secret_key array', '{"secret_key":["a"]}', `{"secret_key":${MASK}}`],
    ['a secretData object', '{"secretData":{"a":"b"}}', `{"secretData":${MASK}}`],
  ])('masks %s', (_name, text, expected) => {
    expect(maskedSecrets(text)).toBe(expected);
  });

  it.each([
    ['an array of strings', 'tokens: ["a","b"]', `tokens: ${MASK}`],
    ['an object holding a string', '{"tokens":{"a":"x"}}', `{"tokens":${MASK}}`],
    ['an array mixing a number and a string', '{"tokens":[1,"a"]}', `{"tokens":${MASK}}`],
    ['a string nested deep', '{"tokens":[[1],{"deep":["s"]}],"next":1}', `{"tokens":${MASK},"next":1}`],
    ['secrets', '{"secrets":["a"]}', `{"secrets":${MASK}}`],
    ['passwords', '{"passwords":{"admin":"x"}}', `{"passwords":${MASK}}`],
    ['credentials', '{"credentials":{"user":"u"}}', `{"credentials":${MASK}}`],
    ['cookies', '{"cookies":["a=b"]}', `{"cookies":${MASK}}`],
    ['tickets', '{"tickets":["T-1"]}', `{"tickets":${MASK}}`],
    ['authTokens', '{"authTokens":["a"]}', `{"authTokens":${MASK}}`],
    ['a padded string', '{"tokens":[ "a" ]}', `{"tokens":${MASK}}`],
    ['a string of an escaped document', '{"body":"{\\"tokens\\":[\\"a\\"]}"}', `{"body":"{\\"tokens\\":${MASK}}"}`],
    ['a string that never closes', '{"tokens":[1,2,"a', `{"tokens":${MASK}`],
  ])('masks a plural credential noun holding %s', (_name, text, expected) => {
    expect(maskedSecrets(text)).toBe(expected);
  });

  it.each([
    ['tokens: [1,2]'],
    ['tokens: [true,null]'],
    ['{"tokens":{"in":12,"out":30}}'],
    ['{"tokens":[1.5,-2,false]}'],
    ['{"tokens":{ "in" : 12 }}'],
    ['{"maxTokens":{"count":1}}'],
    ['{"secrets":[]}'],
    ['{"credentials":{}}'],
    ['{"tickets":[[1],{"a":[2,null]}]}'],
  ])('leaves %j readable: a plural credential noun holding no string', (text) => {
    expect(maskedSecrets(text)).toBe(text);
  });

  it('masks a plural collection nested deeper than the limit, which it cannot read to the end', () => {
    expect(maskedSecrets(`{"tokens":${'['.repeat(40)}1${']'.repeat(40)},"after":1}`)).toBe(`{"tokens":${MASK}`);
  });

  it('masks the whole plural collection when a credential sits inside it', () => {
    expect(maskedSecrets('{"tokens":{"password":"SYNTHETIC_SECRET_123","in":1}}')).toBe(`{"tokens":${MASK}}`);
    expect(maskedSecrets('{"tokens":{"in":{"password":"SYNTHETIC_SECRET_123"}}}')).toBe(`{"tokens":${MASK}}`);
    expect(maskedSecrets('{"tokens":{"in":1,"password":12345678}}')).toBe('{"tokens":{"in":1,"password":12345678}}');
  });

  it.each(['tokens:[1,"', 'tokens:[1,2,', 'tokens:{"a":', 'tokens:{"a":1,', 'tokens:[ "', 'tokens:["a" ', 'tokens:[[[[', 'secrets:{"'])('masks %j at 64 KiB and 256 KiB with 4x the input costing less than 8x', (unit) =>
    expectUnitGrowsLinearly(unit, maskedSecrets),
  );

  it('keeps masking a secret nested inside a collection under a plain key', () => {
    expect(maskedSecrets('{"tokenizer":{"token":"SYNTHETIC_SECRET_123"}}')).toBe(`{"tokenizer":{"token":"${MASK}"}}`);
  });

  it('keeps masking the quoted value under a key that holds a secret word', () => {
    expect(maskedSecrets('{"tokenizer":"SYNTHETIC_SECRET_123"}')).toBe(`{"tokenizer":"${MASK}"}`);
  });

  it.each(['tokenizer:[', 'maxTokens:{', 'password_policy: [', 'tokens:[1,', 'x-api-key:[', 'aB:[tokenizer:{'])('masks %j at 64 KiB and 256 KiB with 4x the input costing less than 8x', (unit) =>
    expectUnitGrowsLinearly(unit, maskedSecrets),
  );

  it.each([
    ['one long camel-case key', (size: number) => `${'token'.repeat(Math.ceil(size / 5))}:[`],
    ['one long upper-case key', (size: number) => `${'TOKEN'.repeat(Math.ceil(size / 5))}:[`],
    ['one long mixed-case key', (size: number) => `${'aTokenB'.repeat(Math.ceil(size / 7))}:[`],
    ['one long upper-case key followed by a lower-case letter', (size: number) => `${'A'.repeat(size)}a:[`],
    ['one long digit key', (size: number) => `token${'1'.repeat(size)}:[`],
  ])('masks %s at 64 KiB and 256 KiB with 4x the input costing less than 8x', (_name, textOfSize) => expectLinearGrowthOn(textOfSize, maskedSecrets));
});

describe('maskedSecrets: shapes the desktop masker settles the same way', () => {
  it.each([
    ['a mask followed by a fragment of the secret, behind a collection', 'token: ***B', `token: ${MASK}`],
    ['a closing bracket inside a string of a half-escaped document', '{"token\\":["A]B"]', `{"token\\":${MASK}"]`],
    ['a mismatched closer after an opener', 'Authorization:{]://,["/hooks/', `Authorization:${MASK},["/hooks/`],
  ])('masks %s', (_name, text, expected) => {
    expect(maskedSecrets(text)).toBe(expected);
  });

  it.each([['=%3F/hooks/***'], ['a=%2F%2F***%40x']])('leaves the already masked %j alone', (text) => {
    expect(maskedSecrets(text)).toBe(text);
  });
});

describe('maskedSecrets: Bearer parity with the desktop masker', () => {
  it.each([
    ['a percent-escaped separator after the word', 'Bearer %3A', `Bearer ${MASK}`],
    ['a next-line character followed by an equals sign', 'Bearer\u0085=', `Bearer ${MASK}`],
    ['two percent-escaped separators glued to the word', 'Bearer%3A%3A', `Bearer ${MASK}`],
    ['the lowercase word, written canonically', 'authorization: bearer SYNTHETIC_SECRET_123', `authorization: Bearer ${MASK}`],
    ['the uppercase word, written canonically', 'BEARER SYNTHETIC_SECRET_123', `Bearer ${MASK}`],
  ])('masks %s', (_name, text, expected) => {
    expect(maskedSecrets(text)).toBe(expected);
  });
});

describe('maskedSecrets: idempotence', () => {
  it('masks a hook segment whose leftover looks like a parameter the same way twice', () => {
    const once = maskedSecrets('/hooks/=/token=');

    expect(maskedSecrets(once)).toBe(once);
  });

  it('keeps masking the secret parameter that follows a masked hook token', () => {
    expect(maskedSecrets('/hooks/=/token=')).toBe(`/hooks/${MASK}/token=${MASK}`);
  });

  const pieces = [
    '?', '#', '@', '://', '=', '&', ';', ':', '%', '%3F', '%23', '%40', 'é', '日', '\u0085', '﻿', 'Bearer', 'Basic', 'Authorization:', 'token', 'a=', '/hooks/',
    '***', ' ', '\n', '"', "'", '\\"', '{', '}', ',', 'Cookie: ', 'Set-Cookie: ', 'password: ', '"token":', 'eyJabcdef.eyJabcdef', 'sk-', 'x'.repeat(24),
  ];
  const corpusOf = (count: number) => {
    let seed = 139;
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    return Array.from({ length: count }, () =>
      Array.from({ length: next() % 30 }, () => pieces[next() % pieces.length]).join(''),
    );
  };

  it('masks every vector of a 6000-vector corpus the same way twice', () => {
    const notIdempotent = corpusOf(6000).filter((text) => maskedSecrets(maskedSecrets(text)) !== maskedSecrets(text));

    expect(notIdempotent).toEqual([]);
  });
});
