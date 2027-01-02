import { realpathSync, statSync } from 'node:fs';
import { basename, sep } from 'node:path';
import { OpenFleetError, type WorktreeDecision } from '@openfleet/shared';
import type { GhRepositoryPullRequestsPort, ListedPullRequest } from '../github/ghPullRequestPort.js';
import { commitsBeyondOf, upstreamStateOf, type RepoWorktree, type UpstreamState } from '../git/worktreeInventory.js';
import { creatingProjectOf, findProjectMarkerPath, projectIdInMarker } from '../git/worktreeProjectMarker.js';
import { GitReadFailure, readFailureOrRethrow } from '../git/worktrees.js';
import { log } from '../logger.js';
import type { ProjectRepository } from '../projects/projectRepository.js';
import { decideWorktreeRemoval, type KnownPullRequest, type PullRequestKnowledge, type WorktreeRemovalDecision } from './worktreeRemovalDecision.js';
import type { WorktreeGcDailyRepository } from './worktreeGcDailyRepository.js';
import type { RecordedPullRequest, WorktreeGcRecord, WorktreeGcStateRepository } from './worktreeGcStateRepository.js';
import { refusedRemovalsOf, type WorktreeService } from './worktreeService.js';
import { isWorktreesRootReachable } from './worktreesRootReachability.js';

export const DEFAULT_WORKTREE_GC_INTERVAL_MS = 10 * 60 * 1000;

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

export interface WorktreeGcDailyCounts {
  seen: number;
  removable: number;
  toTriage: number;
  kept: number;
  removed: number;
  /** Whole GiB free on the fullest watched volume; undefined when it could not be measured. */
  freeGiB?: number;
}

/** The daily journal line: integers only, never a path, a volume, a branch or a repository name. */
export const worktreeGcDailyLineOf = ({ seen, removable, toTriage, kept, removed, freeGiB }: WorktreeGcDailyCounts): string => {
  const counts = `worktree-gc daily seen=${seen} removable=${removable} to_triage=${toTriage} kept=${kept} removed=${removed}`;
  return freeGiB === undefined ? counts : `${counts} free=${freeGiB}`;
};

const BYTES_PER_GIB = 1024 ** 3;

const dayOf = (isoTimestamp: string): string => isoTimestamp.slice(0, 10);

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
  daily: WorktreeGcDailyRepository;
  /** Records the daily line once a UTC day, whether or not anything changed; answers false when it could not be stored, which leaves the day open. */
  announceDaily?: (line: string) => boolean;
  /** The free bytes of the fullest watched volume, from the disk guard's probe; may throw or answer an invalid value, which leaves `free` out of the daily line. */
  freeBytes?: () => number | undefined | Promise<number | undefined>;
  /** Told at the end of every pass of a repository how many removable worktrees remain there. */
  onRepositoryCounted?: (counted: { repoPath: string; removableCount: number }) => void;
  /** Told once per pass that changed a count or removed a worktree. */
  announce?: (summary: WorktreeGcPassSummary) => void;
  /** Runs once the decisions of a pass are taken, right before one worktree is considered for removal: lets a test change the world in that window. */
  beforeRemoval?: (worktreePath: string) => void;
  /** Runs once every check of the removal passed, just before the last synchronous read of the project setting: lets a test change the setting in that window. */
  afterRemovalChecks?: (worktreePath: string) => void;
}

type GhListing = { kind: 'listed'; pullRequests: ListedPullRequest[] } | { kind: 'silent' };
interface PullRequestOfWorktree { knowledge: PullRequestKnowledge; recorded: RecordedPullRequest | undefined }
interface DecidedWorktree { worktree: RepoWorktree; record: WorktreeGcRecord; isRecorded: boolean }
type ProcessCwds = () => Promise<string[] | undefined>;
interface JudgedWorktree { worktree: RepoWorktree; knowledge: PullRequestKnowledge; cwds: ProcessCwds }

const PROJECT_UNVERIFIED: WorktreeRemovalDecision = { decision: 'kept', reason: 'project_unverified' };

