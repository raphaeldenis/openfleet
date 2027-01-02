import { existsSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { OpenFleetError, type RemovedWorktree, type WorktreeRefusalReason } from '@openfleet/shared';
import { findRevision, GitReadFailure, isMissingPathWithin, isOutsideAnyRepository, isPathWithin, run, WorktreeError, type GitRunOptions } from './worktrees.js';
import { findProjectMarkerPath, projectIdInMarker } from './worktreeProjectMarker.js';
import { isWorktreesRootReachable } from '../worktrees/worktreesRootReachability.js';

const STATUS_TIMEOUT_MS = 30_000;
const LISTING_TIMEOUT_MS = 15_000;
/** Far longer than a read: a removal that is stopped leaves the worktree half deleted. */
const REMOVAL_TIMEOUT_MS = 10 * 60_000;
const MAX_LISTING_BYTES = 64 * 1024 * 1024;
const SHORT_HEAD_CHARS = 12;
/** PATH_MAX of Linux, the largest among the supported systems. */
const LONGEST_OS_PATH_CHARS = 4096;
const NO_FSMONITOR = ['-c', 'core.fsmonitor=false'];
const NUL = '\0';

export interface RepoWorktree {
  /** The main worktree of the repository this one belongs to. */
  repoPath: string;
  path: string;
  branch: string | null;
  head: string;
  isMain: boolean;
  isDetached: boolean;
  isLocked: boolean;
  isPrunable: boolean;
  isDirty: boolean;
  /** The working tree state could not be read: it is not provably clean. */
  isStatusUnknown: boolean;
  hasInitializedSubmodules: boolean;
  isUnderWorktreesRoot: boolean;
  /** Under a worktrees root that cannot be reached: nothing about its folder is known. */
  isUnreachable?: true;
}

export interface InventoryInput { repoPath: string; worktreesRoot: string; env?: NodeJS.ProcessEnv }

const gitEnvironment = (env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv => ({ ...(env ?? process.env), GIT_OPTIONAL_LOCKS: '0' });
const isDirectory = (path: string): boolean => existsSync(path) && statSync(path).isDirectory();
/**
 * The path with every symlink of its existing part followed, so two spellings of one location compare equal even once its last
 * folders are gone. A missing path is only resolved as written when it holds `..` (after a missing folder, `..` names nothing on
 * disk) or is longer than any the OS accepts (the walk up its folders is as deep as the path is long).
 */
const canonicalPathOf = (path: string): string => {
  try {
    return realpathSync.native(path);
  } catch {
    const parent = dirname(path);
    const isUnresolvable = parent === path || path.length > LONGEST_OS_PATH_CHARS || path.split(sep).includes('..');
    return isUnresolvable ? resolve(path) : join(canonicalPathOf(parent), basename(path));
  }
};

/** Where the worktrees root leads, even while it is away: a root that is a link is followed to the folder it names. */
const worktreesRootTargetOf = (root: string): string => {
  try {
    return canonicalPathOf(resolve(dirname(root), readlinkSync(root)));
  } catch {
    return canonicalPathOf(root);
  }
};

interface ListedWorktree { path: string; head: string; branch: string | null; isDetached: boolean; isLocked: boolean; isPrunable: boolean; isBare: boolean }

/** Parses `git worktree list --porcelain -z`: NUL-terminated fields, an empty field between two worktrees, so a path may hold any character. */
function parsedListing(output: string): ListedWorktree[] {
  const listed: ListedWorktree[] = [];
  let current: ListedWorktree | undefined;
  for (const field of output.split(NUL)) {
    if (field.startsWith('worktree ')) {
      current = { path: field.slice('worktree '.length), head: '', branch: null, isDetached: false, isLocked: false, isPrunable: false, isBare: false };
      listed.push(current);
    } else if (current && field.startsWith('HEAD ')) current.head = field.slice('HEAD '.length, 'HEAD '.length + SHORT_HEAD_CHARS);
    else if (current && field.startsWith('branch ')) current.branch = field.slice('branch '.length).replace(/^refs\/heads\//, '');
    else if (current && field === 'detached') current.isDetached = true;
    else if (current && (field === 'locked' || field.startsWith('locked '))) current.isLocked = true;
    else if (current && (field === 'prunable' || field.startsWith('prunable '))) current.isPrunable = true;
    else if (current && field === 'bare') current.isBare = true;
  }
  return listed;
}

async function workingTreeState(worktreePath: string, env: NodeJS.ProcessEnv | undefined): Promise<{ isDirty: boolean; isStatusUnknown: boolean }> {
  try {
    const { stdout } = await run([...NO_FSMONITOR, 'status', '--porcelain=v1', '--untracked-files=all'], { cwd: worktreePath, env: gitEnvironment(env), timeoutMs: STATUS_TIMEOUT_MS, maxBufferBytes: MAX_LISTING_BYTES });
    return { isDirty: stdout.trim() !== '', isStatusUnknown: false };
  } catch {
    return { isDirty: true, isStatusUnknown: true };
  }
}

/** A submodule is initialized when `git submodule status` does not prefix it with `-`; git refuses to remove a worktree that holds one. */
async function hasInitializedSubmodules(worktreePath: string, env: NodeJS.ProcessEnv | undefined): Promise<boolean> {
  if (!existsSync(join(worktreePath, '.gitmodules'))) return false;
  try {
    const { stdout } = await run([...NO_FSMONITOR, 'submodule', 'status'], { cwd: worktreePath, env: gitEnvironment(env), timeoutMs: STATUS_TIMEOUT_MS });
    return stdout.split('\n').some((line) => line.trim() !== '' && !line.startsWith('-'));
  } catch {
    return true;
  }
}

/** What git lists for the repository holding `directory`, nothing outside any repository; throws `git_unavailable` when git fails to answer. */
async function listedWorktreesOf(directory: string, env: NodeJS.ProcessEnv | undefined): Promise<ListedWorktree[]> {
  // A missing cwd fails the spawn with the same ENOENT as a missing git binary.
  if (!isDirectory(directory)) return [];
  try {
    // LC_ALL=C keeps git's "not a git repository" untranslated.
    const { stdout } = await run(['worktree', 'list', '--porcelain', '-z'], { cwd: directory, env: { ...gitEnvironment(env), LC_ALL: 'C' }, timeoutMs: LISTING_TIMEOUT_MS });
    return parsedListing(stdout);
  } catch (error) {
    if (error instanceof WorktreeError) throw error;
    if (isOutsideAnyRepository(error)) return [];
    throw new GitReadFailure();
  }
}

/** The main worktree of the repository the directory belongs to; undefined when it is no git repository. */
export async function mainWorktreeOf(directory: string, env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  return (await listedWorktreesOf(directory, env))[0]?.path;
}

/** Every worktree of the repository `repoPath` belongs to, the main one first. A directory that is not a repository has none. */
export async function listRepoWorktrees(input: InventoryInput): Promise<RepoWorktree[]> {
  const listing = await listedWorktreesOf(input.repoPath, input.env);
  const mainPath = listing[0]?.path;
  if (mainPath === undefined) return [];
  const unreachableRoot = isWorktreesRootReachable(input.worktreesRoot) ? undefined : worktreesRootTargetOf(input.worktreesRoot);
  return Promise.all(listing.map(async (listed, index): Promise<RepoWorktree> => {
    const identity = { repoPath: mainPath, path: listed.path, branch: listed.branch, head: listed.head, isMain: index === 0, isDetached: listed.isDetached, isLocked: listed.isLocked };
    const isUnreachable = unreachableRoot !== undefined && !identity.isMain && canonicalPathOf(listed.path).startsWith(`${unreachableRoot}${sep}`);
    // git reads such a folder as gone or outside the root: neither is known, so it is not provably clean.
    if (isUnreachable) return { ...identity, isPrunable: false, isDirty: true, isStatusUnknown: true, hasInitializedSubmodules: false, isUnderWorktreesRoot: true, isUnreachable };
    const hasDirectory = !listed.isPrunable && !listed.isBare && isDirectory(listed.path);
    const state = hasDirectory ? await workingTreeState(listed.path, input.env) : { isDirty: false, isStatusUnknown: false };
    return {
      ...identity,
      isPrunable: listed.isPrunable, ...state,
      hasInitializedSubmodules: hasDirectory && await hasInitializedSubmodules(listed.path, input.env),
      isUnderWorktreesRoot: (listed.isPrunable ? isMissingPathWithin : isPathWithin)(listed.path, input.worktreesRoot),
    };
  }));
}

/** The first reason, in this order, why the worktree must stay; undefined when it can be removed. */
export function notRemovableReasonOf(worktree: RepoWorktree & { isInUse?: boolean }): WorktreeRefusalReason | undefined {
  if (worktree.isMain) return 'main';
  if (worktree.isUnreachable) return 'removal_refused';
  if (!worktree.isUnderWorktreesRoot) return 'outside_root';
  // The advice for a missing worktree is to delete its directory: a session still working there is named first.
  if (worktree.isPrunable) return worktree.isInUse ? 'in_use' : 'missing';
  if (worktree.isLocked) return 'locked';
  if (worktree.isDetached) return 'detached';
  if (worktree.isInUse) return 'in_use';
  if (worktree.isStatusUnknown) return 'status_failed';
  if (worktree.isDirty) return 'dirty';
  if (worktree.hasInitializedSubmodules) return 'submodules';
  return undefined;
}

const REMOTE_TRACKING_REF_PREFIX = 'refs/remotes/';
/** `symbolic-ref --quiet` exits with this status when the name is not a symbolic ref. */
const NOT_A_SYMBOLIC_REF_STATUS = 1;

export type UpstreamState = 'fully_pushed' | 'unpushed_commits' | 'no_upstream' | 'upstream_gone';

/** Rethrows a missing git as it is; any other failure of a read is a `GitReadFailure`. */
const asReadFailure = (error: unknown): never => {
  if (error instanceof WorktreeError) throw error;
  throw new GitReadFailure();
};

/**
 * Tells a ref that `rev-parse` does not resolve because it is not there from one it cannot read: false when `for-each-ref` lists the ref
 * or names it on stderr, or when `symbolic-ref` answers for it. A dangling symbolic link that leads outside `refs/` reads as absent.
 */
async function isAbsentRef(ref: string, gitOptions: GitRunOptions): Promise<boolean> {
  const untranslatedOptions = { ...gitOptions, env: { ...gitOptions.env, LC_ALL: 'C' } };
  const { stdout, stderr } = await run(['for-each-ref', '--format=%(refname)', '--', ref], untranslatedOptions).catch(asReadFailure);
  const isListed = stdout.split('\n').includes(ref);
  const isNamedInWarning = stderr.split('\n').some((line) => line.split(' ').includes(ref));
  if (isListed || isNamedInWarning) return false;
  try {
    await run(['symbolic-ref', '--quiet', ref], gitOptions);
    return false;
  } catch (error) {
    const isNotSymbolic = (error as { code?: unknown }).code === NOT_A_SYMBOLIC_REF_STATUS;
    return isNotSymbolic ? true : asReadFailure(error);
  }
}

/**
 * Where the commits of the worktree branch stand against its remote upstream, judged on the remote-tracking ref as last fetched. A local
 * upstream counts as none; a remote one that vanished is `upstream_gone`. Throws `git_unavailable` when git fails to answer, including
 * for a remote-tracking ref that is there and cannot be read.
 */
export async function upstreamStateOf(worktree: RepoWorktree, env?: NodeJS.ProcessEnv): Promise<UpstreamState> {
  if (worktree.branch === null) return 'no_upstream';
  const branchRef = `refs/heads/${worktree.branch}`;
  const gitOptions = { cwd: worktree.repoPath, env: gitEnvironment(env), timeoutMs: STATUS_TIMEOUT_MS };
  const { stdout } = await run(['for-each-ref', '--format=%(upstream)', '--', branchRef], gitOptions).catch(asReadFailure);
  const upstreamRef = stdout.trim();
  const hasRemoteUpstream = upstreamRef.startsWith(REMOTE_TRACKING_REF_PREFIX);
  if (!hasRemoteUpstream) return 'no_upstream';
  const upstreamCommit = await findRevision({ ...gitOptions, repoPath: worktree.repoPath, revision: `${upstreamRef}^{commit}` });
  if (upstreamCommit === undefined) {
    if (await isAbsentRef(upstreamRef, gitOptions)) return 'upstream_gone';
    throw new GitReadFailure();
  }
  const { stdout: unpushedCount } = await run(['rev-list', '--count', `${upstreamRef}..${branchRef}`], gitOptions).catch(asReadFailure);
  return unpushedCount.trim() === '0' ? 'fully_pushed' : 'unpushed_commits';
}

/** Whether every commit of the worktree branch is on its remote upstream. A local, missing or vanished upstream counts as none. */
export async function pushStateOf(worktree: RepoWorktree, env?: NodeJS.ProcessEnv): Promise<'fully_pushed' | 'unpushed_commits' | 'no_upstream'> {
  const upstreamState = await upstreamStateOf(worktree, env);
  return upstreamState === 'upstream_gone' ? 'no_upstream' : upstreamState;
}

/** How many commits of the worktree HEAD are not reachable from the given commit; `unknown` when git cannot tell (the commit is not in this repository). */
export async function commitsBeyondOf(worktree: RepoWorktree, commit: string, env?: NodeJS.ProcessEnv): Promise<number | 'unknown'> {
  const isFullSha = /^[0-9a-f]{40}$/.test(commit);
  if (!isFullSha || worktree.branch === null) return 'unknown';
  const gitOptions = { cwd: worktree.repoPath, env: gitEnvironment(env), timeoutMs: STATUS_TIMEOUT_MS };
  try {
    await run(['cat-file', '-e', `${commit}^{commit}`], gitOptions);
    const { stdout } = await run(['rev-list', '--count', `${commit}..refs/heads/${worktree.branch}`], gitOptions);
    return Number(stdout.trim());
  } catch (error) {
    if ((error as { code?: unknown }).code === 'git_unavailable') throw error;
    return 'unknown';
  }
}

const REFUSAL_TEXT: Record<Exclude<WorktreeRefusalReason, 'in_use'>, { message: string; hint: string }> = {
  main: { message: 'the main worktree cannot be removed.', hint: 'Remove a linked worktree instead.' },
  outside_root: { message: 'only worktrees that OpenFleet created can be removed.', hint: 'Remove it with git, from its repository.' },
  // git lists a worktree as prunable both when its directory is gone and when the directory has lost its .git file; it refuses to remove the latter.
  missing: { message: 'git finds no worktree in this directory: it is gone or has lost its .git file.', hint: 'Save any files left in it, delete the directory if it is still there, then run git worktree remove <path> in its repository: it drops that registration only.' },
  locked: { message: 'the worktree is locked.', hint: 'Unlock it with git first.' },
  detached: { message: 'the worktree has a detached HEAD: its commits would be lost.', hint: 'Check out a branch in it first.' },
  status_failed: { message: 'the worktree state cannot be read.', hint: 'Retry; check the worktree with git status.' },
  dirty: { message: 'the worktree has uncommitted or untracked files.', hint: 'Commit or stash them first.' },
  submodules: { message: 'the worktree has initialized submodules.', hint: 'Deinitialize them first.' },
  removal_refused: { message: 'git refused to remove the worktree.', hint: 'Check it with git status.' },
};

/** A folder that goes away during a removal may be on a volume that comes back: the hint advises against removing anything. */
function folderNotThereError(): OpenFleetError {
  return new OpenFleetError('constraint_violation', 'the worktree folder is not there now: nothing was removed.', { hint: 'Do not remove or prune anything: check that the worktrees folder is mounted and readable.', detail: { reason: 'missing' } });
}

const unknownStateRefusals = new WeakSet<OpenFleetError>();

/** Whether the refusal is of a worktree whose state cannot be known for now. */
export const isUnknownStateRefusal = (error: OpenFleetError): boolean => unknownStateRefusals.has(error);

export function unknownStateError(): OpenFleetError {
  const error = new OpenFleetError(
    'constraint_violation',
    'OpenFleet cannot reach its worktrees folder for now (permissions, an unmounted volume, or a renamed, missing or empty folder), so the state of this worktree is unknown. Nothing was removed.',
    { hint: 'Do not remove or prune anything: check that the worktrees folder is mounted and readable.', detail: { reason: 'removal_refused' } },
  );
  unknownStateRefusals.add(error);
  return error;
}

function refusalFor(reason: WorktreeRefusalReason, liveSessionId: string | undefined): OpenFleetError {
  if (reason === 'in_use') {
    return new OpenFleetError('directory_in_use', 'a live session works in this worktree.', { hint: 'Close the session first.', detail: { reason, ...(liveSessionId && { sessionId: liveSessionId }) } });
  }
  const { message, hint } = REFUSAL_TEXT[reason];
  return new OpenFleetError('constraint_violation', message, { hint, detail: { reason } });
}

function projectUnverifiedError(): OpenFleetError {
  return new OpenFleetError('constraint_violation', 'the daemon cannot confirm that your project created this worktree.', {
    hint: 'Leave it in place and tell the human which worktree it is.',
    detail: { reason: 'project_unverified' },
  });
}

/** Answers, each time it is called, whether the worktree's marker names the required project; always true when none is required. */
async function projectCheckOf({ requiredProject, env }: RemoveWorktreeInput, worktreePath: string): Promise<() => boolean> {
  if (!requiredProject) return () => true;
  // git cannot be started in a missing directory, and that failure reads as a missing git.
  const markerPath = isDirectory(worktreePath) ? await findProjectMarkerPath({ worktreePath, env }) : undefined;
  return () => markerPath !== undefined && requiredProject.id !== undefined && projectIdInMarker(markerPath) === requiredProject.id;
}

const partialRemovals = new WeakSet<OpenFleetError>();

/** Whether the refusal is of a removal that leaves part of the worktree on disk. */
export const isPartialRemoval = (error: OpenFleetError): boolean => partialRemovals.has(error);

function partialRemovalError(message: string, hint: string): OpenFleetError {
  const error = new OpenFleetError('constraint_violation', message, { hint, detail: { reason: 'removal_refused' } });
  partialRemovals.add(error);
  return error;
}

/** A half-removed worktree lists as dirty, whose advice is to commit: this message says the opposite first. */
function stoppedRemovalError(): OpenFleetError {
  return partialRemovalError(
    'do not commit what is left: git was stopped while removing the worktree, which may be half removed, and the missing files would be committed as deletions.',
    'First save files to keep (git status there; if it fails, look through the directory). Then delete the directory and run git worktree remove <path> in the repository. The branch is kept.',
  );
}

/** git dropped the worktree from its list, so no git command reads what remains in the directory. */
function unregisteredLeftoverError(): OpenFleetError {
  return partialRemovalError(
    'do not commit what is left: git removed only part of the worktree, files remain, and git no longer lists it as a worktree.',
    'First save any files to keep. Then delete the directory; if the system refuses, make it writable first. The branch is kept.',
  );
}

/** True only when git answers its list and the worktree is not on it while its directory is still there. */
async function isLeftUnregistered(worktree: RepoWorktree, env: NodeJS.ProcessEnv | undefined): Promise<boolean> {
  if (!isDirectory(worktree.path)) return false;
  const listing = await listedWorktreesOf(worktree.repoPath, env).catch(() => undefined);
  return listing !== undefined && !listing.some((listed) => listed.path === worktree.path);
}

async function failedRemovalError(error: unknown, worktree: RepoWorktree, env: NodeJS.ProcessEnv | undefined): Promise<OpenFleetError> {
  const wasGitStopped = Boolean((error as { signal?: unknown }).signal);
  if (wasGitStopped) return stoppedRemovalError();
  const isDirectoryLeftUnregistered = await isLeftUnregistered(worktree, env);
  return isDirectoryLeftUnregistered ? unregisteredLeftoverError() : refusalFor('removal_refused', undefined);
}

async function countIgnoredFiles(worktreePath: string, env: NodeJS.ProcessEnv | undefined): Promise<number | undefined> {
  try {
    const { stdout } = await run(['ls-files', '--others', '--ignored', '--exclude-standard', '-z'], { cwd: worktreePath, env: gitEnvironment(env), timeoutMs: STATUS_TIMEOUT_MS, maxBufferBytes: MAX_LISTING_BYTES });
    return stdout.split(NUL).filter((file) => file !== '').length;
  } catch {
    return undefined;
  }
}

export interface RemoveWorktreeInput extends InventoryInput {
  worktreePath: string;
  /** When set, only a worktree whose marker names this project is removed; an undefined id removes nothing. */
  requiredProject?: { id: string | undefined };
  /** The id of a live session working in the given worktree, when there is one. */
  findLiveSessionIn?: (worktree: RepoWorktree) => string | undefined;
  /** Runs once every check passed, right before git is asked to remove: lets a test change the worktree in that window. */
  afterChecks?: () => void;
  /** Read synchronously, after every check and the ignored files count, immediately before git is spawned; false refuses the removal. */
  isStillAllowed?: () => boolean;
  /** How long git may take to delete the worktree before it is stopped. */
  removalTimeoutMs?: number;
}

/**
 * Removes one linked worktree of the repository, or refuses with the reason. Git is asked without --force, so it re-checks the
 * working tree itself at the last moment; the branch is never deleted. Ignored files go with the directory and are counted.
 */
export async function removeWorktree(input: RemoveWorktreeInput): Promise<RemovedWorktree> {
  const target = canonicalPathOf(input.worktreePath);
  const worktrees = await listRepoWorktrees(input);
  const worktree = worktrees.find((candidate) => canonicalPathOf(candidate.path) === target);
  if (!worktree) throw new OpenFleetError('not_found', 'the worktree does not exist.');
  if (worktree.isUnreachable) throw unknownStateError();

  const liveSessionId = input.findLiveSessionIn?.(worktree);
  const refusalReason = notRemovableReasonOf({ ...worktree, isInUse: liveSessionId !== undefined });
  const isNeverRemovable = refusalReason === 'main' || refusalReason === 'outside_root';
  if (isNeverRemovable) throw refusalFor(refusalReason, liveSessionId);

  // Before any refusal about its state: nothing about another project's worktree is told.
  const isCreatedForRequiredProject = await projectCheckOf(input, worktree.path);
  if (!isCreatedForRequiredProject()) throw projectUnverifiedError();
  if (refusalReason) throw refusalFor(refusalReason, liveSessionId);

  input.afterChecks?.();
  const ignoredFileCount = await countIgnoredFiles(worktree.path, input.env);
  if (!isCreatedForRequiredProject()) throw projectUnverifiedError();
  // git drops the registration of a folder that is not there: one that went away since the checks, as with its volume, is left registered.
  if (!isDirectory(worktree.path)) throw folderNotThereError();
  const isRefusedAtTheLastMoment = input.isStillAllowed?.() === false;
  if (isRefusedAtTheLastMoment) throw refusalFor('removal_refused', undefined);
  try {
    await run(['worktree', 'remove', '--', worktree.path], { cwd: worktree.repoPath, env: gitEnvironment(input.env), timeoutMs: input.removalTimeoutMs ?? REMOVAL_TIMEOUT_MS });
  } catch (error) {
    if ((error as { code?: unknown }).code === 'git_unavailable') throw error;
    throw await failedRemovalError(error, worktree, input.env);
  }
  return { removed: worktree.path, branch: worktree.branch, ...(ignoredFileCount !== undefined && { ignoredFileCount }) };
}
