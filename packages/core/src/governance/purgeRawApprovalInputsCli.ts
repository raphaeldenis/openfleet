import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { purgeRawApprovalInputs } from './purgeRawApprovalInputs.js';

const EXIT_OK = 0;
const EXIT_PURGE_FAILED = 1;
const EXIT_INVALID_ARGUMENTS = 2;
const USAGE = 'usage: purge-approval-inputs --home <OPENFLEET_HOME> [--apply]\n  without --apply: dry run, counts the stored approvals that hold a secret and writes nothing\n';
const PURGE_FAILED = 'purge failed, nothing was rewritten: the database refused the batch\n';

/** Opens the database file as it is: no migration runs. */
export function runPurgeRawApprovalInputsCli(args: string[]): { exitCode: number; output: string } {
  const { values } = parseArgs({ args, options: { home: { type: 'string' }, apply: { type: 'boolean' } }, allowPositionals: false });
  const hasNoHome = values.home === undefined || values.home === '';
  if (hasNoHome) return { exitCode: EXIT_INVALID_ARGUMENTS, output: USAGE };
  const databasePath = join(values.home!, 'openfleet.db');
  if (!existsSync(databasePath)) return { exitCode: EXIT_INVALID_ARGUMENTS, output: `openfleet.db not found in ${values.home}\n` };
  const apply = values.apply === true;
  const db = new DatabaseSync(databasePath, { readOnly: !apply });
  try {
    const { scanned, affected, unreadable, roundedIntegers, rewritten } = purgeRawApprovalInputs(db, { apply });
    const outcome = apply ? `${rewritten} rewritten` : 'dry run, nothing written; pass --apply to mask them';
    const unreadableNote = unreadable > 0 ? `, ${unreadable} unreadable (invalid JSON, left as they are)` : '';
    const roundingNote = roundedIntegers > 0 ? `\n${roundedIntegers} of them hold an integer beyond the JavaScript precision that the rewrite rounds` : '';
    return { exitCode: EXIT_OK, output: `${affected} of ${scanned} stored approvals hold a secret${unreadableNote}: ${outcome}${roundingNote}\n` };
  } catch {
    return { exitCode: EXIT_PURGE_FAILED, output: PURGE_FAILED };
  } finally {
    db.close();
  }
}
