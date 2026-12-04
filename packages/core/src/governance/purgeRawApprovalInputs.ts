import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { inTransaction } from '../db/transaction.js';
import { maskedToolInput, MAX_DEPTH } from './maskedToolInput.js';

/** A row holds a secret when masking changes it with room to spare: the depth cut alone never makes a clean row one. */
const DEPTH_WITHOUT_CUT = 1_000;

export interface PurgeReport {
  scanned: number;
  affected: number;
  unreadable: number;
  /** Rewritten rows that held an integer beyond the JavaScript precision: the rewrite rounded it. */
  roundedIntegers: number;
  rewritten: number;
}

interface StoredInputRow { id: string; tool_input_json: string }
interface RowToRewrite { id: string; maskedJson: string; storedJson: string }

const INTEGER_BEYOND_JAVASCRIPT_PRECISION = /[:[,]\s*-?\d{16,}(?![\d.eE])/;

const parsedOrUndefined = (json: string): { value: unknown } | undefined => {
  try {
    return { value: JSON.parse(json) };
  } catch {
    return undefined;
  }
};

/**
 * Counts the stored approvals whose tool input still holds a secret, and masks them only when `apply` is true.
 * A row holds a secret when its masked value differs from its parsed value; a row without secret is never rewritten.
 * A row whose JSON cannot be read is counted apart and left as it is; the rewrites of a batch succeed or fail together.
 */
export function purgeRawApprovalInputs(db: DatabaseSync, { apply }: { apply: boolean }): PurgeReport {
  const rows = db.prepare('SELECT id, tool_input_json FROM approvals').all() as unknown as StoredInputRow[];
  const rowsToRewrite: RowToRewrite[] = [];
  let unreadable = 0;
  for (const row of rows) {
    const parsed = parsedOrUndefined(row.tool_input_json);
    if (parsed === undefined) { unreadable += 1; continue; }
    const holdsSecret = !isDeepStrictEqual(maskedToolInput(parsed.value, { maxDepth: DEPTH_WITHOUT_CUT }), parsed.value);
    const maskedWithDepthLimit = maskedToolInput(parsed.value, { maxDepth: MAX_DEPTH });
    if (holdsSecret) rowsToRewrite.push({ id: row.id, maskedJson: JSON.stringify(maskedWithDepthLimit ?? null), storedJson: row.tool_input_json });
  }
  const roundedIntegers = rowsToRewrite.filter((row) => INTEGER_BEYOND_JAVASCRIPT_PRECISION.test(row.storedJson)).length;
  if (apply) rewriteTogether(db, rowsToRewrite);
  return { scanned: rows.length, affected: rowsToRewrite.length, unreadable, roundedIntegers, rewritten: apply ? rowsToRewrite.length : 0 };
}

function rewriteTogether(db: DatabaseSync, rows: RowToRewrite[]): void {
  const update = db.prepare('UPDATE approvals SET tool_input_json = ? WHERE id = ?');
  inTransaction(db, 'purge-raw-approval-inputs', () => {
    for (const row of rows) update.run(row.maskedJson, row.id);
  });
}
