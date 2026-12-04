import type { DatabaseSync } from 'node:sqlite';
import { inTransaction } from '../db/transaction.js';
import { maskedToolInput } from './maskedToolInput.js';

export interface PurgeReport { scanned: number; affected: number; unreadable: number; rewritten: number }

interface StoredInputRow { id: string; tool_input_json: string }
interface RewrittenRow { id: string; maskedJson: string }

const isReadableJson = (json: string): boolean => {
  try {
    JSON.parse(json);
    return true;
  } catch {
    return false;
  }
};

/**
 * Counts the stored approvals whose tool input still holds a secret, and masks them only when `apply` is true.
 * A row whose JSON cannot be read is counted apart and left as it is; the rewrites of a batch succeed or fail together.
 */
export function purgeRawApprovalInputs(db: DatabaseSync, { apply }: { apply: boolean }): PurgeReport {
  const rows = db.prepare('SELECT id, tool_input_json FROM approvals').all() as unknown as StoredInputRow[];
  const readableRows = rows.filter((row) => isReadableJson(row.tool_input_json));
  const maskedJsonOf = (row: StoredInputRow) => JSON.stringify(maskedToolInput(JSON.parse(row.tool_input_json)) ?? null);
  const affectedRows: RewrittenRow[] = readableRows
    .map((row) => ({ id: row.id, maskedJson: maskedJsonOf(row), storedJson: row.tool_input_json }))
    .filter((row) => row.maskedJson !== row.storedJson);
  if (apply) rewriteTogether(db, affectedRows);
  return { scanned: rows.length, affected: affectedRows.length, unreadable: rows.length - readableRows.length, rewritten: apply ? affectedRows.length : 0 };
}

function rewriteTogether(db: DatabaseSync, rows: RewrittenRow[]): void {
  const update = db.prepare('UPDATE approvals SET tool_input_json = ? WHERE id = ?');
  inTransaction(db, 'purge-raw-approval-inputs', () => {
    for (const row of rows) update.run(row.maskedJson, row.id);
  });
}
