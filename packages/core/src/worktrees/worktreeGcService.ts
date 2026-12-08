import { realpathSync } from 'node:fs';
import { basename, sep } from 'node:path';
import { OpenFleetError, type WorktreeDecision } from '@openfleet/shared';
import type { GhRepositoryPullRequestsPort, ListedPullRequest } from '../github/ghPullRequestPort.js';
import { commitsBeyondOf, upstreamStateOf, type RepoWorktree, type UpstreamState } from '../git/worktreeInventory.js';
import { run } from '../git/worktrees.js';
import { log } from '../logger.js';
import type { ProjectRepository } from '../projects/projectRepository.js';
import { decideWorktreeRemoval, type KnownPullRequest, type PullRequestKnowledge } from './worktreeRemovalDecision.js';
import type { RecordedPullRequest, WorktreeGcRecord, WorktreeGcStateRepository } from './worktreeGcStateRepository.js';
import type { WorktreeService } from './worktreeService.js';

export const DEFAULT_WORKTREE_GC_INTERVAL_MS = 10 * 60 * 1000;
const PRUNE_TIMEOUT_MS = 30_000;

export interface WorktreeGcPassSummary {
  repoName: string;
  mode: 'report' | 'remove';
  removable: number;
  kept: number;
  toTriage: number;
  removed: number;
}

/** The journal line of a pass: counts and a repository name only, never a path or a branch. */
export const worktreeGcLineOf = ({ repoName, mode, removable, kept, toTriage, removed }: WorktreeGcPassSummary): string =>
  `worktree-gc repo=${repoName} mode=${mode} removable=${removable} kept=${kept} to_triage=${toTriage} removed=${removed}`;

export interface WorktreeGcDeps {
  projects: Pick<ProjectRepository, 'get' | 'list'>;
  worktrees: Pick<WorktreeService, 'repositoriesOf' | 'listWorktreesOf' | 'liveSessionIn' | 'removeFromRepository'>;
  state: WorktreeGcStateRepository;
  gh: GhRepositoryPullRequestsPort;
  /** The `owner/name` of the repository's GitHub origin; undefined when it has none. */
  githubRepositoryOf: (repoPath: string) => Promise<string | undefined>;
  /** The working directory of every process; undefined when it cannot be read, which keeps every worktree. */
  processCwds: () => Promise<string[] | undefined>;
  worktreesRoot: string;
  env?: NodeJS.ProcessEnv;
  clock: () => string;
  intervalMs?: number;
  /** Told once per pass that changed a count or removed a worktree. */
  announce?: (summary: WorktreeGcPassSummary) => void;
  /** Runs once the decisions of a pass are taken, right before one worktree is considered for removal: lets a test change the world in that window. */
  beforeRemoval?: (worktreePath: string) => void;
}

type GhListing = { kind: 'listed'; pullRequests: ListedPullRequest[] } | { kind: 'silent' };

const realPathOrSelf = (path: string): string => {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
};

const isSameOrInside = (candidate: string, directory: string): boolean => candidate === directory || candidate.startsWith(`${directory}${sep}`);

const mostRecentFirst = (a: ListedPullRequest, b: ListedPullRequest): number => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : b.number - a.number);

const knownOf = ({ number, url, state, headSha }: { number: number; url: string; state: KnownPullRequest['state']; headSha: string }): KnownPullRequest => ({ number, url, state, headSha });

const countsOf = (records: Pick<WorktreeGcRecord, 'decision'>[]): Record<WorktreeDecision, number> => {
  const counts: Record<WorktreeDecision, number> = { removable: 0, kept: 0, to_triage: 0 };
  for (const { decision } of records) counts[decision] += 1;
  return counts;
};

/**
 * Decides, for the linked worktrees under the worktrees root, which are removable once their pull request is merged, and writes the decision
 * with the last known pull request state. The removal itself only runs while the project setting is on, and every condition is judged again
 * right before git is asked to remove (without force). One pass at a time per repository.
 */
