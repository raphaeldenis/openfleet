import type { DatabaseSync } from 'node:sqlite';

/** The restarts the daemon makes of each child, kept to bound them in a sliding window. */
export class ChildRestartLedger {
  constructor(private readonly db: DatabaseSync) {}

  /** Returns the id of the recorded restart, for `remove`. */
  record(sessionId: string, at: string): number {
    const { lastInsertRowid } = this.db.prepare('INSERT INTO child_restarts (session_id, at) VALUES (?, ?)').run(sessionId, at);
    return Number(lastInsertRowid);
  }

  /** Withdraws a restart that did not happen. */
  remove(restartId: number): void {
    this.db.prepare('DELETE FROM child_restarts WHERE rowid = ?').run(restartId);
  }

  /** The restarts of the child recorded at or after `windowStart`. */
  countSince(sessionId: string, windowStart: string): number {
    const { count } = this.db.prepare('SELECT COUNT(*) AS count FROM child_restarts WHERE session_id = ? AND at >= ?').get(sessionId, windowStart) as { count: number };
    return count;
  }
}
