import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, closeSync, constants, existsSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { childEnvironmentForGit } from '../process/childEnvironment.js';
import { makeRepo } from './testRepo.js';
import { createWorktree, sameGitRepository } from './worktrees.js';

const WORKTREE_ADD_BOUND_MS = 3_000;
const LOOKUP_BOUND_MS = 1_000;
const TEST_TIMEOUT_MS = 10_000;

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

/** Makes every git command of the repository block: its config includes a FIFO that nothing writes to. */
function blockGitReads(repoPath: string): void {
  const fifo = join(mkdtempSync(join(tmpdir(), 'of-fifo-')), 'blocking-config');
  execFileSync('mkfifo', [fifo]);
  const configPath = join(repoPath, '.git', 'config');
  const readableConfig = readFileSync(configPath, 'utf8');
  appendFileSync(configPath, `[include]\n\tpath = ${fifo}\n`);
  releases.push(() => {
    writeFileSync(configPath, readableConfig);
    try {
      closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
    } catch {
      // no git is waiting on the FIFO
    }
  });
}

describe('git lookups that do not finish', () => {
  it('answers git_unavailable to a worktree creation, and creates nothing', async () => {
    const repoPath = makeRepo();
    const worktreesRoot = aWorktreesRoot();
    blockGitReads(repoPath);

    const creation = createWorktree({ repoPath, branchName: 'task/blocked-lookup', worktreesRoot, timeouts: { lookupMs: LOOKUP_BOUND_MS } });

    await expect(creation).rejects.toMatchObject({ code: 'git_unavailable' });
    expect(existsSync(join(worktreesRoot, 'task-blocked-lookup'))).toBe(false);
  }, TEST_TIMEOUT_MS);

  it('answers git_unavailable to the same-repository check', async () => {
    const repoPath = makeRepo();
    blockGitReads(repoPath);

    const check = sameGitRepository(repoPath, repoPath, { lookupMs: LOOKUP_BOUND_MS });

    await expect(check).rejects.toMatchObject({ code: 'git_unavailable' });
  }, TEST_TIMEOUT_MS);
});

describe('createWorktree with a git that does not finish', () => {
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
