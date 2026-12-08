import { describe, expect, it } from 'vitest';
import { decideWorktreeRemoval, type WorktreeRemovalEvidence } from './worktreeRemovalDecision.js';

const mergedPullRequest = { number: 7, url: 'https://github.com/acme/widgets/pull/7', state: 'MERGED' as const, headSha: 'a'.repeat(40) };

/** A clean, pushed, unlocked linked worktree under the root whose pull request is merged and contains it. */
const removableEvidence = (): WorktreeRemovalEvidence => ({
  worktree: {
    isMain: false, isUnderWorktreesRoot: true, isPrunable: false, isLocked: false, isDetached: false, isStatusUnknown: false, isDirty: false,
    hasInitializedSubmodules: false, isInUse: false,
  },
  pullRequest: { kind: 'known', pullRequest: mergedPullRequest },
  pushState: 'fully_pushed',
  commitsBeyondPullRequest: 0,
});

const decisionWith = (change: (evidence: WorktreeRemovalEvidence) => void) => {
  const evidence = removableEvidence();
  change(evidence);
  return decideWorktreeRemoval(evidence);
};

describe('decideWorktreeRemoval', () => {
  it('marks a clean, pushed, unlocked worktree whose pull request is merged and contains it as removable', () => {
    expect(decideWorktreeRemoval(removableEvidence())).toEqual({ decision: 'removable', reason: 'merged' });
  });

  it('keeps the main checkout and a worktree outside the root, whatever else is true', () => {
    expect(decisionWith((e) => { e.worktree.isMain = true; })).toEqual({ decision: 'kept', reason: 'main' });
    expect(decisionWith((e) => { e.worktree.isUnderWorktreesRoot = false; })).toEqual({ decision: 'kept', reason: 'outside_root' });
  });

  it('keeps a locked worktree, ahead of every other condition', () => {
    expect(decisionWith((e) => { e.worktree.isLocked = true; e.worktree.isDirty = true; })).toEqual({ decision: 'kept', reason: 'locked' });
  });

  it('keeps a worktree whose directory is gone', () => {
    expect(decisionWith((e) => { e.worktree.isPrunable = true; })).toEqual({ decision: 'kept', reason: 'missing' });
  });

  it('sends to triage a detached HEAD, a dirty tree, an unreadable status and initialized submodules', () => {
    expect(decisionWith((e) => { e.worktree.isDetached = true; })).toEqual({ decision: 'to_triage', reason: 'detached' });
    expect(decisionWith((e) => { e.worktree.isDirty = true; })).toEqual({ decision: 'to_triage', reason: 'dirty' });
    expect(decisionWith((e) => { e.worktree.isDirty = true; e.worktree.isStatusUnknown = true; })).toEqual({ decision: 'to_triage', reason: 'status_failed' });
    expect(decisionWith((e) => { e.worktree.hasInitializedSubmodules = true; })).toEqual({ decision: 'to_triage', reason: 'submodules' });
  });

  it('keeps a worktree whose pull request is still open', () => {
    expect(decisionWith((e) => { e.pullRequest = { kind: 'known', pullRequest: { ...mergedPullRequest, state: 'OPEN' } }; })).toEqual({ decision: 'kept', reason: 'pr-open' });
  });

  it('never makes removable a pull request closed without merge', () => {
    expect(decisionWith((e) => { e.pullRequest = { kind: 'known', pullRequest: { ...mergedPullRequest, state: 'CLOSED' } }; })).toEqual({ decision: 'to_triage', reason: 'closed-unmerged' });
  });

  it('sends to triage a branch that gh answered has no pull request', () => {
    expect(decisionWith((e) => { e.pullRequest = { kind: 'none' }; })).toEqual({ decision: 'to_triage', reason: 'no-pr' });
  });

  it('keeps a worktree whose pull request was never seen while gh is silent', () => {
    expect(decisionWith((e) => { e.pullRequest = { kind: 'unknown' }; })).toEqual({ decision: 'kept', reason: 'gh-unavailable' });
  });

  it('sends to triage a branch without upstream or with unpushed commits', () => {
    expect(decisionWith((e) => { e.pushState = 'no_upstream'; })).toEqual({ decision: 'to_triage', reason: 'no_upstream' });
    expect(decisionWith((e) => { e.pushState = 'unpushed_commits'; })).toEqual({ decision: 'to_triage', reason: 'unpushed_commits' });
  });

  it('falls back to the pull request head when the upstream vanished after the merge', () => {
    expect(decisionWith((e) => { e.pushState = 'upstream_gone'; })).toEqual({ decision: 'removable', reason: 'merged' });
    expect(decisionWith((e) => { e.pushState = 'upstream_gone'; e.commitsBeyondPullRequest = 2; })).toEqual({ decision: 'to_triage', reason: 'commits-beyond-pr' });
  });

  it('sends to triage a commit beyond the pull request head, and one that cannot be compared', () => {
    expect(decisionWith((e) => { e.commitsBeyondPullRequest = 1; })).toEqual({ decision: 'to_triage', reason: 'commits-beyond-pr' });
    expect(decisionWith((e) => { e.commitsBeyondPullRequest = 'unknown'; })).toEqual({ decision: 'to_triage', reason: 'commits-beyond-pr' });
  });

  it('keeps a worktree a live session or a process works in', () => {
    expect(decisionWith((e) => { e.worktree.isInUse = true; })).toEqual({ decision: 'kept', reason: 'in_use' });
  });
});
