import { execFile } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { childEnvironmentForGit } from '../process/childEnvironment.js';
import { repositoryIdOf } from '../process/sharedCargoTarget.js';
import { maskedSecrets } from '../redact.js';
import { isLinkedWorktreeRoot } from './linkedWorktree.js';
import { runGitInProcessGroup } from './processGroupGit.js';

const runExecFile = promisify(execFile);

// Every hook git triggers (post-checkout, post-commit, …) inherits this env, so a raw
// process.env pass-through would hand a hook planted in the caller's own repo the daemon's
// host-identity markers (SCAPE_EDIT_CAP, session ids, …) on the next worktree operation.
export interface GitRunOptions { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; maxBufferBytes?: number }

const GIT_LOOKUP_TIMEOUT_MS = 30_000;

/** Every call is bounded: one that names no `timeoutMs` gets the lookup bound. */
export async function run(args: string[], options: GitRunOptions): Promise<{ stdout: string; stderr: string }> {
  const { timeoutMs = GIT_LOOKUP_TIMEOUT_MS } = options;
  try {
    return await runExecFile('git', args, {
      cwd: options.cwd, env: childEnvironmentForGit(options.env ?? process.env), timeout: timeoutMs, maxBuffer: options.maxBufferBytes, killSignal: 'SIGKILL',
    });
  } catch (error) {
    // The caller checked the cwd exists, so a spawn ENOENT means the git binary itself is not on the PATH.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw gitMissing();
    throw error;
  }
}

export class WorktreeError extends Error {
  constructor(public readonly code: 'invalid_branch' | 'invalid_base_ref' | 'exists' | 'git_failed' | 'directory_missing' | 'git_unavailable', message: string, public readonly hint?: string) {
    super(message);
  }
}

const unfinishedAdds = new WeakSet<WorktreeError>();

/** Whether `git worktree add` was stopped before it ended: part of the worktree may be on disk. */
export const isUnfinishedAdd = (error: WorktreeError): boolean => unfinishedAdds.has(error);

const gitMissing = (): WorktreeError => new WorktreeError('git_unavailable', 'git is not available to the daemon.');

const SAFE_BRANCH = /^[A-Za-z0-9._][A-Za-z0-9._\/-]*$/;
// git writes refs/heads/<name>.lock, and that file name hits the 255-character filename limit past 250.
const MAX_BRANCH_NAME_CHARS = 250;
const LOCK_SUFFIX = '.lock';

/** Mirrors the `git check-ref-format` rules that the safe character set does not already rule out. */
export function isValidBranchName(branchName: string): boolean {
  const isWithinLengthCap = branchName.length <= MAX_BRANCH_NAME_CHARS;
  if (!isWithinLengthCap || !SAFE_BRANCH.test(branchName)) return false;
  const hasConsecutiveDots = branchName.includes('..');
  const endsWithDot = branchName.endsWith('.');
  const hasRefusedComponent = branchName.split('/').some((component) => component === '' || component.startsWith('.') || component.endsWith(LOCK_SUFFIX));
  return !hasConsecutiveDots && !endsWithDot && !hasRefusedComponent;
}

export interface GitTimeouts { lookupMs: number; worktreeAddMs: number }

// A legitimate post-checkout hook may install dependencies, so `worktree add` gets minutes.
const GIT_WORKTREE_ADD_TIMEOUT_MS = 10 * 60_000;

// The instruction comes first: the caller's answer is cut to a length that a long branch or path exceeds.
// The answer shortens the OpenFleet home to "~", which reads as the user home: the directory is named relative to the OpenFleet home instead.
const unfinishedWorktreeAdd = ({ cause, worktreePath, createsBranch }: { cause: 'git timed out' | 'the daemon stopped git'; worktreePath: string; createsBranch: boolean }) => {
  const directoryInOpenFleetHome = `${basename(dirname(worktreePath))}/${basename(worktreePath)}`;
  // The directory name already spells the branch: naming the branch again would push both past the cut.
  const leftoverBranch = createsBranch ? ' and its new branch' : '';
  const failure = new WorktreeError(
    'git_unavailable',
    `Check what it left before retrying: ${cause}. Do not work or push there: hooks, overlay and post-create setup are missing. A hook may still be running. It may have left ${directoryInOpenFleetHome} in the OpenFleet home${leftoverBranch}.`,
    'Find its path with git worktree list. Save files to keep, run git worktree remove <path> with no option. If git refuses, never force: leave it, tell a human. Else recreate without base_ref.',
  );
  unfinishedAdds.add(failure);
  return failure;
};

