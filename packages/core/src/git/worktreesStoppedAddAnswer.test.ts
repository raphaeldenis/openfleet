import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { describeError } from '../errors/describeError.js';
import { childEnvironmentForGit } from '../process/childEnvironment.js';
import { makeRepo } from './testRepo.js';
import { createWorktree } from './worktrees.js';

// Wide enough for the real git commands that must finish within it on a loaded machine.
const WORKTREE_ADD_BOUND_MS = 15_000;
const TEST_TIMEOUT_MS = 60_000;

const releases: Array<() => void> = [];
afterEach(() => {
  releases.splice(0).forEach((release) => release());
  vi.unstubAllEnvs();
});

/** A post-checkout hook that outlasts the bound of `git worktree add`; its process is killed once the test is over. */
function installHangingHook(repoPath: string): void {
  const pidFile = join(mkdtempSync(join(tmpdir(), 'of-hook-pid-')), 'pid');
  const hookPath = join(repoPath, '.git', 'hooks', 'post-checkout');
  writeFileSync(hookPath, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 60\n`);
  chmodSync(hookPath, 0o755);
  releases.push(() => {
    if (existsSync(pidFile)) process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL');
  });
}

/** The answer a caller reads when `git worktree add` is stopped, with the worktrees root inside the OpenFleet home as the daemon lays it out. */
async function answerOfAStoppedAdd({ branchName, isExistingBranch = false }: { branchName: string; isExistingBranch?: boolean }) {
  const openFleetHome = mkdtempSync(join(tmpdir(), 'of-home-'));
  vi.stubEnv('OPENFLEET_HOME', openFleetHome);
  const worktreesRoot = join(openFleetHome, 'worktrees');
  mkdirSync(worktreesRoot);
  const repoPath = makeRepo();
  if (isExistingBranch) execFileSync('git', ['branch', branchName], { cwd: repoPath, env: childEnvironmentForGit(process.env) });
  installHangingHook(repoPath);

  const failure = await createWorktree({ repoPath, branchName, worktreesRoot, timeouts: { worktreeAddMs: WORKTREE_ADD_BOUND_MS } }).catch((error: unknown) => error);

  return describeError(failure);
}

describe('the answer to a worktree add that is stopped', () => {
  it('names the directory relative to the OpenFleet home, not as a path under the user home', async () => {
    const answer = await answerOfAStoppedAdd({ branchName: 'task/stopped' });

    expect(answer.message).toContain('worktrees/task-stopped in the OpenFleet home');
    expect(answer.message).not.toContain('~');
    expect(answer.hint).toContain('git worktree list');
    expect(answer.message).toContain('the new branch task/stopped');
  }, TEST_TIMEOUT_MS);

  it('says the worktree is not set up, not to work there, and how to remove it', async () => {
    const answer = await answerOfAStoppedAdd({ branchName: 'task/unprepared' });

    expect(answer.message).toContain('Do not work or push there: hooks directory, overlay and post-create setup were not applied.');
    expect(answer.message).toContain('the new branch task/unprepared.');
    expect(answer.hint).toContain('git worktree remove -f -f <path>');
    expect(answer.hint).not.toContain('git is installed');
  }, TEST_TIMEOUT_MS);

  it('mentions no leftover branch when the branch existed before the call', async () => {
    const answer = await answerOfAStoppedAdd({ branchName: 'task/kept', isExistingBranch: true });

    expect(answer.message).toContain('worktrees/task-kept in the OpenFleet home');
    expect(answer.message).not.toContain('branch');
  }, TEST_TIMEOUT_MS);
});
