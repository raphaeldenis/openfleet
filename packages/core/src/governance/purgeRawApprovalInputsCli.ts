import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { purgeRawApprovalInputs } from './purgeRawApprovalInputs.js';

const EXIT_OK = 0;
const EXIT_PURGE_FAILED = 1;
const EXIT_INVALID_ARGUMENTS = 2;
const USAGE = 'usage: purge-approval-inputs --home <OPENFLEET_HOME> [--apply]\n  without --apply: dry run, counts the stored approvals that hold a secret; no row is modified\n';
const PURGE_FAILED = 'purge failed, nothing was rewritten: the database refused the batch\n';

const NOT_A_DATABASE = 'openfleet.db is not a SQLite database the purge can open\n';

const parsedArguments = (args: string[]): { home: string; apply: boolean } | undefined => {
  try {
    const { values } = parseArgs({ args, options: { home: { type: 'string' }, apply: { type: 'boolean' } }, allowPositionals: false });
    const hasNoHome = values.home === undefined || values.home === '';
    return hasNoHome ? undefined : { home: values.home!, apply: values.apply === true };
  } catch {
    return undefined;
  }
};

/** Opens the database file as it is (no migration runs), or returns undefined when SQLite refuses it: the first read is what tells. */
const openedOrUndefined = ({ databasePath, apply }: { databasePath: string; apply: boolean }): DatabaseSync | undefined => {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(databasePath, { readOnly: !apply });
    db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
    return db;
  } catch {
    db?.close();
    return undefined;
  }
};

export function runPurgeRawApprovalInputsCli(args: string[]): { exitCode: number; output: string } {
  const parsed = parsedArguments(args);
  if (parsed === undefined) return { exitCode: EXIT_INVALID_ARGUMENTS, output: USAGE };
  const { home, apply } = parsed;
  const databasePath = join(home, 'openfleet.db');
  if (!existsSync(databasePath)) return { exitCode: EXIT_INVALID_ARGUMENTS, output: 'openfleet.db not found in the given home\n' };
  const db = openedOrUndefined({ databasePath, apply });
  if (db === undefined) return { exitCode: EXIT_INVALID_ARGUMENTS, output: NOT_A_DATABASE };
  try {
    const { scanned, affected, unreadable, roundedIntegers, tooDeep, rewritten } = purgeRawApprovalInputs(db, { apply });
    const outcome = apply ? `${rewritten} rewritten` : 'dry run, no row is modified; pass --apply to mask them';
    const unreadableNote = unreadable > 0 ? `, ${unreadable} unreadable (invalid JSON, left as they are)` : '';
    const tooDeepNote = tooDeep > 0 ? `, ${tooDeep} too deep to inspect (left as they are)` : '';
    const roundingNote = roundedIntegers > 0 ? `\n${roundedIntegers} of them hold an integer beyond the JavaScript precision that the rewrite rounds` : '';
    return { exitCode: EXIT_OK, output: `${affected} of ${scanned} stored approvals hold a secret${unreadableNote}${tooDeepNote}: ${outcome}${roundingNote}\n` };
  } catch {
    return { exitCode: EXIT_PURGE_FAILED, output: PURGE_FAILED };
  } finally {
    db.close();
  }
}
