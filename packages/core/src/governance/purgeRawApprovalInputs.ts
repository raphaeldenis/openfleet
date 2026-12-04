import type { DatabaseSync } from 'node:sqlite';
import { maskedToolInput } from './maskedToolInput.js';

export interface PurgeReport { scanned: number; affected: number; rewritten: number }

interface StoredInputRow { id: string; tool_input_json: string }

/** Counts the stored approvals whose tool input still holds a secret, and masks them only when `apply` is true. */
export function purgeRawApprovalInputs(db: DatabaseSync, { apply }: { apply: boolean }): PurgeReport {
  const rows = db.prepare('SELECT id, tool_input_json FROM approvals').all() as unknown as StoredInputRow[];
  const maskedJsonOf = (row: StoredInputRow) => JSON.stringify(maskedToolInput(JSON.parse(row.tool_input_json)) ?? null);
  const affectedRows = rows
    .map((row) => ({ id: row.id, maskedJson: maskedJsonOf(row), storedJson: row.tool_input_json }))
    .filter((row) => row.maskedJson !== row.storedJson);
  if (apply) {
    const update = db.prepare('UPDATE approvals SET tool_input_json = ? WHERE id = ?');
    for (const row of affectedRows) update.run(row.maskedJson, row.id);
  }
  return { scanned: rows.length, affected: affectedRows.length, rewritten: apply ? affectedRows.length : 0 };
}
