import { WorktreeDecisionReasonSchema, WorktreeDecisionSchema, WorktreePullRequestStateSchema } from '@openfleet/shared';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.js';
import { WorktreeGcStateRepository } from './worktreeGcStateRepository.js';

const insertRaw = (db: ReturnType<typeof openDatabase>, reason: string): void => {
  db.prepare("INSERT INTO worktree_gc_state (worktree_path, repo_path, branch, github_repository, decision, reason, decided_at) VALUES ('/w', '/r', 'b', 'acme/widgets', 'removable', ?, 'now')").run(reason);
};

describe('the closed lists of the worktree decision', () => {
  it('are validated at run time by schemas inferred from the lists', () => {
    expect(WorktreeDecisionSchema.safeParse('removable').success).toBe(true);
    expect(WorktreeDecisionSchema.safeParse('delete-everything').success).toBe(false);
    expect(WorktreeDecisionReasonSchema.safeParse('closed-unmerged').success).toBe(true);
    expect(WorktreeDecisionReasonSchema.safeParse('whatever').success).toBe(false);
    expect(WorktreePullRequestStateSchema.safeParse('MERGED').success).toBe(true);
    expect(WorktreePullRequestStateSchema.safeParse('merged').success).toBe(false);
  });
});

describe('the worktree gc state read from storage', () => {
  it('reads a stored decision with a known reason as written', () => {
    const db = openDatabase(':memory:');
    insertRaw(db, 'merged');

    expect(new WorktreeGcStateRepository(db).get('/w')).toMatchObject({ decision: 'removable', reason: 'merged' });
  });

  it('falls back to kept with the reason unknown when the stored reason is not in the closed list, so it never reads as removable', () => {
    const db = openDatabase(':memory:');
    insertRaw(db, 'a reason written by some other version');

    expect(new WorktreeGcStateRepository(db).get('/w')).toMatchObject({ decision: 'kept', reason: 'unknown' });
  });
});