const realPathOrSelf = (path: string): string => {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
};

const isFolder = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

const isCandidate = (worktree: RepoWorktree): boolean => !worktree.isMain && worktree.isUnderWorktreesRoot;

const isSameOrInside =(candidate: string, directory: string): boolean => candidate === directory || candidate.startsWith(`${directory}${sep}`);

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
  private readonly refusedForAnotherProject = new Set<string>();
  private readonly repositoriesInUnknownState = new Set<string>();
  private readonly silentRecordsOf = new Map<string, WorktreeGcRecord[]>();
  private removedOnDay: { day: string; count: number } | undefined;
  /** False once the sweep in flight swallowed an error: such a sweep never writes the daily line. */
  private isSweepComplete = true;
  private sweepInFlight: Promise<void> | undefined;
  private isStopping = false;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: WorktreeGcDeps) {}

  start(): void {
    if (this.timer) return;
    this.isStopping = false;
    this.timer = setInterval(() => void this.runAllProjects(), this.deps.intervalMs ?? DEFAULT_WORKTREE_GC_INTERVAL_MS);
    this.timer.unref();
  }

  /** Stops the timer, lets the sweep in flight end its current repository and start no other, and waits for it. */
  async stop(): Promise<void> {
    this.isStopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await Promise.allSettled([this.sweepInFlight, ...this.passesInFlight.values()]);
  }

  /** One sweep of every project at a time; a second request waits for the sweep in flight. Errors never leave it: they are logged per repository. */
  runAllProjects(): Promise<void> {
    this.sweepInFlight ??= this.sweepAllProjects().finally(() => { this.sweepInFlight = undefined; });
    return this.sweepInFlight;
  }

  async runPassForProject(projectId: string): Promise<void> {
    for (const repoPath of await this.deps.worktrees.repositoriesOf(projectId)) {
      await this.passOfRepository({ projectId, repoPath });
    }
  }

  private async sweepAllProjects(): Promise<void> {
    this.isSweepComplete = true;
    const projectIds = this.projectIdsOrNone();
    const sweptRepositories = new Set<string>();
    for (const projectId of projectIds) {
      for (const repoPath of await this.repositoriesOrNone(projectId)) {
        if (this.isStopping) return;
        sweptRepositories.add(repoPath);
        await this.passOfRepositoryOrLog({ projectId, repoPath });
      }
    }
    this.forgetGhFailuresOfRepositoriesOutside(sweptRepositories);
    if (this.isSweepComplete) await this.announceDailyLineIfDue([...sweptRepositories]);
  }

  /**
   * The first complete sweep of a UTC day later than the last line's writes the line, which is also the catch-up of a daemon started on a later day.
   * The activity row and the day marker commit together; the log line follows the commit.
   */
  private async announceDailyLineIfDue(sweptRepositories: string[]): Promise<void> {
    try {
      const today = dayOf(this.deps.clock());
      const lastDay = this.deps.daily.lastReportedDay();
      const isDue = lastDay === undefined || today > lastDay;
      if (!isDue) return;
      const freeGiB = await this.freeGiBOrNone();
      const { removable, kept, to_triage: toTriage } = this.countedDecisionsOf(sweptRepositories);
      const removed = this.removedOnDay?.day === today ? this.removedOnDay.count : 0;
      const line = worktreeGcDailyLineOf({ seen: removable + kept + toTriage, removable, toTriage, kept, removed, freeGiB });
      const wasRecorded = this.deps.daily.recordDay(today, () => this.deps.announceDaily?.(line) ?? true);
      if (wasRecorded) log('info', line);
    } catch (error) {
      log('error', 'worktree-gc: the daily line failed', error);
    }
  }

  /** The recorded decisions, less the records kept for worktrees the last pass neither read nor listed. */
  private countedDecisionsOf(repoPaths: string[]): Record<WorktreeDecision, number> {
    const recorded = this.deps.state.countDecisions(repoPaths);
    const silent = countsOf(repoPaths.flatMap((repoPath) => this.silentRecordsOf.get(repoPath) ?? []));
    return { removable: recorded.removable - silent.removable, kept: recorded.kept - silent.kept, to_triage: recorded.to_triage - silent.to_triage };
  }

  private async freeGiBOrNone(): Promise<number | undefined> {
    try {
      const freeBytes = await this.deps.freeBytes?.();
      // A negative value close to zero divides into -0, which reads as zero bytes free.
      if (typeof freeBytes !== 'number' || freeBytes < 0) return undefined;
      const freeGiB = Math.floor(freeBytes / BYTES_PER_GIB);
      return Number.isSafeInteger(freeGiB) ? freeGiB : undefined;
    } catch {
      return undefined;
    }
  }

  private countRemoval(): void {
    const today = dayOf(this.deps.clock());
    const count = this.removedOnDay?.day === today ? this.removedOnDay.count : 0;
    this.removedOnDay = { day: today, count: count + 1 };
  }

  private projectIdsOrNone(): string[] {
    try {
      return this.deps.projects.list().map(({ id }) => id);
    } catch (error) {
      this.isSweepComplete = false;
      log('error', 'worktree-gc: a pass failed', error);
      return [];
    }
  }

  private async repositoriesOrNone(projectId: string): Promise<string[]> {
    try {
      return await this.deps.worktrees.repositoriesOf(projectId);
    } catch (error) {
      this.isSweepComplete = false;
      log('error', 'worktree-gc: a pass failed', error);
      return [];
    }
  }

  private async passOfRepositoryOrLog(target: { projectId: string; repoPath: string }): Promise<void> {
    try {
      await this.passOfRepository(target);
    } catch (error) {
      // A repository git cannot read is skipped: it does not hold back the daily line of the others.
      if (!(error instanceof GitReadFailure)) this.isSweepComplete = false;
      log('error', 'worktree-gc: a pass failed', error);
    }
  }

  private forgetGhFailuresOfRepositoriesOutside(sweptRepositories: Set<string>): void {
    for (const repoPath of [...this.lastGhFailureCodeOf.keys()]) {
      if (!sweptRepositories.has(repoPath)) this.lastGhFailureCodeOf.delete(repoPath);
    }
  }

  /** A second request for a repository whose pass is running waits for that pass instead of starting another. */
  passOfRepository(target: { projectId: string; repoPath: string }): Promise<void> {
    const running = this.passesInFlight.get(target.repoPath);
    if (running) return running;
    const pass = this.runPass(target).finally(() => this.passesInFlight.delete(target.repoPath));
    this.passesInFlight.set(target.repoPath, pass);
    return pass;
  }

  /** False once the service is stopped: the sessions are closing, so a pass that outlives the stop judges "in use" on processes already killed and must remove nothing. */
  private isRemovalOn(projectId: string): boolean {
    const isSettingOn = this.deps.projects.get(projectId)?.worktreeAutoRemoval === true;
    return isSettingOn && !this.isStopping;
  }

  private async candidatesOf(repoPath: string): Promise<RepoWorktree[]> {
    return (await this.deps.worktrees.listWorktreesOf(repoPath)).filter(isCandidate);
  }

  private async runPass({ projectId, repoPath }: { projectId: string; repoPath: string }): Promise<void> {
    const recordedBefore = this.deps.state.listOfRepository(repoPath);
    const isStateUnknown = recordedBefore.length > 0 && !isWorktreesRootReachable(this.deps.worktreesRoot);
    if (isStateUnknown) return this.reportUnknownState(repoPath);
    this.repositoriesInUnknownState.delete(repoPath);

    const mode = this.isRemovalOn(projectId) ? 'remove' : 'report';
    const listed = await this.deps.worktrees.listWorktreesOf(repoPath);
    const candidates = listed.filter(isCandidate);
    const githubRepository = (await this.deps.githubRepositoryOf(repoPath)) ?? '';
    const { leftovers, unreachable } = refusedRemovalsOf({ records: recordedBefore, listed: candidates, worktreesRoot: this.deps.worktreesRoot });
    const unlistedRecords = [...leftovers, ...unreachable];
    const erasedPaths = mode === 'remove' ? this.forgetUnlisted(recordedBefore, listed) : new Set<string>();

    const pullRequestOf = await this.pullRequestsOf({ repoPath, githubRepository, candidates, recordedBefore });
    const decided = await this.decideAll({ projectId, repoPath, githubRepository, candidates, pullRequestOf });
    const removed = mode === 'remove' ? await this.removeDecided({ projectId, repoPath, decided }) : 0;

    const recordedOf = new Map(recordedBefore.map((record) => [record.worktreePath, record]));
    const countedRecords = [
      ...decided.flatMap(({ worktree, record, isRecorded }) => (isRecorded ? [record] : (recordedOf.get(worktree.path) ?? []))),
      ...unlistedRecords,
    ];
    const countedPaths = new Set(countedRecords.map(({ worktreePath }) => worktreePath));
    const silentRecords = recordedBefore.filter(({ worktreePath }) => !countedPaths.has(worktreePath) && !erasedPaths.has(worktreePath));
    this.silentRecordsOf.set(repoPath, silentRecords);

    const counts = countsOf(countedRecords);
    this.deps.onRepositoryCounted?.({ repoPath, removableCount: counts.removable - removed });
    const silentPaths = new Set(silentRecords.map(({ worktreePath }) => worktreePath));
    const previousCounts = countsOf(recordedBefore.filter(({ worktreePath }) => !silentPaths.has(worktreePath)));
    const hasCountChanged = (Object.keys(counts) as WorktreeDecision[]).some((decision) => counts[decision] !== previousCounts[decision]);
    if (!hasCountChanged && removed === 0) return;
    this.deps.announce?.({ repoName: basename(repoPath), mode, removable: counts.removable, kept: counts.kept, toTriage: counts.to_triage, removed });
  }

  private reportUnknownState(repoPath: string): void {
    // Nothing is read: every record counts, as it does for a daemon that has just started.
    this.silentRecordsOf.delete(repoPath);
    if (this.repositoriesInUnknownState.has(repoPath)) return;
    this.repositoriesInUnknownState.add(repoPath);
    log('warn', `worktree-gc repo=${basename(repoPath)} state=unknown`);
  }

  /**
   * Forgets the records of the worktrees git no longer lists, on the proof of a listing it answers under a reachable root. A refused
   * removal is not among them: git stops listing it while its files may remain. Its record is forgotten by a removal or a creation by
   * OpenFleet at its path, and replaced by the decision of a worktree read normally there.
   */
  private forgetUnlisted(recorded: WorktreeGcRecord[], listed: RepoWorktree[]): Set<string> {
    const isListingAProof = listed.length > 0 && isWorktreesRootReachable(this.deps.worktreesRoot);
    if (!isListingAProof) return new Set();
    const listedPaths = new Set(listed.map(({ path }) => path));
    const unlisted = recorded.filter(({ worktreePath, reason }) => reason !== 'removal_refused' && !listedPaths.has(worktreePath));
    for (const { worktreePath } of unlisted) this.deps.state.forget(worktreePath);
    return new Set(unlisted.map(({ worktreePath }) => worktreePath));
  }

  /** The pull request recorded for the worktree, only while the worktree is on the branch and the GitHub origin it was recorded for. */
  private recordedPullRequestOf({ worktree, githubRepository, recordedBefore }: { worktree: RepoWorktree; githubRepository: string; recordedBefore: WorktreeGcRecord[] }): RecordedPullRequest | undefined {
    const record = recordedBefore.find(({ worktreePath }) => worktreePath === worktree.path);
    const isOnRecordedBranchAndOrigin = record !== undefined && record.branch === worktree.branch && record.githubRepository === githubRepository;
    return isOnRecordedBranchAndOrigin ? record.pullRequest : undefined;
  }

  /** One gh call for the repository per pass, as soon as it has a candidate. */
  private async pullRequestsOf({ repoPath, githubRepository, candidates, recordedBefore }: { repoPath: string; githubRepository: string; candidates: RepoWorktree[]; recordedBefore: WorktreeGcRecord[] }): Promise<Map<string, PullRequestOfWorktree>> {
    const listing = candidates.length > 0 ? await this.listPullRequests(repoPath, githubRepository) : undefined;
    const pullRequestOf = new Map<string, PullRequestOfWorktree>();
    for (const worktree of candidates) {
      pullRequestOf.set(worktree.path, this.judgePullRequest({ worktree, recorded: this.recordedPullRequestOf({ worktree, githubRepository, recordedBefore }), listing }));
    }
    return pullRequestOf;
  }

  /**
   * What is known of the worktree's pull request and what is written as its record. Only pull requests of the repository itself with the
   * branch name count (a fork's never does); the most recent one decides. The record is the knowledge in two cases only: gh is silent, or gh
   * lists no pull request for the branch (out of the bound) while the record is a merged one of the same repository and branch.
   */
  private judgePullRequest({ worktree, recorded, listing }: { worktree: RepoWorktree; recorded: RecordedPullRequest | undefined; listing: GhListing | undefined }): PullRequestOfWorktree {
    const recordedKnowledge: PullRequestKnowledge = recorded ? { kind: 'known', pullRequest: knownOf(recorded) } : { kind: 'unknown' };
    const listed = listing?.kind === 'listed' ? listing.pullRequests : undefined;
    const isGhSilent = listed === undefined || worktree.branch === null;
    if (isGhSilent) return { knowledge: recordedKnowledge, recorded };

    const latest = listed.filter(({ headBranch, isFromRepository }) => isFromRepository && headBranch === worktree.branch).sort(mostRecentFirst)[0];
    if (latest) return { knowledge: { kind: 'known', pullRequest: knownOf(latest) }, recorded: { ...knownOf(latest), seenAt: this.deps.clock() } };
    const isMergedRecordKept = recorded?.state === 'MERGED';
    return isMergedRecordKept ? { knowledge: recordedKnowledge, recorded } : { knowledge: { kind: 'none' }, recorded: undefined };
  }

  private async listPullRequests(repoPath: string, repository: string): Promise<GhListing> {
    const hasNoGithubOrigin = repository === '';
    if (hasNoGithubOrigin) return { kind: 'silent' };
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

  private async decideAll({ projectId, repoPath, githubRepository, candidates, pullRequestOf }: { projectId: string; repoPath: string; githubRepository: string; candidates: RepoWorktree[]; pullRequestOf: Map<string, PullRequestOfWorktree> }): Promise<DecidedWorktree[]> {
    const cwds = this.memoizedProcessCwds();
    const decided: DecidedWorktree[] = [];
    for (const worktree of candidates) {
      const { knowledge, recorded } = pullRequestOf.get(worktree.path)!;
      const judged = await this.decisionOf({ worktree, knowledge, cwds });
      const { decision, reason } = await this.unlessProjectUnverified(judged, { projectId, repoPath, worktreePath: worktree.path });
      const record: WorktreeGcRecord = { worktreePath: worktree.path, repoPath, branch: worktree.branch, githubRepository, ...(recorded && { pullRequest: recorded }), decision, reason, decidedAt: this.deps.clock() };
      // A worktree whose folder is not there is not read: what is recorded for it stays. A refused removal only gives way to a normal read.
      const isReadNormally = !worktree.isPrunable && !worktree.isStatusUnknown && reason !== 'status_failed';
      const isRefusalKept = !isReadNormally && this.deps.state.get(worktree.path)?.reason === 'removal_refused';
      const isRecorded = isWorktreesRootReachable(this.deps.worktreesRoot) && isFolder(worktree.path) && !isRefusalKept;
      if (isRecorded) this.deps.state.save(record);
      decided.push({ worktree, record, isRecorded });
    }
    return decided;
  }

  /**
   * A removable worktree stays removable only when its marker names a project that works in this repository. The answer does not depend
   * on the project of the pass, so the passes of two projects sharing a repository agree.
   */
  private async unlessProjectUnverified(judged: WorktreeRemovalDecision, { projectId, repoPath, worktreePath }: { projectId: string; repoPath: string; worktreePath: string }): Promise<WorktreeRemovalDecision> {
    if (judged.decision !== 'removable') return judged;
    const creatingProjectId = await creatingProjectOf({ worktreePath, env: this.deps.env });
    if (creatingProjectId === projectId) return judged;
    const isKnownProject = creatingProjectId !== undefined && this.deps.projects.get(creatingProjectId) !== undefined;
    const worksInRepository = isKnownProject && (await this.deps.worktrees.repositoriesOf(creatingProjectId)).includes(repoPath);
    return worksInRepository ? judged : PROJECT_UNVERIFIED;
  }

  private memoizedProcessCwds(): ProcessCwds {
    let answer: Promise<string[] | undefined> | undefined;
    return () => (answer ??= this.deps.processCwds());
  }

  private async isInUse(worktree: RepoWorktree, cwds: ProcessCwds): Promise<boolean> {
    const hasLiveSession = this.deps.worktrees.liveSessionIn(worktree.path) !== undefined;
    if (hasLiveSession) return true;
    const processDirectories = await cwds();
    const isProbeBlind = processDirectories === undefined;
    if (isProbeBlind) return true;
    const worktreeRealPath = realPathOrSelf(worktree.path);
    return processDirectories.some((directory) => isSameOrInside(realPathOrSelf(directory), worktreeRealPath));
  }

  /**
   * A worktree git cannot read is judged as one whose state is unknown, so the others of its repository are still judged; what keeps it
   * whatever git reads (locked, missing) stays its reason. A git that is not found fails the pass.
   */
  private async decisionOf(judged: JudgedWorktree): Promise<WorktreeRemovalDecision> {
    try {
      return await this.decisionFromGit(judged);
    } catch (error) {
      if (!(error instanceof GitReadFailure)) throw error;
      const unreadWorktree = { ...judged.worktree, isStatusUnknown: true, isInUse: false };
      return decideWorktreeRemoval({ worktree: unreadWorktree, pullRequest: judged.knowledge, pushState: 'no_upstream', commitsBeyondPullRequest: 'unknown' });
    }
  }

  private async decisionFromGit({ worktree, knowledge, cwds }: JudgedWorktree): Promise<WorktreeRemovalDecision> {
    const mergedPullRequest = knowledge.kind === 'known' && knowledge.pullRequest.state === 'MERGED' ? knowledge.pullRequest : undefined;
    const pushState: UpstreamState = mergedPullRequest ? await upstreamStateOf(worktree, this.deps.env) : 'fully_pushed';
    const commitsBeyondPullRequest = mergedPullRequest ? await commitsBeyondOf(worktree, mergedPullRequest.headSha, this.deps.env) : 0;
    const isInUse = mergedPullRequest ? await this.isInUse(worktree, cwds) : false;
    return decideWorktreeRemoval({ worktree: { ...worktree, isInUse }, pullRequest: knowledge, pushState, commitsBeyondPullRequest });
  }

  /**
   * Removes the removable worktrees one at a time. A refused removal is written as the worktree's decision. Turning the setting off,
   * shutting down or an unreadable repository records no refusal before git is asked. Once git is asked, the decision already reads
   * `to_triage` / `removal_refused`, and stays so unless the removal succeeds.
   */
  private async removeDecided({ projectId, repoPath, decided }: { projectId: string; repoPath: string; decided: DecidedWorktree[] }): Promise<number> {
    let removed = 0;
    for (const entry of decided) {
      if (entry.record.decision !== 'removable') continue;
      this.deps.beforeRemoval?.(entry.worktree.path);
      if (!this.isRemovalOn(projectId)) continue;
      const outcome = await this.removeIfStillRemovable({ projectId, repoPath, entry }).catch(readFailureOrRethrow);
      if (outcome === true) removed += 1;
    }
    return removed;
  }

  private async removeIfStillRemovable({ projectId, repoPath, entry }: { projectId: string; repoPath: string; entry: DecidedWorktree }): Promise<boolean> {
    const { record } = entry;
    const worktreePath = entry.worktree.path;
    const current = (await this.candidatesOf(repoPath)).find(({ path }) => path === worktreePath);
    if (!current || !record.pullRequest) return this.recordStopped(entry, { decision: 'kept', reason: 'missing' }, { isGitsWord: current === undefined });
    const judgedAgain = await this.decisionOf({ worktree: current, knowledge: { kind: 'known', pullRequest: knownOf(record.pullRequest) }, cwds: this.memoizedProcessCwds() });
    if (judgedAgain.decision !== 'removable') return this.recordStopped(entry, judgedAgain);
    const markerPath = await findProjectMarkerPath({ worktreePath, env: this.deps.env });
    const isCreatedForThisProject = (): boolean => markerPath !== undefined && projectIdInMarker(markerPath) === projectId;
    const refuseAsNotCreatedForThisProject = () => this.refuseAsNotCreatedForProject(entry, { judged: judgedAgain, projectId, repoPath });
    if (!isCreatedForThisProject()) return refuseAsNotCreatedForThisProject();
    const refusal: WorktreeRemovalDecision = { decision: 'to_triage', reason: 'removal_refused' };
    let isGitAsked = false;
    try {
      await this.deps.worktrees.removeFromRepository(repoPath, worktreePath, {
        afterChecks: () => this.deps.afterRemovalChecks?.(worktreePath),
        // Recorded as refused before git runs: the daemon may not outlive the removal.
        isStillAllowed: () => {
          isGitAsked = this.isRemovalOn(projectId) && isCreatedForThisProject();
          if (isGitAsked) this.deps.state.save({ ...record, ...refusal, decidedAt: this.deps.clock() });
          return isGitAsked;
        },
      });
    } catch (error) {
      if (!(error instanceof OpenFleetError)) throw error;
      const isWithdrawn = !isGitAsked && !this.isRemovalOn(projectId);
      if (isWithdrawn) return false;
      const isMarkerChanged = !isGitAsked && !isCreatedForThisProject();
      return isMarkerChanged ? refuseAsNotCreatedForThisProject() : this.recordStopped(entry, refusal, { isGitsWord: isGitAsked });
    }
    this.deps.state.forget(worktreePath);
    this.countRemoval();
    return true;
  }

  /**
   * A worktree verified for another project keeps the decision that is that project's, and the refusal is only logged, once per worktree.
   * Any other is written as unverified. Always false: nothing was removed.
   */
  private async refuseAsNotCreatedForProject(entry: DecidedWorktree, { judged, projectId, repoPath }: { judged: WorktreeRemovalDecision; projectId: string; repoPath: string }): Promise<false> {
    const worktreePath = entry.worktree.path;
    const verdict = await this.unlessProjectUnverified(judged, { projectId, repoPath, worktreePath });
    if (verdict !== judged) return this.recordStopped(entry, verdict);
    if (this.refusedForAnotherProject.has(worktreePath)) return false;
    this.refusedForAnotherProject.add(worktreePath);
    log('info', 'worktree-gc: removal refused, the worktree was created for another project', undefined, { reason: PROJECT_UNVERIFIED.reason });
    return false;
  }

  /** Writes why the removal did not happen as the decision of the worktree; always false: nothing was removed. */
  private recordStopped(entry: DecidedWorktree, { decision, reason }: WorktreeRemovalDecision, { isGitsWord } = { isGitsWord: false }): false {
    // Without its folder a worktree is not read, so it keeps its decision, unless git is what tells: its listing or its answer to the removal.
    const isUnread = !isGitsWord && !isFolder(entry.worktree.path);
    if (isUnread) return false;
    entry.record = { ...entry.record, decision, reason, decidedAt: this.deps.clock() };
    if (isWorktreesRootReachable(this.deps.worktreesRoot)) this.deps.state.save(entry.record);
    return false;
  }
}
