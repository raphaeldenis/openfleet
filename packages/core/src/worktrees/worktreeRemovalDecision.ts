import type { WorktreeDecision, WorktreeDecisionReason, WorktreePullRequestState } from '@openfleet/shared';

export interface KnownPullRequest {
  number: number;
  url: string;
  state: WorktreePullRequestState;
  headSha: string;
}

/** What the daemon knows of the pull request of a branch: gh answered with it, gh answered without it, or gh is silent and none was ever seen. */
export type PullRequestKnowledge = { kind: 'known'; pullRequest: KnownPullRequest } | { kind: 'none' } | { kind: 'unknown' };

export type UpstreamState = 'fully_pushed' | 'unpushed_commits' | 'no_upstream' | 'upstream_gone';

export interface WorktreeFacts {
  isMain: boolean;
  isUnderWorktreesRoot: boolean;
  isPrunable: boolean;
  isLocked: boolean;
  isDetached: boolean;
  isStatusUnknown: boolean;
  isDirty: boolean;
  hasInitializedSubmodules: boolean;
  isInUse: boolean;
}

export interface WorktreeRemovalEvidence {
  worktree: WorktreeFacts;
  pullRequest: PullRequestKnowledge;
  pushState: UpstreamState;
  /** How many commits of the worktree HEAD are not in the pull request head; `unknown` when the two cannot be compared. */
  commitsBeyondPullRequest: number | 'unknown';
}

export interface WorktreeRemovalDecision {
  decision: WorktreeDecision;
  reason: WorktreeDecisionReason;
}

const kept = (reason: WorktreeDecisionReason): WorktreeRemovalDecision => ({ decision: 'kept', reason });
const toTriage = (reason: WorktreeDecisionReason): WorktreeRemovalDecision => ({ decision: 'to_triage', reason });
const removable: WorktreeRemovalDecision = { decision: 'removable', reason: 'merged' };

function decisionFromWorktreeState(worktree: WorktreeFacts): WorktreeRemovalDecision | undefined {
  if (worktree.isMain) return kept('main');
  if (!worktree.isUnderWorktreesRoot) return kept('outside_root');
  if (worktree.isPrunable) return kept('missing');
  if (worktree.isLocked) return kept('locked');
  if (worktree.isDetached) return toTriage('detached');
  if (worktree.isStatusUnknown) return toTriage('status_failed');
  if (worktree.isDirty) return toTriage('dirty');
  if (worktree.hasInitializedSubmodules) return toTriage('submodules');
  return undefined;
}

function decisionFromPullRequest(pullRequest: PullRequestKnowledge): WorktreeRemovalDecision | undefined {
  if (pullRequest.kind === 'unknown') return kept('gh-unavailable');
  if (pullRequest.kind === 'none') return toTriage('no-pr');
  if (pullRequest.pullRequest.state === 'OPEN') return kept('pr-open');
  if (pullRequest.pullRequest.state === 'CLOSED') return toTriage('closed-unmerged');
  return undefined;
}

function decisionFromCommits({ pushState, commitsBeyondPullRequest }: WorktreeRemovalEvidence): WorktreeRemovalDecision | undefined {
  if (pushState === 'no_upstream') return toTriage('no_upstream');
  if (pushState === 'unpushed_commits') return toTriage('unpushed_commits');
  const isContainedInPullRequest = commitsBeyondPullRequest === 0;
  if (!isContainedInPullRequest) return toTriage('commits-beyond-pr');
  return undefined;
}

/**
 * Decides whether a linked worktree can be removed: only a merged pull request that contains every commit, a clean tree, an unlocked
 * worktree nobody works in. The first condition that fails gives the decision; a vanished upstream falls back to the pull request head.
 */
export function decideWorktreeRemoval(evidence: WorktreeRemovalEvidence): WorktreeRemovalDecision {
  const fromWorktree = decisionFromWorktreeState(evidence.worktree);
  if (fromWorktree) return fromWorktree;
  const fromPullRequest = decisionFromPullRequest(evidence.pullRequest);
  if (fromPullRequest) return fromPullRequest;
  const fromCommits = decisionFromCommits(evidence);
  if (fromCommits) return fromCommits;
  if (evidence.worktree.isInUse) return kept('in_use');
  return removable;
}
