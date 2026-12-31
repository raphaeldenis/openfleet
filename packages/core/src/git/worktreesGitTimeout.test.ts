import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { describeError } from '../errors/describeError.js';
import { childEnvironmentForGit } from '../process/childEnvironment.js';
import { makeRepo } from './testRepo.js';
import { createWorktreeWithHook } from './worktreeCreation.js';
import { createWorktree, sameGitRepository } from './worktrees.js';

// Wide enough for the real git commands that must finish within it on a loaded machine.
const WORKTREE_ADD_BOUND_MS = 15_000;
const ANSWERING_LOOKUP_BOUND_MS = 10_000;
// For a git that is blocked from its first read.
const BLOCKED_LOOKUP_BOUND_MS = 1_000;
const TEST_TIMEOUT_MS = 60_000;

const releases: Array<() => void> = [];
afterEach(() => {
  try {
    releases.splice(0).forEach((release) => release());
  } finally {
    vi.unstubAllEnvs();
  }
});

const aWorktreesRoot = () => mkdtempSync(join(tmpdir(), 'of-wt-'));
const git = (repoPath: string, ...args: string[]) => execFileSync('git', args, { cwd: repoPath, env: childEnvironmentForGit(process.env), encoding: 'utf8' });

/** Once the test is over, kills the process that recorded its id in `pidFile`, if any did. */
function killRecordedProcessAfterTheTest(pidFile: string): void {
  releases.push(() => {
    if (!existsSync(pidFile)) return;
    try {
      process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL');
    } catch {
      // stopped with git, or already over
    }
  });
}

/** Installs a post-checkout hook whose body records in `$PIDFILE` the process to kill once the test is over. */
function installHook(repoPath: string, body: string): void {
  const pidFile = join(mkdtempSync(join(tmpdir(), 'of-hook-pid-')), 'pid');
  const hookPath = join(repoPath, '.git', 'hooks', 'post-checkout');
  writeFileSync(hookPath, `#!/bin/sh\nPIDFILE="${pidFile}"\n${body}\n`);
  chmodSync(hookPath, 0o755);
  killRecordedProcessAfterTheTest(pidFile);
}

/** A config include that blocks every git reading it, on a FIFO that nothing writes to; the repository is readable again once the test is over. */
function blockingInclude(repoPath: string): { configPath: string; include: string } {
  const fifo = join(mkdtempSync(join(tmpdir(), 'of-fifo-')), 'blocking-config');
  execFileSync('mkfifo', [fifo]);
  const configPath = join(repoPath, '.git', 'config');
  const readableConfig = readFileSync(configPath, 'utf8');
  releases.push(() => {
    writeFileSync(configPath, readableConfig);
    try {
      closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
    } catch {
      // no git is waiting on the FIFO
    }
  });
  return { configPath, include: `[include]\n\tpath = ${fifo}\n` };
}

function blockGitReads(repoPath: string): void {
  const { configPath, include } = blockingInclude(repoPath);
  appendFileSync(configPath, include);
}

/** Git answers until the worktree is added, then blocks: the post-checkout hook adds the blocking include. */
function blockGitReadsOnceTheWorktreeIsAdded(repoPath: string): void {
  const { configPath, include } = blockingInclude(repoPath);
  const includeFile = join(mkdtempSync(join(tmpdir(), 'of-include-')), 'include');
  writeFileSync(includeFile, include);
  installHook(repoPath, `cat "${includeFile}" >> "${configPath}"`);
}

describe('git lookups that do not finish after the worktree is added', () => {
  it('keeps the creation, without a warning, when the hooks directory lookup does not answer', async () => {
    const repoPath = makeRepo();
    const worktreesRoot = aWorktreesRoot();
    blockGitReadsOnceTheWorktreeIsAdded(repoPath);

    const created = await createWorktreeWithHook({ repoPath, branchName: 'task/blocked-hooks-path', worktreesRoot, timeouts: { lookupMs: ANSWERING_LOOKUP_BOUND_MS } });

    expect(created).toEqual({ path: join(worktreesRoot, 'task-blocked-hooks-path'), branch: 'task/blocked-hooks-path' });
  }, TEST_TIMEOUT_MS);

  it('keeps the creation, with overlay_unavailable, when the exclude file lookup does not answer', async () => {
    const repoPath = makeRepo();
    const worktreesRoot = aWorktreesRoot();
    const overlay = { directory: join(mkdtempSync(join(tmpdir(), 'of-overlay-')), 'project') };
    blockGitReadsOnceTheWorktreeIsAdded(repoPath);

    const created = await createWorktreeWithHook({ repoPath, branchName: 'task/blocked-overlay', worktreesRoot, overlay, timeouts: { lookupMs: ANSWERING_LOOKUP_BOUND_MS } });

    expect(created.warnings).toEqual([{ type: 'overlay_unavailable' }]);
  }, TEST_TIMEOUT_MS);
});

