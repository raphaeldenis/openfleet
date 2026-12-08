import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.js';
import { WorktreeGcDailyRepository } from './worktreeGcDailyRepository.js';

const downMigration = new URL('../db/migrations-down/079_worktree_gc_daily.down.sql', import.meta.url);

describe('the day of the last worktree-gc daily line', () => {
  it('is unknown until a line is written, then the last day written, overwritten by a later one', () => {
    const repository = new WorktreeGcDailyRepository(openDatabase(':memory:'));
    expect(repository.lastReportedDay()).toBeUndefined();

    repository.markReported('2026-12-08');
    repository.markReported('2026-12-09');

    expect(repository.lastReportedDay()).toBe('2026-12-09');
  });

  it('is removed by the down migration', () => {
    const db = openDatabase(':memory:');

    db.exec(readFileSync(downMigration, 'utf8'));

    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'worktree_gc_daily'").get()).toBeUndefined();
  });
});
