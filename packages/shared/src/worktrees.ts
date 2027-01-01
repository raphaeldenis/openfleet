import * as z from 'zod';

export const POST_CREATE_HOOK_FAILURE_REASONS = ['timeout', 'exit_nonzero', 'not_executable', 'not_found', 'unsafe_permissions', 'spawn_failed'] as const;
export type PostCreateHookFailureReason = (typeof POST_CREATE_HOOK_FAILURE_REASONS)[number];

export interface PostCreateHookWarning {
  type: 'post_create_hook_failed';
  reason: PostCreateHookFailureReason;
  exitCode?: number;
  /** The redacted tail of the script's stdout and stderr. */
  outputTail?: string;
}

/** The repository configures a git hooks directory (`core.hooksPath`) that the new worktree could not receive: git runs no hook there, so a push is not checked. */
export interface HooksPathMissingWarning {
  type: 'hooks_path_missing';
  /** The relative `core.hooksPath` of the repository. */
  hooksPath: string;
}

/** The project shares its repository with a team and the new worktree could not receive the fleet's overlay directory: the fleet's tooling has no place to live there. */
export interface OverlayUnavailableWarning {
  type: 'overlay_unavailable';
}

/** What went wrong after a worktree was created; the worktree itself exists whatever the warning says. */
export type WorktreeWarning = PostCreateHookWarning | HooksPathMissingWarning | OverlayUnavailableWarning;

/** Why a worktree cannot be removed; `in_use` is answered as `directory_in_use`, every other reason as `constraint_violation` with `detail.reason`. */
export const WORKTREE_REFUSAL_REASONS = ['main', 'detached', 'locked', 'dirty', 'in_use', 'outside_root', 'submodules', 'status_failed', 'missing', 'removal_refused'] as const;
export type WorktreeRefusalReason = (typeof WORKTREE_REFUSAL_REASONS)[number];

/** The state of the pull request of a worktree branch, as the daemon last saw it. */
export const WORKTREE_PULL_REQUEST_STATES = ['OPEN', 'MERGED', 'CLOSED'] as const;
export const WorktreePullRequestStateSchema = z.enum(WORKTREE_PULL_REQUEST_STATES);
export type WorktreePullRequestState = z.infer<typeof WorktreePullRequestStateSchema>;

/** `removable`: the pull request is merged and nothing is lost. `kept`: stays, nothing to look at. `to_triage`: stays, a human should look. */
export const WORKTREE_DECISIONS = ['removable', 'kept', 'to_triage'] as const;
export const WorktreeDecisionSchema = z.enum(WORKTREE_DECISIONS);
export type WorktreeDecision = z.infer<typeof WorktreeDecisionSchema>;

/** Why the daemon decided as it did; a closed list, never a path or a message. */
export const WORKTREE_DECISION_REASONS = [
  'merged', 'main', 'outside_root', 'missing', 'locked', 'detached', 'dirty', 'status_failed', 'submodules', 'pr-open', 'closed-unmerged', 'no-pr', 'gh-unavailable',
  'no_upstream', 'unpushed_commits', 'commits-beyond-pr', 'in_use', 'removal_refused', 'project_unverified', 'unknown',
] as const;
export const WorktreeDecisionReasonSchema = z.enum(WORKTREE_DECISION_REASONS);
export type WorktreeDecisionReason = z.infer<typeof WorktreeDecisionReasonSchema>;

export interface WorktreeEntry {
  repoPath: string;
  path: string;
  /** Null for a detached HEAD. */
  branch: string | null;
  head: string;
  isMain: boolean;
  isDetached: boolean;
  isLocked: boolean;
  /** git still lists the worktree but finds none in its directory: the directory is gone, or it has lost its `.git` file. */
  isPrunable: boolean;
  isDirty: boolean;
  isInUse: boolean;
  inUseBySessionId?: string;
  isUnderWorktreesRoot: boolean;
  /** Present on the entry of a folder that cannot be reached for now, whose state is therefore unknown. */
  isUnreachable?: true;
  removable: boolean;
  notRemovableReason?: WorktreeRefusalReason;
  /** The last known state of the branch's pull request; null before the first pass, or when the branch has none. */
  prState?: WorktreePullRequestState | null;
  /** The daemon's last decision on removing the worktree after its pull request; null before the first pass. */
  decision?: WorktreeDecision | null;
  reason?: WorktreeDecisionReason | null;
}

export interface WorktreeList {
  items: WorktreeEntry[];
  total: number;
}

/** Why a linked worktree is, or is not, proposed for removal; `fully_pushed` is the only reason that makes it eligible. */
export const STALE_WORKTREE_PUSH_REASONS = ['fully_pushed', 'unpushed_commits', 'no_upstream'] as const;
export type StaleWorktreeReason = (typeof STALE_WORKTREE_PUSH_REASONS)[number] | WorktreeRefusalReason | 'project_unverified';

/** `proposed`: eligible, dry run. `removed`: eligible and removed. `kept`: not removed (not eligible, or git refused at the last moment). */
export type StaleWorktreeOutcome = 'proposed' | 'removed' | 'kept';

export interface StaleWorktreeItem {
  repoPath: string;
  path: string;
  branch: string | null;
  reason: StaleWorktreeReason;
  eligible: boolean;
  outcome: StaleWorktreeOutcome;
}

export interface StaleWorktreeCleanup {
  /** False for a dry run: nothing was removed. */
  applied: boolean;
  items: StaleWorktreeItem[];
  removed: RemovedWorktree[];
}

export interface RemovedWorktree {
  removed: string;
  /** The branch is kept: removing a worktree never deletes it. */
  branch: string | null;
  /** Ignored files (node_modules, .env, build output) are deleted with the worktree; absent when git could not count them. */
  ignoredFileCount?: number;
}