describe('git lookups that do not finish', () => {
  it('answers git_unavailable to a worktree creation, and creates nothing', async () => {
    const repoPath = makeRepo();
    const worktreesRoot = aWorktreesRoot();
    blockGitReads(repoPath);

    const creation = createWorktree({ repoPath, branchName: 'task/blocked-lookup', worktreesRoot, timeouts: { lookupMs: BLOCKED_LOOKUP_BOUND_MS } });

    await expect(creation).rejects.toMatchObject({ code: 'git_unavailable' });
    expect(existsSync(join(worktreesRoot, 'task-blocked-lookup'))).toBe(false);
  }, TEST_TIMEOUT_MS);

  it('answers git_unavailable to the same-repository check', async () => {
    const repoPath = makeRepo();
    blockGitReads(repoPath);

    const check = sameGitRepository(repoPath, repoPath, { timeouts: { lookupMs: BLOCKED_LOOKUP_BOUND_MS } });

    await expect(check).rejects.toMatchObject({ code: 'git_unavailable' });
  }, TEST_TIMEOUT_MS);
});

describe('createWorktree with a hook that prints a lot', () => {
  it('creates the worktree when a successful hook prints more than 1 MiB', async () => {
    const repoPath = makeRepo();
    const worktreesRoot = aWorktreesRoot();
    installHook(repoPath, "head -c 2097152 /dev/zero | tr '\\0' x >&2");

    const created = await createWorktree({ repoPath, branchName: 'task/chatty-hook', worktreesRoot });

    expect(created.path).toBe(join(worktreesRoot, 'task-chatty-hook'));
  }, TEST_TIMEOUT_MS);
});

/** A `git worktree add` stopped by its bound, with the worktrees root inside the OpenFleet home as the daemon lays it out, and the answer a caller reads. */
async function stoppedAdd({ branchName, isExistingBranch = false }: { branchName: string; isExistingBranch?: boolean }) {
  const openFleetHome = mkdtempSync(join(tmpdir(), 'of-home-'));
  vi.stubEnv('OPENFLEET_HOME', openFleetHome);
  const worktreesRoot = join(openFleetHome, 'worktrees');
  mkdirSync(worktreesRoot);
  const repoPath = makeRepo();
  if (isExistingBranch) git(repoPath, 'branch', branchName);
  installHook(repoPath, 'echo $$ > "$PIDFILE"\nexec sleep 60');

  const failure = await createWorktree({ repoPath, branchName, worktreesRoot, timeouts: { worktreeAddMs: WORKTREE_ADD_BOUND_MS } }).catch((error: unknown) => error);

  return { repoPath, worktreePath: join(worktreesRoot, branchName.replaceAll('/', '-')), answer: describeError(failure) };
}

const STOPPED_ADD_HINT = 'Find its path with git worktree list. Save files to keep, run git worktree remove <path> with no option. If git refuses, never force: leave it, tell a human. Else recreate without base_ref.';
/** A forcing option of git: `--force`, or a short option group holding `f`, such as `-f` or `-ff`. */
const FORCE_OPTION = /(^|[^\w-])(-[a-zA-Z]*f[a-zA-Z]*|--force)(?!\w)/;

/** A repository whose checkout never ends, so a stopped `git worktree add` dies while git still holds its own lock on the worktree. */
function makeRepoWithEndlessCheckout(): string {
  const repoPath = makeRepo();
  writeFileSync(join(repoPath, '.gitattributes'), '*.slow filter=endless\n');
  writeFileSync(join(repoPath, 'file.slow'), 'content\n');
  git(repoPath, 'add', '.');
  git(repoPath, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'slow file');
  const pidFile = join(mkdtempSync(join(tmpdir(), 'of-filter-pid-')), 'pid');
  git(repoPath, 'config', 'filter.endless.smudge', `echo $$ > "${pidFile}"; exec sleep 60`);
  killRecordedProcessAfterTheTest(pidFile);
  return repoPath;
}

describe('the forcing options the advice must never name', () => {
  it.each(['remove -f <path>', 'remove -ff <path>', 'remove -f -f <path>', 'remove --force <path>', 'remove (-ff)'])('are recognised in %s', (advice) => {
    expect(advice).toMatch(FORCE_OPTION);
  });

  it.each(['run git worktree remove <path> with no option.', 'recreate without base_ref', 'a non-fatal error', 'a --no-force flag'])('are not seen in %s', (advice) => {
    expect(advice).not.toMatch(FORCE_OPTION);
  });
});

