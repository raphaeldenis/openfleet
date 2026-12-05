import { describe, expect, it } from 'vitest';
import { isReservedOrigin } from './geminiReservation.js';

const RESERVED_REPOSITORIES = ['acme/reserved-app.git'];
const isReserved = (originUrl: string) => isReservedOrigin({ originUrl, reservedRepositories: RESERVED_REPOSITORIES });

describe('the origin forms that name a reserved repository', () => {
  it.each([
    { form: 'scp', originUrl: 'git@example.test:acme/reserved-app.git' },
    { form: 'scp with an absolute path', originUrl: 'git@example.test:/acme/reserved-app.git' },
    { form: 'ssh://', originUrl: 'ssh://git@example.test/acme/reserved-app.git' },
    { form: 'ssh:// with a port', originUrl: 'ssh://git@example.test:2222/acme/reserved-app.git' },
    { form: 'https://', originUrl: 'https://example.test/acme/reserved-app.git' },
    { form: 'https:// with a port and a user', originUrl: 'https://user@example.test:8443/acme/reserved-app.git' },
    { form: 'a nested group, judged on its last two segments', originUrl: 'https://example.test/group/acme/reserved-app.git' },
    { form: 'a local path', originUrl: '/srv/git/acme/reserved-app.git' },
  ])('accepts $form', ({ originUrl }) => {
    expect(isReserved(originUrl)).toBe(true);
  });
});

describe('the origin forms that do not name a reserved repository', () => {
  it.each([
    { reason: 'the name alone is not enough: another organisation', originUrl: 'git@example.test:other/reserved-app.git' },
    { reason: 'another name', originUrl: 'git@example.test:acme/other-app.git' },
    { reason: 'a name that only ends with the reserved one', originUrl: 'git@example.test:acme/not-reserved-app.git' },
    { reason: 'an organisation that only ends with the reserved one', originUrl: 'git@example.test:not-acme/reserved-app.git' },
    { reason: 'a different case in the organisation', originUrl: 'git@example.test:ACME/reserved-app.git' },
    { reason: 'a different case in the name', originUrl: 'git@example.test:acme/Reserved-App.git' },
    { reason: 'no .git suffix', originUrl: 'https://example.test/acme/reserved-app' },
    { reason: 'a trailing slash', originUrl: 'https://example.test/acme/reserved-app.git/' },
    { reason: 'an empty segment', originUrl: 'https://example.test/acme//reserved-app.git' },
    { reason: 'a parent segment', originUrl: 'https://example.test/acme/../reserved-app.git' },
    { reason: 'a query that holds the reserved path', originUrl: 'https://example.test/org/foo?x=/acme/reserved-app.git' },
    { reason: 'a fragment that holds the reserved path', originUrl: 'https://example.test/org/foo#/acme/reserved-app.git' },
    { reason: 'an opaque scheme', originUrl: 'opaque:acme/reserved-app.git' },
    { reason: 'a host without a user in the scp form', originUrl: 'example.test:acme/reserved-app.git' },
    { reason: 'a trailing space', originUrl: 'git@example.test:acme/reserved-app.git ' },
    { reason: 'a trailing tab', originUrl: 'https://example.test/acme/reserved-app.git\t' },
    { reason: 'a leading space', originUrl: ' git@example.test:acme/reserved-app.git' },
    { reason: 'a port that is not a number', originUrl: 'ssh://git@example.test:22x/acme/reserved-app.git' },
    { reason: 'an authority with a space or a bracket', originUrl: 'https://exa[mple.test/acme/reserved-app.git' },
    { reason: 'a scheme the adapter does not know', originUrl: 'ftp://example.test/acme/reserved-app.git' },
    { reason: 'a relative local path', originUrl: '../acme/reserved-app.git' },
    { reason: 'a control character', originUrl: 'https://example.test/acme/reserved-app.git\u0001' },
    { reason: 'a space', originUrl: 'https://example.test/acme/reserved-app.git ' },
    { reason: 'a single segment', originUrl: 'https://example.test/reserved-app.git' },
    { reason: 'an empty origin', originUrl: '' },
  ])('refuses $reason', ({ originUrl }) => {
    expect(isReserved(originUrl)).toBe(false);
  });
});
