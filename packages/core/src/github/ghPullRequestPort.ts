import { z } from 'zod';
import { createGhRunner, parseGhJson, type GhProcessOptions } from './ghProcess.js';
import { requirePullRequestRef, requireRepository, type PullRequestRef } from './pullRequestRef.js';

const JSON_FIELDS = 'state,headRefOid,statusCheckRollup';

export type PullRequestState = 'OPEN' | 'MERGED' | 'CLOSED';
export type CheckOutcome = 'success' | 'failure' | 'pending';

/** What the daemon keeps of a pull request: no check name, no log, only enumerated values and the head sha. */
export interface PullRequestSnapshot {
  state: PullRequestState;
  headSha: string;
  checkOutcomes: CheckOutcome[];
}

export interface GhPullRequestPort {
  snapshotOf(pullRequest: PullRequestRef): Promise<PullRequestSnapshot>;
}

export type GhPullRequestPortOptions = GhProcessOptions;

const SUCCESSFUL_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

const checkRunOutcomeOf = ({ status, conclusion }: { status: string; conclusion: string }): CheckOutcome => {
  if (status !== 'COMPLETED') return 'pending';
  return SUCCESSFUL_CONCLUSIONS.has(conclusion) ? 'success' : 'failure';
};

const statusContextOutcomeOf = (state: string): CheckOutcome => {
  if (state === 'SUCCESS') return 'success';
  const isWaiting = state === 'PENDING' || state === 'EXPECTED';
  return isWaiting ? 'pending' : 'failure';
};

const checkRunSchema = z.object({ __typename: z.literal('CheckRun'), status: z.string(), conclusion: z.string() }).transform(checkRunOutcomeOf);
const statusContextSchema = z.object({ __typename: z.literal('StatusContext'), state: z.string() }).transform(({ state }) => statusContextOutcomeOf(state));

export const pullRequestStateSchema = z.enum(['OPEN', 'MERGED', 'CLOSED']);
export const headShaSchema = z.string().regex(/^[0-9a-f]{40}$/);
export const checkOutcomesSchema = z.array(z.union([checkRunSchema, statusContextSchema]));

const pullRequestSchema = z.object({
  state: pullRequestStateSchema,
  headRefOid: headShaSchema,
  statusCheckRollup: checkOutcomesSchema,
}).transform(({ state, headRefOid, statusCheckRollup }): PullRequestSnapshot => ({ state, headSha: headRefOid, checkOutcomes: statusCheckRollup }));

/** How many pull requests one listing asks for: a pull request older than this is not seen, which keeps its worktree out of any removal. */
export const MAX_LISTED_PULL_REQUESTS = 500;
const LISTED_JSON_FIELDS = 'number,url,state,headRefName,headRefOid,mergedAt,createdAt';

/** What the daemon keeps of a pull request listed for a repository: enough to match a branch and judge a worktree against the head. */
export interface ListedPullRequest {
  number: number;
  url: string;
  state: PullRequestState;
  headBranch: string;
  headSha: string;
  createdAt: string;
}

export interface GhRepositoryPullRequestsPort {
  /** The most recent pull requests of the repository, in any state, in one gh call. */
  listRepoPullRequests(repo: string): Promise<ListedPullRequest[]>;
}

const listedPullRequestsSchema = z.array(z.object({
  number: z.number().int().positive(),
  url: z.string(),
  state: pullRequestStateSchema,
  headRefName: z.string(),
  headRefOid: headShaSchema,
  createdAt: z.string(),
}).transform(({ number, url, state, headRefName, headRefOid, createdAt }): ListedPullRequest => ({ number, url, state, headBranch: headRefName, headSha: headRefOid, createdAt })));

/** Lists the pull requests of a repository through the user's GitHub CLI: one bounded `gh pr list` call, never one call per branch. Failures are typed like the other gh ports. */
export function createGhRepositoryPullRequestsPort(options: GhPullRequestPortOptions = {}): GhRepositoryPullRequestsPort {
  const runGh = createGhRunner(options);

  return {
    async listRepoPullRequests(repo) {
      requireRepository(repo);
      const stdout = await runGh(['pr', 'list', '--repo', repo, '--state', 'all', '--json', LISTED_JSON_FIELDS, '--limit', String(MAX_LISTED_PULL_REQUESTS)]);
      return parseGhJson(stdout, listedPullRequestsSchema);
    },
  };
}

/**
 * Reads a pull request through the user's GitHub CLI (`execFile`, fixed argument list, never a shell; see ghProcess.ts).
 *
 * - Failures are typed: gh_unavailable (missing binary), gh_not_authenticated (exit code 4), gh_timeout, gh_bad_output (anything else).
 */
export function createGhPullRequestPort(options: GhPullRequestPortOptions = {}): GhPullRequestPort {
  const runGh = createGhRunner(options);

  return {
    async snapshotOf(pullRequest) {
      const { repo, number } = requirePullRequestRef(pullRequest);
      const stdout = await runGh(['pr', 'view', String(number), '--repo', repo, '--json', JSON_FIELDS]);
      return parseGhJson(stdout, pullRequestSchema);
    },
  };
}