const isDirectory = (path: string): boolean => existsSync(path) && statSync(path).isDirectory();

// The log keeps the start of an error, and git says why it failed at the end of its output, after anything a hook prints.
const LOGGED_GIT_OUTPUT_CHARS = 2000;
// How far from the end secrets are looked for: far wider than what is kept, so a credential cut by the start of this window is not part of the kept end.
const SCANNED_GIT_OUTPUT_CHARS = 16_000;

/** A cut inside a line could leave part of a home path or of a credential, which the logger no longer recognises. */
const lastWholeLines = (text: string, maxChars: number): string => {
  if (text.length <= maxChars) return text;
  const cutWithPreviousChar = text.slice(-maxChars - 1);
  const firstBreak = cutWithPreviousChar.indexOf('\n');
  return firstBreak === -1 ? '' : cutWithPreviousChar.slice(firstBreak + 1);
};

/** Keeps the command line and the last lines git and its hooks printed. */
const shortenedGitFailure = (message: string): string => {
  if (message.length <= LOGGED_GIT_OUTPUT_CHARS) return message;
  const [commandLine = '', ...outputLines] = message.split('\n');
  const output = outputLines.join('\n').trimEnd();
  const maskedOutput = maskedSecrets(lastWholeLines(output, SCANNED_GIT_OUTPUT_CHARS));
  const keptEnd = lastWholeLines(maskedOutput, LOGGED_GIT_OUTPUT_CHARS);
  const end = keptEnd || `[${output.length} characters of output left out: its last line is too long to keep]`;
  return [maskedSecrets(commandLine), '…', end].join('\n');
};

const INVALID_BASE_REF_MESSAGE = 'base_ref must be the name of a branch or tag, or a commit sha, that already exists in this repository.';
const refuseBaseRef = (): never => { throw new WorktreeError('invalid_base_ref', INVALID_BASE_REF_MESSAGE); };

/** A plain branch, tag or sha spelling: no leading dash, no revision syntax (~ ^ : @ and the `..` range), no whitespace or control character. */
const isPlainRefSpelling = (baseRef: string): boolean => {
  const isWithinLengthCap = baseRef.length <= MAX_BRANCH_NAME_CHARS;
  const isRangeExpression = baseRef.includes('..');
  return isWithinLengthCap && SAFE_BRANCH.test(baseRef) && !isRangeExpression;
};

