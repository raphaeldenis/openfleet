import type { DatabaseSync } from 'node:sqlite';

/** Keeps the calendar day (`YYYY-MM-DD`) of the last daily line, so a restart neither repeats it within the day nor skips it past midnight. */
export class WorktreeGcDailyRepository {
  constructor(private readonly db: DatabaseSync) {}

  lastReportedDay(): string | undefined {
    const row = this.db.prepare('SELECT reported_on FROM worktree_gc_daily WHERE id = 1').get() as { reported_on: string } | undefined;
    return row?.reported_on;
  }

  markReported(day: string): void {
    this.db.prepare('INSERT INTO worktree_gc_daily (id, reported_on) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET reported_on = excluded.reported_on').run(day);
  }
}
