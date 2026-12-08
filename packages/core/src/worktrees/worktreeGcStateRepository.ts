import type { DatabaseSync } from 'node:sqlite';
import { WorktreeDecisionReasonSchema, WorktreeDecisionSchema, WorktreePullRequestStateSchema, type WorktreeDecision, type WorktreeDecisionReason, type WorktreePullRequestState } from '@openfleet/shared';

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
  /** The `owner/name` of the origin the pull request was observed on; empty when the origin is not on GitHub. */
  githubRepository: string;
  /** Absent when no pull request was ever seen for the branch. */
  pullRequest?: RecordedPullRequest;
  decision: WorktreeDecision;
  reason: WorktreeDecisionReason;
  decidedAt: string;
}

interface Row {
  worktree_path: string; repo_path: string; branch: string | null; github_repository: string;
  pr_number: number | null; pr_url: string | null; pr_state: WorktreePullRequestState | null; head_ref_oid: string | null; pr_seen_at: string | null;
  decision: WorktreeDecision; reason: WorktreeDecisionReason; decided_at: string;
}

/** The pull request of a row, or none when a column is missing or holds a state this version does not know. */
function pullRequestOf(row: Row): RecordedPullRequest | undefined {
  const state = WorktreePullRequestStateSchema.safeParse(row.pr_state);
  const { pr_number: number, pr_url: url, head_ref_oid: headSha, pr_seen_at: seenAt } = row;
  if (number === null || url === null || headSha === null || seenAt === null || !state.success) return undefined;
  return { number, url, state: state.data, headSha, seenAt };
}

/** A decision or a reason outside the closed lists is not trusted: the worktree reads as kept, never as removable. */
function decisionOf(row: Row): Pick<WorktreeGcRecord, 'decision' | 'reason'> {
  const decision = WorktreeDecisionSchema.safeParse(row.decision);
  const reason = WorktreeDecisionReasonSchema.safeParse(row.reason);
  if (!decision.success || !reason.success) return { decision: 'kept', reason: 'unknown' };
  return { decision: decision.data, reason: reason.data };
}

const toRecord = (row: Row): WorktreeGcRecord => {
  const pullRequest = pullRequestOf(row);
  return { worktreePath: row.worktree_path, repoPath: row.repo_path, branch: row.branch, githubRepository: row.github_repository, ...(pullRequest && { pullRequest }), ...decisionOf(row), decidedAt: row.decided_at };
};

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

  /** How many worktrees of the given repositories hold each decision. A decision outside the closed list reads as kept. */
  countDecisions(repoPaths: string[]): Record<WorktreeDecision, number> {
    const counts: Record<WorktreeDecision, number> = { removable: 0, kept: 0, to_triage: 0 };
    const placeholders = repoPaths.map(() => '?').join(', ');
    const rows = this.db.prepare(`SELECT decision, reason FROM worktree_gc_state WHERE repo_path IN (${placeholders})`).all(...repoPaths) as unknown as Pick<Row, 'decision' | 'reason'>[];
    for (const row of rows) counts[decisionOf(row as Row).decision] += 1;
    return counts;
  }

  save(record: WorktreeGcRecord): void {
    const { pullRequest } = record;
    this.db.prepare(`INSERT INTO worktree_gc_state (worktree_path, repo_path, branch, github_repository, pr_number, pr_url, pr_state, head_ref_oid, pr_seen_at, decision, reason, decided_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (worktree_path) DO UPDATE SET repo_path = excluded.repo_path, branch = excluded.branch, github_repository = excluded.github_repository, pr_number = excluded.pr_number, pr_url = excluded.pr_url, pr_state = excluded.pr_state,
        head_ref_oid = excluded.head_ref_oid, pr_seen_at = excluded.pr_seen_at, decision = excluded.decision, reason = excluded.reason, decided_at = excluded.decided_at`)
      .run(record.worktreePath, record.repoPath, record.branch, record.githubRepository, pullRequest?.number ?? null, pullRequest?.url ?? null, pullRequest?.state ?? null, pullRequest?.headSha ?? null, pullRequest?.seenAt ?? null,
        record.decision, record.reason, record.decidedAt);
  }

  forget(worktreePath: string): void {
    this.db.prepare('DELETE FROM worktree_gc_state WHERE worktree_path = ?').run(worktreePath);
  }
}