/** Returns the commit sha the ref names; refuses a ref that is malformed or does not resolve to a commit of the repository. */
async function resolveBaseRefCommit(input: { repoPath: string; baseRef: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<string> {
  if (!isPlainRefSpelling(input.baseRef)) return refuseBaseRef();
  const commit = await findRevision({ repoPath: input.repoPath, revision: `${input.baseRef}^{commit}`, env: input.env, timeoutMs: input.timeoutMs });
  return commit ?? refuseBaseRef();
}

const MAX_FOLDER_NAME_CHARS = 255;
const REPOSITORY_TAG_CHARS = 8;

/** The branch's folder name plus a tag that only this repository has, cut to the filename limit. */
const folderOfRepository = (branchFolderName: string, repoCommonDir: string): string => {
  const repositoryTag = repositoryIdOf(repoCommonDir).slice(0, REPOSITORY_TAG_CHARS);
  return `${branchFolderName.slice(0, MAX_FOLDER_NAME_CHARS - REPOSITORY_TAG_CHARS - 1)}-${repositoryTag}`;
};

/**
 * The folder named after the branch, unless a worktree of another repository holds it: this repository then gets its own.
 * A repository that already has its own folder keeps it, so asking again is refused even once the branch folder is free.
 */
async function worktreeFolderFor(input: { repoPath: string; branchName: string; worktreesRoot: string; timeoutMs?: number }): Promise<string> {
  const branchFolderName = input.branchName.replaceAll('/', '-');
  const branchFolder = join(input.worktreesRoot, branchFolderName);
  const repoCommonDir = await gitCommonDir(input.repoPath, input.timeoutMs);
  if (repoCommonDir === undefined) return branchFolder;

  const ownFolder = join(input.worktreesRoot, folderOfRepository(branchFolderName, repoCommonDir));
  if (existsSync(ownFolder)) return ownFolder;
  if (!isLinkedWorktreeRoot(branchFolder)) return branchFolder;

  // A folder that git cannot read is left to the `exists` refusal.
  const holderCommonDir = await gitCommonDir(branchFolder, input.timeoutMs).catch(readFailureOrRethrow);
  const isHeldByAnotherRepository = typeof holderCommonDir === 'string' && holderCommonDir !== repoCommonDir;
  return isHeldByAnotherRepository ? ownFolder : branchFolder;
}

export async function createWorktree(input: { repoPath: string; branchName: string; worktreesRoot: string; baseRef?: string; env?: NodeJS.ProcessEnv; timeouts?: Partial<GitTimeouts> }): Promise<{ path: string; branch: string }> {
  const lookupTimeoutMs = input.timeouts?.lookupMs;
  const worktreeAddTimeoutMs = input.timeouts?.worktreeAddMs ?? GIT_WORKTREE_ADD_TIMEOUT_MS;
  if (!isValidBranchName(input.branchName)) throw new WorktreeError('invalid_branch', `invalid branch name: ${input.branchName}`);
  if (!isDirectory(input.repoPath)) throw new WorktreeError('directory_missing', 'the repository directory does not exist.');

  const worktreePath = await worktreeFolderFor({ ...input, timeoutMs: lookupTimeoutMs });
  if (existsSync(worktreePath)) throw new WorktreeError('exists', `worktree already exists: ${worktreePath}`);

  const branchExists = (await findRevision({ repoPath: input.repoPath, revision: `refs/heads/${input.branchName}`, env: input.env, timeoutMs: lookupTimeoutMs })) !== undefined;
  const hasBaseRef = input.baseRef !== undefined;
  if (hasBaseRef && branchExists) throw new WorktreeError('invalid_base_ref', 'base_ref only applies to a new branch: this branch already exists.');
  const baseCommit = hasBaseRef ? await resolveBaseRefCommit({ repoPath: input.repoPath, baseRef: input.baseRef!, env: input.env, timeoutMs: lookupTimeoutMs }) : undefined;
  const newBranchArgs = baseCommit === undefined
    ? ['worktree', 'add', '-b', input.branchName, '--', worktreePath]
    : ['worktree', 'add', '-b', input.branchName, '--', worktreePath, baseCommit];
  const args = branchExists
    ? ['worktree', 'add', '--', worktreePath, input.branchName]
    : newBranchArgs;
  const failure = await runGitInProcessGroup(args, { cwd: input.repoPath, env: childEnvironmentForGit(input.env ?? process.env), timeoutMs: worktreeAddTimeoutMs });
  if (failure?.isGitMissing) throw gitMissing();
  if (failure?.isTimedOut) throw unfinishedWorktreeAdd({ cause: 'git timed out', worktreePath, createsBranch: !branchExists });
  if (failure?.isStoppedByDaemon) throw unfinishedWorktreeAdd({ cause: 'the daemon stopped git', worktreePath, createsBranch: !branchExists });
  if (failure) throw new WorktreeError('git_failed', shortenedGitFailure(failure.message));
  return { path: worktreePath, branch: input.branchName };
}

const NOT_A_REPOSITORY = /not a git repository/;
// `rev-parse --verify --quiet` exits with this status when the revision names nothing.
const NO_SUCH_REVISION_STATUS = 1;
/** git runs but cannot read this repository; other repositories may still answer. */
export class GitReadFailure extends WorktreeError {
  constructor() {
    super('git_unavailable', 'git failed while reading the repository.');
  }
}

/** git reads the candidate of a same-repository check and fails on the path it is compared with. */
export class KnownRepositoryReadFailure extends GitReadFailure {}

/** A `catch` handler that answers the read failure as a value and lets every other error through. */
export const readFailureOrRethrow = (error: unknown): GitReadFailure => {
  if (error instanceof GitReadFailure) return error;
  throw error;
};
export const isOutsideAnyRepository = (error: unknown): boolean => NOT_A_REPOSITORY.test((error as { stderr?: string }).stderr ?? '');

/** Returns the sha the revision names, or undefined when it names nothing; throws `git_unavailable` when git fails to answer. */
export async function findRevision(input: { repoPath: string; revision: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<string | undefined> {
  try {
    // LC_ALL=C keeps git's "not a git repository" untranslated.
    const { stdout } = await run(['rev-parse', '--verify', '--quiet', '--end-of-options', input.revision], { cwd: input.repoPath, env: { ...(input.env ?? process.env), LC_ALL: 'C' }, timeoutMs: input.timeoutMs });
    return stdout.trim();
  } catch (error) {
    if (error instanceof WorktreeError) throw error;
    const isMissingRevision = (error as { code?: unknown }).code === NO_SUCH_REVISION_STATUS;
    if (isMissingRevision || isOutsideAnyRepository(error)) return undefined;
    throw new GitReadFailure();
  }
}

export async function sameGitRepository(knownPath: string, candidatePath: string, options: { timeouts?: Partial<Pick<GitTimeouts, 'lookupMs'>> } = {}): Promise<boolean> {
  const lookupTimeoutMs = options.timeouts?.lookupMs;
  // The candidate is read first: outside any repository it matches nothing, even when git fails on the known path.
  const candidateCommonDir = await gitCommonDir(candidatePath, lookupTimeoutMs);
  if (candidateCommonDir === undefined) return false;
  const knownCommonDir = await gitCommonDir(knownPath, lookupTimeoutMs).catch((error: unknown) => {
    if (error instanceof GitReadFailure) throw new KnownRepositoryReadFailure();
    throw error;
  });
  return candidateCommonDir === knownCommonDir;
}

/** Returns undefined for a path that is no git repository; throws `git_unavailable` when git is not found or fails for another reason. */
async function gitCommonDir(cwd: string, timeoutMs: number | undefined): Promise<string | undefined> {
  // A missing cwd fails the spawn with the same ENOENT as a missing git binary.
  if (!isDirectory(cwd)) return undefined;
  try {
    // LC_ALL=C keeps git's "not a git repository" untranslated.
    const { stdout } = await run(['rev-parse', '--git-common-dir'], { cwd, env: { ...process.env, LC_ALL: 'C' }, timeoutMs });
    // realpathSync canonicalizes the result so two spellings of the same cwd (e.g. a raw session
    // directory vs. its realpath'd form) still compare equal — otherwise a caller stored with one
    // spelling could never match a repo_path/directory given with the other.
    return realpathSync(resolve(cwd, stdout.trim()));
  } catch (error) {
    if (error instanceof WorktreeError) throw error;
    if (isOutsideAnyRepository(error)) return undefined;
    throw new GitReadFailure();
  }
}

// Both paths must exist: fs.realpathSync.native resolves symlinks and ".." components as the OS does, in
// the order they appear, which a lexical path.resolve() cannot — a resolve() placed in front of it would
// lexically collapse a candidate like "root/link/.." back inside root before the symlink is ever followed,
// silently undoing the whole guard. Node's own (non-native) realpathSync reimplementation has the same
// blind spot for some inputs, so both paths go through the native binding with nothing lexical first.
export function isPathWithin(candidate: string, root: string): boolean {
  try {
    return isRelativePathInside(relative(realpathSync.native(root), realpathSync.native(candidate)));
  } catch {
    return false;
  }
}

/** For a candidate that no longer exists on disk, so no symlink can be followed: only the root is resolved. */
export function isMissingPathWithin(candidate: string, root: string): boolean {
  try {
    return isRelativePathInside(relative(realpathSync.native(root), resolve(candidate)));
  } catch {
    return false;
  }
}

const isRelativePathInside = (relativePath: string): boolean =>
  relativePath === '' || (relativePath !== '..' && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath));
