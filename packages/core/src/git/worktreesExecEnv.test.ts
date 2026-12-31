import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// createWorktree refuses a repoPath that is not a directory before it runs git.
const existingRepoPath = mkdtempSync(join(tmpdir(), 'of-exec-env-repo-'));

const execFileCalls: Array<{ options: { env?: NodeJS.ProcessEnv; cwd?: string; timeout?: number } }> = [];

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: (_file: string, _args: string[], options: { env?: NodeJS.ProcessEnv; cwd?: string }, callback: (error: unknown, result: { stdout: string; stderr: string }) => void) => {
      execFileCalls.push({ options });
      callback(null, { stdout: '', stderr: '' });
    },
  };
});

// `worktree add` runs in its own process group, outside execFile.
vi.mock('./processGroupGit.js', () => ({
  runGitInProcessGroup: async (_args: string[], options: { env: NodeJS.ProcessEnv; cwd: string; timeoutMs: number }) => {
    execFileCalls.push({ options: { env: options.env, cwd: options.cwd, timeout: options.timeoutMs } });
    return undefined;
  },
}));

const { createWorktree, run }= await import('./worktrees.js');

describe('git subprocess environment', () => {
  // execFileCalls is module-scoped: without this, a later test's `length > 0` assertion could
  // pass on an earlier test's calls alone even if this test's own createWorktree call made none.
  beforeEach(() => {
    execFileCalls.length = 0;
  });

  it('bounds a git subprocess to 30 seconds when its caller names no timeout', async () => {
    await run(['status'], { cwd: existingRepoPath });

    expect(execFileCalls.map(({ options }) => options.timeout)).toEqual([30_000]);
  });

  it('keeps the default bounds when a caller passes its timeouts as undefined', async () => {
    await createWorktree({ repoPath: existingRepoPath, branchName: 'feature/w', worktreesRoot: '/worktrees-does-not-exist', timeouts: { lookupMs: undefined, worktreeAddMs: undefined } });

    const timeouts = execFileCalls.map(({ options }) => options.timeout);
    expect(timeouts.at(-1)).toBe(600_000);
    expect(new Set(timeouts.slice(0, -1))).toEqual(new Set([30_000]));
  });

  it('runs every git subprocess with an env scrubbed of host-identity markers, keeping PATH', async () => {
    process.env.SCAPE_EDIT_CAP = 'cap-token';
    process.env.CLAUDECODE = '1';
    try {
      await createWorktree({ repoPath: existingRepoPath, branchName: 'feature/x', worktreesRoot: '/worktrees-does-not-exist' });
    } finally {
      delete process.env.SCAPE_EDIT_CAP;
      delete process.env.CLAUDECODE;
    }

    expect(execFileCalls.length).toBeGreaterThan(0);
    for (const { options } of execFileCalls) {
      expect(options.env).toBeDefined();
      expect(options.env?.SCAPE_EDIT_CAP).toBeUndefined();
      expect(options.env?.CLAUDECODE).toBeUndefined();
      expect(options.env?.PATH).toBe(process.env.PATH);
    }
  });

  it('runs every git subprocess with an env scrubbed of repository-location vars, keeping PATH', async () => {
    process.env.GIT_DIR = '/decoy/.git';
    process.env.GIT_WORK_TREE = '/decoy';
    try {
      await createWorktree({ repoPath: existingRepoPath, branchName: 'feature/y', worktreesRoot: '/worktrees-does-not-exist' });
    } finally {
      delete process.env.GIT_DIR;
      delete process.env.GIT_WORK_TREE;
    }

    expect(execFileCalls.length).toBeGreaterThan(0);
    for (const { options } of execFileCalls) {
      expect(options.env).toBeDefined();
      expect(options.env?.GIT_DIR).toBeUndefined();
      expect(options.env?.GIT_WORK_TREE).toBeUndefined();
      expect(options.env?.PATH).toBe(process.env.PATH);
    }
  });

  it('runs every git subprocess with an env scrubbed of config-injection and trace-destination vars, keeping PATH', async () => {
    process.env.GIT_CONFIG_GLOBAL = '/decoy.gitconfig';
    process.env.GIT_TRACE = '/decoy-trace.log';
    try {
      await createWorktree({ repoPath: existingRepoPath, branchName: 'feature/z', worktreesRoot: '/worktrees-does-not-exist' });
    } finally {
      delete process.env.GIT_CONFIG_GLOBAL;
      delete process.env.GIT_TRACE;
    }

    expect(execFileCalls.length).toBeGreaterThan(0);
    for (const { options } of execFileCalls) {
      expect(options.env).toBeDefined();
      expect(options.env?.GIT_CONFIG_GLOBAL).toBeUndefined();
      expect(options.env?.GIT_TRACE).toBeUndefined();
      expect(options.env?.PATH).toBe(process.env.PATH);
    }
  });
});
