import type { DatabaseSync } from 'node:sqlite';

/** Keeps the UTC day (`YYYY-MM-DD`) of the last daily line, which never moves back: a restart neither repeats the line within the day nor skips it on a later day. */
export class WorktreeGcDailyRepository {
  constructor(private readonly db: DatabaseSync) {}

  lastReportedDay(): string | undefined {
    const row = this.db.prepare('SELECT reported_on FROM worktree_gc_daily WHERE id = 1').get() as { reported_on: string } | undefined;
    return row?.reported_on;
  }

  /** Advances the day, never back. */
  markReported(day: string): void {
    this.db.prepare(`INSERT INTO worktree_gc_daily (id, reported_on) VALUES (1, ?)
      ON CONFLICT (id) DO UPDATE SET reported_on = excluded.reported_on WHERE excluded.reported_on > worktree_gc_daily.reported_on`).run(day);
  }

  /**
   * Runs `writeLine` and advances the day in one transaction on this connection: the day moves only when the line was stored (`writeLine` answers true),
   * and a throw or a failed commit leaves neither the line nor the day behind. Answers whether both were committed.
   */
  recordDay(day: string, writeLine: () => boolean): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const wasWritten = writeLine();
      if (!wasWritten) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.markReported(day);
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
