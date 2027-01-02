import { lstatSync, realpathSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { OpenFleetError, type RemovedWorktree, type StaleWorktreeCleanup, type StaleWorktreeItem, type StaleWorktreeReason, type WorktreeEntry, type WorktreeList } from '@openfleet/shared';
import { isLinkedWorktreeRoot } from '../git/linkedWorktree.js';
import { creatingProjectOf } from '../git/worktreeProjectMarker.js';
import { GitReadFailure, readFailureOrRethrow, WorktreeError } from '../git/worktrees.js';
import { listRepoWorktrees, mainWorktreeOf, notRemovableReasonOf, pushStateOf, removeWorktree, unknownStateError, type RemoveWorktreeInput, type RepoWorktree } from '../git/worktreeInventory.js';
import { ProjectNotFoundError } from '../projects/projectErrors.js';
import type { ProjectRepository } from '../projects/projectRepository.js';
import type { SessionService } from '../sessions/sessionService.js';
import type { WorktreeGcRecord, WorktreeGcStateRepository } from './worktreeGcStateRepository.js';
import { isWorktreesRootReachable } from './worktreesRootReachability.js';

export interface WorktreeServiceDeps {
  projects: Pick<ProjectRepository, 'get'>;
  sessions: Pick<SessionService, 'list' | 'directoryRealpathOf'>;
  worktreesRoot: string;
  env?: NodeJS.ProcessEnv;
  /** Where the last pull request state and decision of each worktree are read from; the entries carry null without it. */
  gcState?: Pick<WorktreeGcStateRepository, 'get' | 'listOfRepository' | 'forget'>;
}

type PathOfRefusedRemoval = 'leftover' | 'unreachable' | 'no_longer_a_leftover';

const isStandaloneClone = (directory: string): boolean => {
  try {
    return lstatSync(join(directory, '.git')).isDirectory();
  } catch {
    return false;
  }
};

/** A missing path counts as gone only under a reachable worktrees root: otherwise what is at the path is unknown. */
function pathOfRefusedRemoval(path: string, worktreesRoot: string): PathOfRefusedRemoval {
  try {
    const isLeftoverFolder = statSync(path).isDirectory() && !isStandaloneClone(path) && !isLinkedWorktreeRoot(path);
    return isLeftoverFolder ? 'leftover' : 'no_longer_a_leftover';
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    const isGone = (code === 'ENOENT' || code === 'ENOTDIR') && isWorktreesRootReachable(worktreesRoot);
    return isGone ? 'no_longer_a_leftover' : 'unreachable';
  }
}

/**
 * The recorded removals git did not complete, for worktrees it no longer lists. `leftovers` are the folders still there to show;
 * `unreachable` cannot be read for now, so their records are kept and counted, and they are listed as unreachable.
 */
export function refusedRemovalsOf({ records, listed, worktreesRoot }: { records: WorktreeGcRecord[]; listed: Pick<RepoWorktree, 'path'>[]; worktreesRoot: string }): { leftovers: WorktreeGcRecord[]; unreachable: WorktreeGcRecord[] } {
  const listedPaths = new Set(listed.map(({ path }) => path));
  const unlisted = records.filter(({ worktreePath, reason }) => reason === 'removal_refused' && !listedPaths.has(worktreePath));
  const judged = unlisted.map((record) => ({ record, found: pathOfRefusedRemoval(record.worktreePath, worktreesRoot) }));
  const recordsFound = (wanted: PathOfRefusedRemoval) => judged.filter(({ found }) => found === wanted).map(({ record }) => record);
  return { leftovers: recordsFound('leftover'), unreachable: recordsFound('unreachable') };
}

const realPathOrSelf = (path: string): string => {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
};

const isSameOrInside = (candidate: string, directory: string): boolean => candidate === directory || candidate.startsWith(`${directory}${sep}`);

/**
 * Lists and removes the worktrees of the git repositories a project works in. A project's repositories are the ones its sessions
 * run in (any state): the project row holds no repository list. A session keeps the first repository the daemon sees it in only
 * while that daemon keeps running, even once its directory is removed or reused. A worktree is in use while a session that is not
 * closed works in it or in one of its subdirectories.
 */
export class WorktreeService {
  private readonly firstRepositoryOfSession = new Map<string, string>();

  constructor(private readonly deps: WorktreeServiceDeps) {}

  async listForProject(projectId: string, query?: string): Promise<WorktreeList> {
    const perRepository = await this.readEachRepository(projectId, (repoPath) => this.entriesOf(repoPath));
    return withMatching(perRepository.flat(), query);
  }

  async listForRepository(repoPath: string, query?: string): Promise<WorktreeList> {
    return withMatching(await this.entriesOf(repoPath), query);
  }

  /** Removes the worktree when it belongs to one of the project's repositories; a path of any other directory is not found, never deleted. */
  async removeForProject(projectId: string, worktreePath: string): Promise<RemovedWorktree> {
    const { repoPaths, readFailure: lookupFailure } = await this.lookUpRepositories(projectId);
    let readFailure = lookupFailure;
    for (const repoPath of repoPaths) {
      try {
        return await this.removeFromRepository(repoPath, worktreePath);
      } catch (error) {
        if (error instanceof GitReadFailure) {
          readFailure ??= error;
          continue;
        }
        const isNotInThisRepository = error instanceof OpenFleetError && error.code === 'not_found';
        if (!isNotInThisRepository) throw error;
      }
    }
    // The worktree may belong to the repository git cannot read, so its absence is not known.
    if (readFailure) throw readFailure;
    throw new OpenFleetError('not_found', 'the worktree does not exist.');
  }

  /** A completed removal also forgets what is recorded for the path. */
  async removeFromRepository(repoPath: string, worktreePath: string, guards: Pick<RemoveWorktreeInput, 'requiredProject' | 'afterChecks' | 'isStillAllowed'> = {}): Promise<RemovedWorktree> {
    const removal = await removeWorktree({
      repoPath, worktreePath, worktreesRoot: this.deps.worktreesRoot, env: this.deps.env,
      findLiveSessionIn: (worktree) => this.liveSessionIn(worktree.path), ...guards,
    }).catch(async (error: unknown) => {
      const isNotListed = error instanceof OpenFleetError && error.code === 'not_found';
      throw isNotListed && await this.isListedAsUnreachable(repoPath, worktreePath) ? unknownStateError() : error;
    });
    this.deps.gcState?.forget(removal.removed);
    return removal;
  }

  /** A refused removal git no longer lists, at a path that cannot be read for now. */
  private async isListedAsUnreachable(repoPath: string, worktreePath: string): Promise<boolean> {
    const record = this.deps.gcState?.get(worktreePath);
    const isRecordedForThisRepository = record !== undefined && record.repoPath === await mainWorktreeOf(repoPath, this.deps.env);
    return isRecordedForThisRepository && refusedRemovalsOf({ records: [record], listed: [], worktreesRoot: this.deps.worktreesRoot }).unreachable.length > 0;
  }

  /**
   * Proposes, or with `apply` removes, the linked worktrees that are clean and whose branch is entirely on its remote. Every
   * worktree is judged again right before its removal; the branches are kept and git is never asked to force.
   */
  async cleanStaleForProject(projectId: string, options: { apply: boolean }): Promise<StaleWorktreeCleanup> {
    const items: StaleWorktreeItem[] = [];
    const removed: RemovedWorktree[] = [];
    const perRepository = await this.readEachRepository(projectId, (repoPath) => this.listWorktreesOf(repoPath));
    const linkedWorktrees = perRepository.flat().filter((worktree) => !worktree.isMain);
    for (const worktree of linkedWorktrees) {
      const item = await this.staleItemOf(worktree, { projectId, apply: options.apply, removed });
      items.push(item);
    }
    return { applied: options.apply, items, removed };
  }

  listWorktreesOf(repoPath: string): Promise<RepoWorktree[]> {
    return listRepoWorktrees({ repoPath, worktreesRoot: this.deps.worktreesRoot, env: this.deps.env });
  }

  private async staleReasonOf(worktree: RepoWorktree, projectId: string): Promise<StaleWorktreeReason> {
    const notRemovableReason = notRemovableReasonOf({ ...worktree, isInUse: this.liveSessionIn(worktree.path) !== undefined });
    if (notRemovableReason) return notRemovableReason;
    const pushState = await pushStateOf(worktree, this.deps.env);
    if (pushState !== 'fully_pushed') return pushState;
    const creatingProjectId = await creatingProjectOf({ worktreePath: worktree.path, env: this.deps.env });
    return creatingProjectId === projectId ? pushState : 'project_unverified';
  }

  /** Undefined when the removal is refused. */
  private async removeUnlessRefused(worktree: RepoWorktree, projectId: string): Promise<RemovedWorktree | undefined> {
    try {
      return await this.removeFromRepository(worktree.repoPath, worktree.path, { requiredProject: { id: projectId } });
    } catch (error) {
      if (!(error instanceof OpenFleetError)) throw error;
      return undefined;
    }
  }

  /** A worktree git stops answering for is kept, so the answer still lists what is already removed. */
  private async staleItemOf(worktree: RepoWorktree, { projectId, apply, removed }: { projectId: string; apply: boolean; removed: RemovedWorktree[] }): Promise<StaleWorktreeItem> {
    const identity = { repoPath: worktree.repoPath, path: worktree.path, branch: worktree.branch };
    const keptFor = (reason: StaleWorktreeReason): StaleWorktreeItem => ({ ...identity, reason, eligible: false, outcome: 'kept' });
    try {
      const reason = await this.staleReasonOf(worktree, projectId);
      if (reason !== 'fully_pushed') return keptFor(reason);
      if (!apply) return { ...identity, reason, eligible: true, outcome: 'proposed' };

      const currentWorktree = (await this.listWorktreesOf(worktree.repoPath)).find((candidate) => candidate.path === worktree.path);
      const currentReason = currentWorktree ? await this.staleReasonOf(currentWorktree, projectId) : 'missing';
      if (currentReason !== 'fully_pushed') return keptFor(currentReason);

      const removal = await this.removeUnlessRefused(worktree, projectId);
      if (!removal) return keptFor('removal_refused');
      removed.push(removal);
      return { ...identity, reason, eligible: true, outcome: 'removed' };
    } catch (error) {
      const isGitUnavailable = error instanceof WorktreeError && error.code === 'git_unavailable';
      if (!isGitUnavailable) throw error;
      return keptFor('status_failed');
    }
  }

  /** The repositories of the project that git can read; the others are left out. */
  async repositoriesOf(projectId: string): Promise<string[]> {
    return (await this.lookUpRepositories(projectId)).repoPaths;
  }

  /** What `read` answers for each repository of the project that git can read; throws when none answers and at least one fails. */
  private async readEachRepository<Answer>(projectId: string, read: (repoPath: string) => Promise<Answer[]>): Promise<Answer[][]> {
    const { repoPaths, readFailure } = await this.lookUpRepositories(projectId);
    const readings = await Promise.all(repoPaths.map((repoPath) => read(repoPath).catch(readFailureOrRethrow)));
    const answers = readings.filter((reading): reading is Answer[] => !(reading instanceof GitReadFailure));
    const failure = readFailure ?? readings.find((reading) => reading instanceof GitReadFailure);
    if (answers.length === 0 && failure) throw failure;
    return answers;
  }

  private async lookUpRepositories(projectId: string): Promise<{ repoPaths: string[]; readFailure?: GitReadFailure }> {
    if (!this.deps.projects.get(projectId)) throw new ProjectNotFoundError(projectId);
    const sessions = this.deps.sessions.list().filter((session) => session.projectId === projectId);
    const placeToReadOf = ({ id, directory }: { id: string; directory: string }): string => this.firstRepositoryOfSession.get(id) ?? directory;
    const places = [...new Set(sessions.map(placeToReadOf))];
    const lookups = await Promise.all(places.map((place) => mainWorktreeOf(place, this.deps.env).catch(readFailureOrRethrow)));
    const lookupOfPlace = new Map(places.map((place, index) => [place, lookups[index]]));
    for (const session of sessions) {
      const found = lookupOfPlace.get(placeToReadOf(session));
      if (typeof found === 'string') this.firstRepositoryOfSession.set(session.id, found);
    }
    const repoPaths = [...new Set(lookups.filter((lookup): lookup is string => typeof lookup === 'string'))];
    return { repoPaths, readFailure: lookups.find((lookup) => lookup instanceof GitReadFailure) };
  }

  private async entriesOf(repoPath: string): Promise<WorktreeEntry[]> {
    const worktrees = await listRepoWorktrees({ repoPath, worktreesRoot: this.deps.worktreesRoot, env: this.deps.env });
    const mainPath = worktrees[0]?.repoPath ?? repoPath;
    const records = this.deps.gcState?.listOfRepository(mainPath) ?? [];
    const { leftovers, unreachable } = refusedRemovalsOf({ records, listed: worktrees, worktreesRoot: this.deps.worktreesRoot });
    return [
      ...worktrees.map((worktree) => this.entryOf(worktree)),
      ...leftovers.map((record) => this.leftoverEntryOf(record)),
      ...unreachable.map((record) => this.unreachableEntryOf(record)),
    ];
  }

  private unreachableEntryOf(record: WorktreeGcRecord): WorktreeEntry {
    return { ...this.leftoverEntryOf(record), isUnreachable: true };
  }

  /** The entry of a refused removal git no longer lists. It reads as dirty, like any folder whose state git cannot tell. */
  private leftoverEntryOf({ repoPath, worktreePath, branch, pullRequest, decision, reason }: WorktreeGcRecord): WorktreeEntry {
    return {
      repoPath, path: worktreePath, branch, head: '', isMain: false, isDetached: false, isLocked: false, isPrunable: false, isDirty: true, ...this.usageOf(worktreePath),
      isUnderWorktreesRoot: true, removable: false, notRemovableReason: 'removal_refused', prState: pullRequest?.state ?? null, decision, reason,
    };
  }

  private usageOf(worktreePath: string): Pick<WorktreeEntry, 'isInUse' | 'inUseBySessionId'> {
    const liveSessionId = this.liveSessionIn(worktreePath);
    const isInUse = liveSessionId !== undefined;
    return { isInUse, ...(isInUse && { inUseBySessionId: liveSessionId }) };
  }

  private entryOf(worktree: RepoWorktree): WorktreeEntry {
    const usage = this.usageOf(worktree.path);
    const { isInUse } = usage;
    const notRemovableReason = notRemovableReasonOf({ ...worktree, isInUse });
    const recorded = this.deps.gcState?.get(worktree.path);
    return {
      repoPath: worktree.repoPath, path: worktree.path, branch: worktree.branch, head: worktree.head, isMain: worktree.isMain, isDetached: worktree.isDetached,
      isLocked: worktree.isLocked, isPrunable: worktree.isPrunable, isDirty: worktree.isDirty, ...usage,
      isUnderWorktreesRoot: worktree.isUnderWorktreesRoot, removable: notRemovableReason === undefined, ...(notRemovableReason && { notRemovableReason }),
      ...(worktree.isUnreachable && { isUnreachable: true as const }),
      prState: recorded?.pullRequest?.state ?? null, decision: recorded?.decision ?? null, reason: recorded?.reason ?? null,
    };
  }

  /** The id of a session that is not closed and works in the worktree or below it. */
  liveSessionIn(worktreePath: string): string | undefined {
    const worktree = realPathOrSelf(worktreePath);
    const sessions = this.deps.sessions.list().filter((session) => session.state !== 'closed');
    return sessions.find((session) => this.directoriesOf(session.id, session.directory).some((directory) => isSameOrInside(directory, worktree)))?.id;
  }

  private directoriesOf(sessionId: string, directory: string): string[] {
    const recordedRealpath = this.deps.sessions.directoryRealpathOf(sessionId);
    return [directory, ...(recordedRealpath ? [recordedRealpath] : [])].map(realPathOrSelf);
  }
}

function withMatching(entries: WorktreeEntry[], query: string | undefined): WorktreeList {
  const needle = query?.trim().toLowerCase();
  const matching = needle ? entries.filter((entry) => [entry.repoPath, entry.branch ?? '', entry.path].some((text) => text.toLowerCase().includes(needle))) : entries;
  return { items: matching, total: matching.length };
}
