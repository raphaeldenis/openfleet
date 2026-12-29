import { describe, expect, it } from 'vitest';
import { MASK } from '../../redact.js';
import { maskedLiteralCredentials } from './literalCredentials.js';

const CREDENTIAL_NAMES = [
  'auth', 'oauth', 'authentication', 'authorization', 'authcode', 'authkey', 'sig', 'sign', 'key', 'pass', 'passcode', 'passphrase', 'userpass', 'cred', 'credential', 'session', 'jwt',
  'token', 'secret', 'password', 'passwd', 'pwd', 'apikey', 'appkey', 'accesskey', 'secretkey', 'privatekey', 'masterkey', 'signature', 'cookie', 'ticket', 'sessid', 'sessionid',
  'pat', 'code', 'sas',
];
const READABLE_NAMES = ['author', 'design'];

const alternatingCase = (name: string, upperParity: 0 | 1): string =>
  [...name].map((letter, index) => (index % 2 === upperParity ? letter.toUpperCase() : letter)).join('');

const everyCasing = (name: string): string[] => [name, name.toUpperCase(), alternatingCase(name, 0), alternatingCase(name, 1)];

const commandWithParameter = (name: string): string => `curl https://api.example.test/items?${name}=abc`;

describe('maskedLiteralCredentials', () => {
  it.each(CREDENTIAL_NAMES.flatMap(everyCasing))('masks the URL carrying the parameter %s', (name) => {
    expect(maskedLiteralCredentials(commandWithParameter(name))).toBe(`curl ${MASK}`);
  });

  it.each(READABLE_NAMES.flatMap(everyCasing))('keeps the URL carrying the parameter %s', (name) => {
    const command = commandWithParameter(name);

    expect(maskedLiteralCredentials(command)).toBe(command);
  });
});
