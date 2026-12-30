import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.js';
import { syntheticToken, tokenPrefixOf } from '../syntheticTokens.js';
import { SqliteDenialJournal } from './sqliteDenialJournal.js';

let db: DatabaseSync;
beforeEach(() => { db = openDatabase(':memory:'); });
afterEach(() => { db.close(); });

const storedExcerptOf = (command: string): string => {
  const journal = new SqliteDenialJournal({ db, clock: () => '2026-01-01T00:00:00.000Z' });
  journal.record({
    sessionId: 'session-1', managerId: 'manager-1', profile: 'dev', harness: 'fake', ruleId: 'some-rule',
    decisionSource: 'policy', outcome: 'denied', toolName: 'Bash', command, actor: 'session',
  });
  return journal.list({ limit: 1 }).items[0]!.commandExcerpt;
};

const commandOfLength = (length: number): string => 'ls -a '.repeat(length).slice(0, length);

const fragmentsOf = (text: string, { length }: { length: number }): string[] =>
  Array.from({ length: text.length - length + 1 }, (_, start) => text.slice(start, start + length));

describe('the excerpt of a refused command', () => {
  it('stores a command of 200 characters unchanged', () => {
    const command = commandOfLength(200);

    expect(storedExcerptOf(command)).toBe(command);
  });

  it('marks a command of 201 characters as cut, within 200 characters', () => {
    const command = commandOfLength(201);

    expect(storedExcerptOf(command)).toBe(`${command.slice(0, 199)}…`);
  });

  it('stores a command of 200 code points unchanged when it holds a character of two UTF-16 units', () => {
    const command = `${'x'.repeat(198)}😀z`;

    expect(storedExcerptOf(command)).toBe(command);
  });

  it('cuts a longer command after 199 code points, without splitting a character', () => {
    const command = `${'x'.repeat(198)}😀zz`;

    expect(storedExcerptOf(command)).toBe(`${'x'.repeat(198)}😀…`);
  });

  it('masks a secret that straddles the cut before cutting', () => {
    const secret = syntheticToken({ shape: 'anthropic', bodyLength: 36 });
    const command = `${commandOfLength(179)} ${secret} && ${commandOfLength(60)}`;

    const excerpt = storedExcerptOf(command);

    expect(excerpt).not.toContain(secret.slice(0, 12));
    const secretBody = secret.slice(tokenPrefixOf('anthropic').length);
    const storedFragments = fragmentsOf(secretBody, { length: 6 }).filter((fragment) => excerpt.includes(fragment));
    expect(storedFragments).toEqual([]);
    expect(excerpt).toHaveLength(200);
  });
});
