import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { purgeRawApprovalInputs } from './purgeRawApprovalInputs.js';

const EXIT_OK = 0;
const EXIT_INVALID_ARGUMENTS = 2;
const USAGE = 'usage: purge-approval-inputs --home <OPENFLEET_HOME> [--apply]\n  without --apply: dry run, counts the stored approvals that hold a secret and writes nothing\n';

/** Opens the database file as it is: no migration runs. */
export function runPurgeRawApprovalInputsCli(args: string[]): { exitCode: number; output: string } {
  const { values } = parseArgs({ args, options: { home: { type: 'string' }, apply: { type: 'boolean' } }, allowPositionals: false });
  if (values.home === undefined) return { exitCode: EXIT_INVALID_ARGUMENTS, output: USAGE };
  const db = new DatabaseSync(join(values.home, 'openfleet.db'));
  try {
    const apply = values.apply === true;
    const { scanned, affected, rewritten } = purgeRawApprovalInputs(db, { apply });
    const outcome = apply ? `${rewritten} rewritten` : 'dry run, nothing written; pass --apply to mask them';
    return { exitCode: EXIT_OK, output: `${affected} of ${scanned} stored approvals hold a secret: ${outcome}\n` };
  } finally {
    db.close();
  }
}
