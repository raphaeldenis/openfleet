import { describe, expect, it } from 'vitest';
import { maskedToolInput } from './maskedToolInput.js';

/**
 * Every sensitive option `policy/commandSecrets.ts` knows, crossed with every way an argument list can carry its value.
 * The expected output hides the value and keeps the option.
 */

const MASK = '***';

const MYSQL_FAMILY = ['mysql', 'mysqldump', 'mysqladmin', 'mariadb', 'mariadb-dump', 'mariadb-admin'];
const CURL_FAMILY = ['curl', 'wget'];

// Short options of `commandSecrets.ts`: `-p` (mysql family, sshpass), `-a` (redis-cli), `-u` and `-U` (curl, wget).
const SHORT_OPTIONS: { programs: string[]; option: string; value: string; valueMaySitInTheNextArgument: boolean }[] = [
  { programs: MYSQL_FAMILY, option: '-p', value: 'fictif', valueMaySitInTheNextArgument: false },
  { programs: ['sshpass'], option: '-p', value: 'fictif', valueMaySitInTheNextArgument: true },
  { programs: ['redis-cli'], option: '-a', value: 'fictif', valueMaySitInTheNextArgument: true },
  { programs: CURL_FAMILY, option: '-u', value: 'alice:fictif', valueMaySitInTheNextArgument: true },
  { programs: CURL_FAMILY, option: '-U', value: 'alice:fictif', valueMaySitInTheNextArgument: true },
];

// Long options of `commandSecrets.ts`: the user options of curl and wget, and every option named after a secret word (any program).
const CURL_LONG_OPTIONS = ['--user', '--proxy-user'];
const SECRET_NAMED_LONG_OPTIONS = ['--token', '--password', '--passwd', '--passphrase', '--secret', '--api-key', '--apikey', '--authorization', '--auth', '--bearer', '--credential', '--credentials', '--db-password', '--access-token'];
const LONG_OPTIONS: { programs: string[]; option: string; value: string }[] = [
  ...CURL_FAMILY.flatMap((program) => CURL_LONG_OPTIONS.map((option) => ({ programs: [program], option, value: 'alice:fictif' }))),
  ...SECRET_NAMED_LONG_OPTIONS.map((option) => ({ programs: ['deploy'], option, value: 'fictif' })),
];

const FOLLOWERS = [['the value alone', ''], ['the value and words', ' with spaces'], ['the value and a line break', '\nsuite'], ['the value and a carriage return', '\r\nsuite']] as const;

interface Case { name: string; command: string[]; expected: string[] }

const shortOptionCases = SHORT_OPTIONS.flatMap(({ programs, option, value, valueMaySitInTheNextArgument }) => programs.flatMap((program) => {
  const stuck = FOLLOWERS.map(([followerName, follower]): Case => ({
    name: `${program} ${option}<value> with ${followerName}`,
    command: [program, `${option}${value}${follower}`],
    expected: [program, `${option}${MASK}`],
  }));
  const apart = valueMaySitInTheNextArgument ? FOLLOWERS.map(([followerName, follower]): Case => ({
    name: `${program} ${option} then <value> with ${followerName}`,
    command: [program, option, `${value}${follower}`],
    expected: [program, option, MASK],
  })) : [];
  return [...stuck, ...apart];
}));

const longOptionCases = LONG_OPTIONS.flatMap(({ programs, option, value }) => programs.flatMap((program) => FOLLOWERS.flatMap(([followerName, follower]): Case[] => [
  { name: `${program} ${option}=<value> with ${followerName}`, command: [program, `${option}=${value}${follower}`], expected: [program, `${option}=${MASK}`] },
  { name: `${program} ${option} then <value> with ${followerName}`, command: [program, option, `${value}${follower}`], expected: [program, option, MASK] },
])));

describe('the sensitive options of an argument list, whatever follows their value', () => {
  it.each([...shortOptionCases, ...longOptionCases].map((testCase) => [testCase.name, testCase] as const))('hides the value and keeps the option: %s', (_name, { command, expected }) => {
    const masked = maskedToolInput({ command });

    expect(masked).toEqual({ command: expected });
    expect(JSON.stringify(masked)).not.toContain('fictif');
    expect(JSON.stringify(masked)).not.toContain('suite');
  });
});
