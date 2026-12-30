import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, closeSync, constants, existsSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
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
afterEach(() => { releases.splice(0).forEach((release) => release()); });

const aWorktreesRoot = () => mkdtempSync(join(tmpdir(), 'of-wt-'));
const git = (repoPath: string, ...args: string[]) => execFileSync('git', args, { cwd: repoPath, env: childEnvironmentForGit(process.env), encoding: 'utf8' });

/** Installs a post-checkout hook whose body records in `$PIDFILE` the process to kill once the test is over. */
function installHook(repoPath: string, body: string): void {
  const pidFile = join(mkdtempSync(join(tmpdir(), 'of-hook-pid-')), 'pid');
  const hookPath = join(repoPath, '.git', 'hooks', 'post-checkout');
  writeFileSync(hookPath, `#!/bin/sh\nPIDFILE="${pidFile}"\n${body}\n`);
  chmodSync(hookPath, 0o755);
  releases.push(() => {
    if (existsSync(pidFile)) process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL');
  });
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

describe('createWorktree with a git that does not finish', () => {
  it('keeps the instruction to check before retrying in the answer of a long branch under a long worktrees root', async () => {
    const repoPath = makeRepo();
    const worktreesRoot = join(aWorktreesRoot(), 'a-rather-deeply-nested-worktrees-root', 'of-one-particular-project');
    installHook(repoPath, 'echo $$ > "$PIDFILE"\nexec sleep 60');
    const branchName = `task/${'long-branch-name-'.repeat(6)}end`;

    const failure = await createWorktree({ repoPath, branchName, worktreesRoot, timeouts: { worktreeAddMs: WORKTREE_ADD_BOUND_MS } }).catch((error: unknown) => error);

    expect(describeError(failure).message).toContain('Check what it left before retrying');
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

  it('answers git_unavailable when a post-checkout hook hangs, and leaves the worktree in place', async () => {
    const repoPath = makeRepo();
    const worktreesRoot = aWorktreesRoot();
    installHook(repoPath, 'echo $$ > "$PIDFILE"\nexec sleep 60');

    const creation = createWorktree({ repoPath, branchName: 'task/hanging-hook', worktreesRoot, timeouts: { worktreeAddMs: WORKTREE_ADD_BOUND_MS } });

    const worktreePath = join(worktreesRoot, 'task-hanging-hook');
    await expect(creation).rejects.toMatchObject({ code: 'git_unavailable', message: expect.stringContaining(worktreePath) });
    expect(existsSync(join(worktreePath, '.git'))).toBe(true);
    expect(git(repoPath, 'branch', '--list', 'task/hanging-hook')).toContain('task/hanging-hook');
    expect(git(repoPath, 'worktree', 'list', '--porcelain')).toContain('refs/heads/task/hanging-hook');
  }, TEST_TIMEOUT_MS);
});
