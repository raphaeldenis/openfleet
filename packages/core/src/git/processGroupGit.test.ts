import { execFileSync, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { childEnvironmentForGit } from '../process/childEnvironment.js';
import { runGitInProcessGroup, terminateRunningGitGroups } from './processGroupGit.js';
import { makeRepo } from './testRepo.js';
import { createWorktree } from './worktrees.js';

const startedChildren: ChildProcess[] = [];
// Passes every spawn through, and keeps the child so a test can close the daemon's end of its pipes.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      const child = actual.spawn(...args);
      startedChildren.push(child);
      return child;
    },
  };
});

const TEST_TIMEOUT_MS = 60_000;
const releases: Array<() => void> = [];
afterEach(() => releases.splice(0).forEach((release) => release()));

const temporaryDirectory = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

/** A repository whose checkout stays inside a smudge filter until the test releases it. */
function repoWithSlowCheckout() {
  const repoPath = makeRepo();
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: repoPath, env: childEnvironmentForGit(process.env) });
  writeFileSync(join(repoPath, '.gitattributes'), 'slow.txt filter=slow\n');
  writeFileSync(join(repoPath, 'slow.txt'), 'content\n');
  git('add', '.gitattributes', 'slow.txt');
  git('commit', '-m', 'slow file');
  const signals = temporaryDirectory('of-filter-');
  const started = join(signals, 'started');
  const release = join(signals, 'release');
  const filter = join(signals, 'filter.sh');
  writeFileSync(filter, `#!/bin/sh\ntouch "${started}"\ni=0; while [ ! -e "${release}" ] && [ $i -lt 600 ]; do sleep 0.05; i=$((i+1)); done\ncat\n`);
  chmodSync(filter, 0o755);
  git('config', 'filter.slow.smudge', filter);
  const releaseCheckout = () => writeFileSync(release, '');
  releases.push(releaseCheckout);
  return { repoPath, started, releaseCheckout };
}

describe('a git worktree add whose daemon stops reading', () => {
  it('fails and leaves no worktree that looks complete', async () => {
    const { repoPath, started, releaseCheckout } = repoWithSlowCheckout();
    const worktreesRoot = temporaryDirectory('of-wt-');
    const creation = createWorktree({ repoPath, branchName: 'task/orphaned', worktreesRoot }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 20_000 });

    const add = startedChildren.at(-1)!;
    add.stdout?.destroy();
    add.stderr?.destroy();
    releaseCheckout();

    expect(await creation).toMatchObject({ code: 'git_failed' });
    expect(existsSync(join(worktreesRoot, 'task-orphaned'))).toBe(false);
  }, TEST_TIMEOUT_MS);
});

describe('stopping the running git groups', () => {
  it('answers a stopped worktree add as an unfinished one, not to be worked in', async () => {
    const repoPath = makeRepo();
    const started = join(temporaryDirectory('of-hook-'), 'started');
    const hookPath = join(repoPath, '.git', 'hooks', 'post-checkout');
    writeFileSync(hookPath, `#!/bin/sh\ntouch "${started}"\nexec sleep 30\n`);
    chmodSync(hookPath, 0o755);
    const creation = createWorktree({ repoPath, branchName: 'task/stopped', worktreesRoot: temporaryDirectory('of-wt-') }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 20_000 });

    terminateRunningGitGroups();

    expect(await creation).toMatchObject({
      code: 'git_unavailable',
      message: expect.stringContaining('the daemon stopped git. Do not work or push there: hooks, overlay and post-create setup are missing.'),
      hint: expect.stringContaining('git worktree remove'),
    });
  }, TEST_TIMEOUT_MS);

  it('leaves alone a process a hook left behind once git has exited', async () => {
    const repoPath = makeRepo();
    const pidFile = join(temporaryDirectory('of-hook-pid-'), 'pid');
    const hookPath = join(repoPath, '.git', 'hooks', 'post-checkout');
    writeFileSync(hookPath, `#!/bin/sh\nsleep 30 &\necho $! > "${pidFile}"\n`);
    chmodSync(hookPath, 0o755);
    const addition = runGitInProcessGroup(['worktree', 'add', '-b', 'task/lingering', '--', join(temporaryDirectory('of-wt-'), 'lingering')], { cwd: repoPath, env: childEnvironmentForGit(process.env), timeoutMs: 45_000 });
    await vi.waitFor(() => expect(startedChildren.at(-1)!.exitCode).toBe(0), { timeout: 20_000 });
    const leftBehind = Number(readFileSync(pidFile, 'utf8'));
    releases.push(() => process.kill(leftBehind, 'SIGKILL'));

    terminateRunningGitGroups();
    const stoppedWithin = await Promise.race([addition.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 500))]);

    expect(stoppedWithin).toBe(false);
  }, TEST_TIMEOUT_MS);
});

describe('a git that cannot be started', () => {
  it('answers git_unavailable when git is gone at worktree add', async () => {
    const binDirectory = temporaryDirectory('of-vanishing-git-');
    // Answers the branch lookup with "no such revision", then is no longer on the PATH.
    writeFileSync(join(binDirectory, 'git'), '#!/bin/sh\n/bin/mv "$0" "$0.used"\nexit 1\n', { mode: 0o755 });

    const creation = createWorktree({ repoPath: makeRepo(), branchName: 'task/no-git', worktreesRoot: temporaryDirectory('of-wt-'), env: { PATH: binDirectory } });

    await expect(creation).rejects.toMatchObject({ code: 'git_unavailable', message: 'git is not available to the daemon.' });
  });

  it('keeps the cause in the failure', async () => {
    const directory = temporaryDirectory('of-path-');
    writeFileSync(join(directory, 'git'), 'not executable', { mode: 0o644 });

    const failure = await runGitInProcessGroup(['worktree', 'add'], { cwd: directory, env: { PATH: directory }, timeoutMs: 5_000 });

    expect(failure).toMatchObject({ isGitMissing: false, isTimedOut: false });
    expect(failure?.message).toContain('EACCES');
  });
});