describe('createWorktree with a git that does not finish', () => {
  it('leads to a human, not to a forced removal, when git was stopped during the checkout and keeps the worktree locked', async () => {
    const repoPath = makeRepoWithEndlessCheckout();
    const worktreesRoot = aWorktreesRoot();

    const failure = await createWorktree({ repoPath, branchName: 'task/locked', worktreesRoot, timeouts: { worktreeAddMs: WORKTREE_ADD_BOUND_MS } }).catch((error: unknown) => error);

    const worktreePath = join(worktreesRoot, 'task-locked');
    expect(git(repoPath, 'worktree', 'list', '--porcelain')).toContain('locked initializing');
    expect(() => git(repoPath, 'worktree', 'remove', worktreePath)).toThrow(/lock reason: initializing/);
    expect(existsSync(worktreePath)).toBe(true);
    const { hint } = describeError(failure);
    expect(hint).toContain('never force');
    expect(hint).not.toMatch(FORCE_OPTION);
    expect(hint).toBe(STOPPED_ADD_HINT);
  }, TEST_TIMEOUT_MS);

  it('leaves the worktree of a new branch in place, and answers where it is, that it is not set up and how to remove it', async () => {
    const branchName = `task/${'stopped-add-'.repeat(4)}of-a-branch`;
    const directoryName = branchName.replaceAll('/', '-');

    const { repoPath, worktreePath, answer } = await stoppedAdd({ branchName });

    expect(answer.error).toBe('git_unavailable');
    expect(answer.message).toContain('Do not work or push there: hooks, overlay and post-create setup are missing. A hook may still be running.');
    expect(answer.message).toContain(`It may have left worktrees/${directoryName} in the OpenFleet home and its new branch.`);
    expect(answer.message).not.toContain('~');
    expect(answer.hint).toBe(STOPPED_ADD_HINT);
    expect(existsSync(join(worktreePath, '.git'))).toBe(true);
    expect(git(repoPath, 'worktree', 'list', '--porcelain')).toContain(`refs/heads/${branchName}`);
  }, TEST_TIMEOUT_MS);

  it('leaves nothing of the hook writing once it has refused', async () => {
    const repoPath = makeRepo();
    const worktreesRoot = aWorktreesRoot();
    const lateWrites = join(worktreesRoot, 'task-slow-hook', 'late-writes');
    // Both the hook and a process it starts keep writing; the loops end on their own if nothing stops them.
    const keepWriting = 'i=0; while [ $i -lt 300 ]; do echo x >> late-writes; sleep 0.1; i=$((i+1)); done';
    installHook(repoPath, `echo $$ > "$PIDFILE"\n(${keepWriting}) &\n${keepWriting}`);

    const creation = createWorktree({ repoPath, branchName: 'task/slow-hook', worktreesRoot, timeouts: { worktreeAddMs: WORKTREE_ADD_BOUND_MS } });
    await expect(creation).rejects.toMatchObject({ code: 'git_unavailable' });
    const writtenAtRefusal = readFileSync(lateWrites, 'utf8');
    await new Promise((resolve) => setTimeout(resolve, 1_000));

    expect(readFileSync(lateWrites, 'utf8')).toBe(writtenAtRefusal);
  }, TEST_TIMEOUT_MS);

  it('mentions no leftover branch when the branch existed before the call', async () => {
    const { answer } = await stoppedAdd({ branchName: 'task/kept', isExistingBranch: true });

    expect(answer.message).toContain('It may have left worktrees/task-kept in the OpenFleet home.');
    expect(answer.message).not.toContain('branch');
  }, TEST_TIMEOUT_MS);

  it('keeps the instruction to check before retrying in the answer of a very long branch', async () => {
    const { answer } = await stoppedAdd({ branchName: `task/${'long-branch-name-'.repeat(12)}end` });

    expect(answer.message).toContain('Check what it left before retrying');
  }, TEST_TIMEOUT_MS);

  it('answers git_failed, not a timeout, when a failing hook leaves a process holding git\'s output open', async () => {
    const repoPath = makeRepo();
    const worktreesRoot = aWorktreesRoot();
    installHook(repoPath, 'sleep 60 &\necho $! > "$PIDFILE"\nexit 1');

    const creation = createWorktree({ repoPath, branchName: 'task/failing-hook', worktreesRoot, timeouts: { worktreeAddMs: WORKTREE_ADD_BOUND_MS } });

    await expect(creation).rejects.toMatchObject({ code: 'git_failed' });
  }, TEST_TIMEOUT_MS);

  it('settles when a hook leaves a process holding git\'s output open, and answers the created worktree', async () => {
    const repoPath = makeRepo();
    const worktreesRoot = aWorktreesRoot();
    installHook(repoPath, 'sleep 60 &\necho $! > "$PIDFILE"');

    const created = await createWorktree({ repoPath, branchName: 'task/lingering-hook', worktreesRoot, timeouts: { worktreeAddMs: WORKTREE_ADD_BOUND_MS } });

    expect(created.path).toBe(join(worktreesRoot, 'task-lingering-hook'));
  }, TEST_TIMEOUT_MS);
});