export class WorktreeGcService {
  private readonly passesInFlight = new Map<string, Promise<void>>();
  private readonly lastGhFailureCodeOf = new Map<string, string>();
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: WorktreeGcDeps) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.runAllProjects(), this.deps.intervalMs ?? DEFAULT_WORKTREE_GC_INTERVAL_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await Promise.allSettled([...this.passesInFlight.values()]);
  }

  async runAllProjects(): Promise<void> {
    for (const { id } of this.deps.projects.list()) {
      try {
        await this.runPassForProject(id);
      } catch (error) {
        log('error', 'worktree-gc: a pass failed', error);
      }
    }
  }

  async runPassForProject(projectId: string): Promise<void> {
    for (const repoPath of await this.deps.worktrees.repositoriesOf(projectId)) {
      await this.passOfRepository({ projectId, repoPath });
    }
  }

  /** A second request for a repository whose pass is running waits for that pass instead of starting another. */
  private passOfRepository(target: { projectId: string; repoPath: string }): Promise<void> {
    const running = this.passesInFlight.get(target.repoPath);
    if (running) return running;
    const pass = this.runPass(target).finally(() => this.passesInFlight.delete(target.repoPath));
    this.passesInFlight.set(target.repoPath, pass);
    return pass;
  }

  private isRemovalOn(projectId: string): boolean {
    return this.deps.projects.get(projectId)?.worktreeAutoRemoval === true;
  }

  private async candidatesOf(repoPath: string): Promise<RepoWorktree[]> {
    const worktrees = await this.deps.worktrees.listWorktreesOf(repoPath);
    return worktrees.filter((worktree) => !worktree.isMain && worktree.isUnderWorktreesRoot);
  }

  private async runPass({ projectId, repoPath }: { projectId: string; repoPath: string }): Promise<void> {
    const mode = this.isRemovalOn(projectId) ? 'remove' : 'report';
    const candidates = await this.candidatesOf(repoPath);
    const recordedBefore = this.deps.state.listOfRepository(repoPath);
    this.forgetVanished(recordedBefore, candidates);

    const knowledgeOf = await this.pullRequestKnowledgeOf({ repoPath, candidates, recordedBefore });
    const decided = await this.decideAll({ repoPath, candidates, knowledgeOf });
    const removed = mode === 'remove' ? await this.removeDecided({ projectId, repoPath, decided }) : 0;

    const counts = countsOf(decided.map(({ record }) => record));
    const previousCounts = countsOf(recordedBefore);
    const hasCountChanged = (Object.keys(counts) as WorktreeDecision[]).some((decision) => counts[decision] !== previousCounts[decision]);
    if (!hasCountChanged && removed === 0) return;
    this.deps.announce?.({ repoName: basename(repoPath), mode, removable: counts.removable, kept: counts.kept, toTriage: counts.to_triage, removed });
  }

  private forgetVanished(recorded: WorktreeGcRecord[], candidates: RepoWorktree[]): void {
    const listedPaths = new Set(candidates.map(({ path }) => path));
    for (const { worktreePath } of recorded) {
      if (!listedPaths.has(worktreePath)) this.deps.state.forget(worktreePath);
    }
  }

  /** One gh call for the repository, only when a worktree has no merged pull request on record: a merged one is terminal and is not asked again. */
  private async pullRequestKnowledgeOf({ repoPath, candidates, recordedBefore }: { repoPath: string; candidates: RepoWorktree[]; recordedBefore: WorktreeGcRecord[] }): Promise<Map<string, { knowledge: PullRequestKnowledge; recorded: RecordedPullRequest | undefined }>> {
    const recordedPullRequestOf = (worktree: RepoWorktree): RecordedPullRequest | undefined => recordedBefore.find(({ worktreePath }) => worktreePath === worktree.path)?.pullRequest;
    const needsGh = candidates.some((worktree) => worktree.branch !== null && recordedPullRequestOf(worktree)?.state !== 'MERGED');
    const listing = needsGh ? await this.listPullRequests(repoPath) : undefined;

    const knowledgeOf = new Map<string, { knowledge: PullRequestKnowledge; recorded: RecordedPullRequest | undefined }>();
    for (const worktree of candidates) {
      knowledgeOf.set(worktree.path, this.pullRequestOf({ worktree, recorded: recordedPullRequestOf(worktree), listing }));
    }
    return knowledgeOf;
  }

  /**
   * What is known of the worktree's pull request and what is written as its record: a merged one stays (terminal); else the most recent
   * listed one, or none when gh answered without the branch; while gh is silent the previous record is the knowledge, and none was ever seen is unknown.
   */
  private pullRequestOf({ worktree, recorded, listing }: { worktree: RepoWorktree; recorded: RecordedPullRequest | undefined; listing: GhListing | undefined }): { knowledge: PullRequestKnowledge; recorded: RecordedPullRequest | undefined } {
    const recordedKnowledge: PullRequestKnowledge = recorded ? { kind: 'known', pullRequest: knownOf(recorded) } : { kind: 'unknown' };
    const isMergedAlready = recorded?.state === 'MERGED';
    const answered = listing?.kind === 'listed' ? listing.pullRequests : undefined;
    const isGhSilent = answered === undefined || worktree.branch === null;
    if (isMergedAlready || isGhSilent) return { knowledge: recordedKnowledge, recorded };
    const latest = answered.filter(({ headBranch }) => headBranch === worktree.branch).sort(mostRecentFirst)[0];
    if (!latest) return { knowledge: { kind: 'none' }, recorded: undefined };
    return { knowledge: { kind: 'known', pullRequest: knownOf(latest) }, recorded: { ...knownOf(latest), seenAt: this.deps.clock() } };
  }

  private async listPullRequests(repoPath: string): Promise<GhListing> {
    const repository = await this.deps.githubRepositoryOf(repoPath);
    if (repository === undefined) return { kind: 'silent' };
    try {
      const pullRequests = await this.deps.gh.listRepoPullRequests(repository);
      this.lastGhFailureCodeOf.delete(repoPath);
      return { kind: 'listed', pullRequests };
    } catch (error) {
      const code = error instanceof OpenFleetError ? error.code : 'unexpected';
      const isNewFailure = this.lastGhFailureCodeOf.get(repoPath) !== code;
      this.lastGhFailureCodeOf.set(repoPath, code);
      if (isNewFailure) log('warn', 'worktree-gc: gh could not list the pull requests, the last known states are used', { code });
      return { kind: 'silent' };
    }
  }

  private async decideAll({ repoPath, candidates, knowledgeOf }: { repoPath: string; candidates: RepoWorktree[]; knowledgeOf: Map<string, { knowledge: PullRequestKnowledge; recorded: RecordedPullRequest | undefined }> }): Promise<{ worktree: RepoWorktree; record: WorktreeGcRecord }[]> {
    const cwds = this.memoizedProcessCwds();
    const decided: { worktree: RepoWorktree; record: WorktreeGcRecord }[] = [];
    for (const worktree of candidates) {
      const { knowledge, recorded } = knowledgeOf.get(worktree.path)!;
      const { decision, reason } = await this.decisionOf({ worktree, knowledge, cwds });
      const record: WorktreeGcRecord = { worktreePath: worktree.path, repoPath, branch: worktree.branch, ...(recorded && { pullRequest: recorded }), decision, reason, decidedAt: this.deps.clock() };
      this.deps.state.save(record);
      decided.push({ worktree, record });
    }
    return decided;
  }

  private memoizedProcessCwds(): () => Promise<string[] | undefined> {
    let answer: Promise<string[] | undefined> | undefined;
    return () => (answer ??= this.deps.processCwds());
  }

  private async isInUse(worktree: RepoWorktree, cwds: () => Promise<string[] | undefined>): Promise<boolean> {
    const hasLiveSession = this.deps.worktrees.liveSessionIn(worktree.path) !== undefined;
    if (hasLiveSession) return true;
    const processDirectories = await cwds();
    const isProbeBlind = processDirectories === undefined;
    if (isProbeBlind) return true;
    const worktreeRealPath = realPathOrSelf(worktree.path);
    return processDirectories.some((directory) => isSameOrInside(realPathOrSelf(directory), worktreeRealPath));
  }

  private async decisionOf({ worktree, knowledge, cwds }: { worktree: RepoWorktree; knowledge: PullRequestKnowledge; cwds: () => Promise<string[] | undefined> }) {
    const mergedPullRequest = knowledge.kind === 'known' && knowledge.pullRequest.state === 'MERGED' ? knowledge.pullRequest : undefined;
    const pushState: UpstreamState = mergedPullRequest ? await upstreamStateOf(worktree, this.deps.env) : 'fully_pushed';
    const commitsBeyondPullRequest = mergedPullRequest ? await commitsBeyondOf(worktree, mergedPullRequest.headSha, this.deps.env) : 0;
    const isInUse = mergedPullRequest ? await this.isInUse(worktree, cwds) : false;
    return decideWorktreeRemoval({ worktree: { ...worktree, isInUse }, pullRequest: knowledge, pushState, commitsBeyondPullRequest });
  }

  /** Removes the removable worktrees one at a time: the project setting, the worktree and its decision are read again right before git is asked. */
  private async removeDecided({ projectId, repoPath, decided }: { projectId: string; repoPath: string; decided: { worktree: RepoWorktree; record: WorktreeGcRecord }[] }): Promise<number> {
    let removed = 0;
    for (const { worktree, record } of decided) {
      if (record.decision !== 'removable') continue;
      this.deps.beforeRemoval?.(worktree.path);
      if (!this.isRemovalOn(projectId)) continue;
      if (!(await this.isStillRemovable({ repoPath, worktreePath: worktree.path, recorded: record.pullRequest }))) continue;
      try {
        await this.deps.worktrees.removeFromRepository(repoPath, worktree.path);
      } catch (error) {
        if (!(error instanceof OpenFleetError)) throw error;
        continue;
      }
      this.deps.state.forget(worktree.path);
      removed += 1;
    }
    if (removed > 0) await this.pruneRepository(repoPath);
    return removed;
  }

  private async isStillRemovable({ repoPath, worktreePath, recorded }: { repoPath: string; worktreePath: string; recorded: RecordedPullRequest | undefined }): Promise<boolean> {
    const current = (await this.candidatesOf(repoPath)).find(({ path }) => path === worktreePath);
    if (!current || !recorded) return false;
    const knowledge: PullRequestKnowledge = { kind: 'known', pullRequest: knownOf(recorded) };
    const { decision } = await this.decisionOf({ worktree: current, knowledge, cwds: this.memoizedProcessCwds() });
    return decision === 'removable';
  }

  private async pruneRepository(repoPath: string): Promise<void> {
    try {
      await run(['worktree', 'prune'], { cwd: repoPath, env: this.deps.env, timeoutMs: PRUNE_TIMEOUT_MS });
    } catch {
      return;
    }
  }
}
