import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { inTransaction } from '../db/transaction.js';
import { maskedToolInput } from './maskedToolInput.js';

/** A row nested deeper than this is not inspected: the depth cut of the masking alone would make a clean row look like one with a secret. */
const DEPTH_INSPECTED = 256;

export interface PurgeReport {
  scanned: number;
  affected: number;
  unreadable: number;
  /** Rewritten rows that held an integer beyond the JavaScript precision: the rewrite rounded it. */
  roundedIntegers: number;
  /** Rows nested too deep to be inspected: counted apart and left as they are. */
  tooDeep: number;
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

const isContainer = (value: unknown): value is object => typeof value === 'object' && value !== null;

/** Walks the value without recursion, so a very deep one cannot exhaust the stack. */
function isNestedDeeperThan(limit: number, value: unknown): boolean {
  const pending: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (!isContainer(next.value)) continue;
    if (next.depth >= limit) return true;
    for (const child of Object.values(next.value)) pending.push({ value: child, depth: next.depth + 1 });
  }
  return false;
}

type Verdict = 'holds a secret' | 'clean' | 'too deep to inspect';

function verdictOf(value: unknown): Verdict {
  if (isNestedDeeperThan(DEPTH_INSPECTED, value)) return 'too deep to inspect';
  try {
    return isDeepStrictEqual(maskedToolInput(value, { maxDepth: DEPTH_INSPECTED }), value) ? 'clean' : 'holds a secret';
  } catch {
    return 'too deep to inspect';
  }
}

/**
 * Counts the stored approvals whose tool input still holds a secret, and masks them only when `apply` is true.
 * A row holds a secret when its masked value differs from its parsed value; a row without secret is never rewritten.
 * A row whose JSON cannot be read, or that is nested too deep to inspect, is counted apart and left as it is; the rewrites of a batch succeed or fail together.
 */
export function purgeRawApprovalInputs(db: DatabaseSync, { apply }: { apply: boolean }): PurgeReport {
  const rows = db.prepare('SELECT id, tool_input_json FROM approvals').all() as unknown as StoredInputRow[];
  const rowsToRewrite: RowToRewrite[] = [];
  let unreadable = 0;
  let tooDeep = 0;
  for (const row of rows) {
    const parsed = parsedOrUndefined(row.tool_input_json);
    if (parsed === undefined) { unreadable += 1; continue; }
    const verdict = verdictOf(parsed.value);
    if (verdict === 'too deep to inspect') tooDeep += 1;
    if (verdict === 'holds a secret') rowsToRewrite.push({ id: row.id, maskedJson: JSON.stringify(maskedToolInput(parsed.value) ?? null), storedJson: row.tool_input_json });
  }
  const roundedIntegers = rowsToRewrite.filter((row) => INTEGER_BEYOND_JAVASCRIPT_PRECISION.test(row.storedJson)).length;
  if (apply) rewriteTogether(db, rowsToRewrite);
  return { scanned: rows.length, affected: rowsToRewrite.length, unreadable, roundedIntegers, tooDeep, rewritten: apply ? rowsToRewrite.length : 0 };
}

function rewriteTogether(db: DatabaseSync, rows: RowToRewrite[]): void {
  const update = db.prepare('UPDATE approvals SET tool_input_json = ? WHERE id = ?');
  inTransaction(db, 'purge-raw-approval-inputs', () => {
    for (const row of rows) update.run(row.maskedJson, row.id);
  });
}
