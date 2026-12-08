import type { DatabaseSync } from 'node:sqlite';
import type { WorktreeDecision, WorktreeDecisionReason, WorktreePullRequestState } from '@openfleet/shared';

export interface RecordedPullRequest {
  number: number;
  url: string;
  state: WorktreePullRequestState;
  headSha: string;
  seenAt: string;
}

/** The last known pull request of a linked worktree and the last decision taken on it. */
export interface WorktreeGcRecord {
  worktreePath: string;
  repoPath: string;
  branch: string | null;
  /** Absent when no pull request was ever seen for the branch. */
  pullRequest?: RecordedPullRequest;
  decision: WorktreeDecision;
  reason: WorktreeDecisionReason;
  decidedAt: string;
}

interface Row {
  worktree_path: string; repo_path: string; branch: string | null;
  pr_number: number | null; pr_url: string | null; pr_state: WorktreePullRequestState | null; head_ref_oid: string | null; pr_seen_at: string | null;
  decision: WorktreeDecision; reason: WorktreeDecisionReason; decided_at: string;
}

const hasPullRequest = (row: Row): row is Row & { pr_number: number; pr_url: string; pr_state: WorktreePullRequestState; head_ref_oid: string; pr_seen_at: string } =>
  row.pr_number !== null && row.pr_url !== null && row.pr_state !== null && row.head_ref_oid !== null && row.pr_seen_at !== null;

const toRecord = (row: Row): WorktreeGcRecord => ({
  worktreePath: row.worktree_path, repoPath: row.repo_path, branch: row.branch,
  ...(hasPullRequest(row) && { pullRequest: { number: row.pr_number, url: row.pr_url, state: row.pr_state, headSha: row.head_ref_oid, seenAt: row.pr_seen_at } }),
  decision: row.decision, reason: row.reason, decidedAt: row.decided_at,
});

/** Keeps, per linked worktree, the last known state of its pull request and the last removal decision: the single source the inventory reads and a later pass resumes from. */
export class WorktreeGcStateRepository {
  constructor(private readonly db: DatabaseSync) {}

  get(worktreePath: string): WorktreeGcRecord | undefined {
    const row = this.db.prepare('SELECT * FROM worktree_gc_state WHERE worktree_path = ?').get(worktreePath) as Row | undefined;
    return row ? toRecord(row) : undefined;
  }

  listOfRepository(repoPath: string): WorktreeGcRecord[] {
    return (this.db.prepare('SELECT * FROM worktree_gc_state WHERE repo_path = ? ORDER BY worktree_path').all(repoPath) as unknown as Row[]).map(toRecord);
  }

  save(record: WorktreeGcRecord): void {
    const { pullRequest } = record;
    this.db.prepare(`INSERT INTO worktree_gc_state (worktree_path, repo_path, branch, pr_number, pr_url, pr_state, head_ref_oid, pr_seen_at, decision, reason, decided_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (worktree_path) DO UPDATE SET repo_path = excluded.repo_path, branch = excluded.branch, pr_number = excluded.pr_number, pr_url = excluded.pr_url, pr_state = excluded.pr_state,
        head_ref_oid = excluded.head_ref_oid, pr_seen_at = excluded.pr_seen_at, decision = excluded.decision, reason = excluded.reason, decided_at = excluded.decided_at`)
      .run(record.worktreePath, record.repoPath, record.branch, pullRequest?.number ?? null, pullRequest?.url ?? null, pullRequest?.state ?? null, pullRequest?.headSha ?? null, pullRequest?.seenAt ?? null,
        record.decision, record.reason, record.decidedAt);
  }

  forget(worktreePath: string): void {
    this.db.prepare('DELETE FROM worktree_gc_state WHERE worktree_path = ?').run(worktreePath);
  }
}
