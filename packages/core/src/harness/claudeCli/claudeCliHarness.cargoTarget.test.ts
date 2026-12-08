import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { childEnvironmentForGit } from '../../process/childEnvironment.js';
import { makeRepo } from '../../git/testRepo.js';

const spawn = vi.fn((_command: string, _args: string[], _options: { env: Record<string, string> }) => ({
  onData: () => ({ dispose: () => undefined }),
  onExit: () => ({ dispose: () => undefined }),
  write: vi.fn(),
  resize: () => undefined,
  kill: () => undefined,
}));

vi.mock('node-pty', () => ({ spawn }));
vi.mock('./trustDirectory.js', () => ({ markDirectoryTrusted: vi.fn() }));
vi.mock('../../process/executableOnPath.js', async (importOriginal) => ({ ...(await importOriginal<object>()), findExecutable: () => '/mocked/bin/claude' }));

const gitEnv = childEnvironmentForGit(process.env);
const git = (cwd: string, ...args: string[]): void => {
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, env: gitEnv });
};

const writeTracked = (repo: string, relativePath: string, content: string): void => {
  const absolutePath = join(repo, relativePath);
  mkdirSync(dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, content);
  git(repo, 'add', '--', relativePath);
  git(repo, 'commit', '-m', `add ${relativePath}`);
};

const makeCargoRepo = (): string => {
  const repo = makeRepo();
  writeTracked(repo, 'Cargo.toml', '[package]\nname = "demo"\nversion = "0.1.0"\n');
  return repo;
};

const addLinkedWorktree = (repo: string, branch: string): string => {
  const worktreePath = join(mkdtempSync(join(tmpdir(), 'of-linked-')), branch);
  git(repo, 'worktree', 'add', '-b', branch, '--', worktreePath);
  return worktreePath;
};

describe('ClaudeCliHarness shared Cargo target directory', () => {
  let sessionsRoot: string;
  let cargoTargetRoot: string;
  let cargoHome: string;

  beforeEach(() => {
    spawn.mockClear();
    sessionsRoot = mkdtempSync(join(tmpdir(), 'of-sessions-'));
    cargoTargetRoot = join(mkdtempSync(join(tmpdir(), 'of-home-')), 'cargo-target');
    cargoHome = mkdtempSync(join(tmpdir(), 'of-cargo-home-'));
  });

  const launchIn = async (directory: string, daemonEnv: NodeJS.ProcessEnv = {}): Promise<Record<string, string>> => {
    const { ClaudeCliHarness } = await import('./claudeCliHarness.js');
    const env = { PATH: process.env.PATH, CARGO_HOME: cargoHome, ...daemonEnv };
    new ClaudeCliHarness(sessionsRoot, env, join(sessionsRoot, 'claude.json'), cargoTargetRoot).start({
      sessionId: '11111111-1111-4111-8111-111111111111',
      directory,
      hookUrl: 'http://127.0.0.1:7331/hooks/tok-hook',
      mcpUrl: 'http://127.0.0.1:7331/mcp',
      mcpToken: 'tok-mcp',
      displayName: 'Gimli',
    });
    return spawn.mock.calls.at(-1)![2].env;
  };

  it('gives two worktrees of the same repository the same target directory', async () => {
    const repo = makeCargoRepo();
    const firstWorktree = addLinkedWorktree(repo, 'first');
    const secondWorktree = addLinkedWorktree(repo, 'second');

    const firstTarget = (await launchIn(firstWorktree)).CARGO_TARGET_DIR;
    const secondTarget = (await launchIn(secondWorktree)).CARGO_TARGET_DIR;

    expect(firstTarget).toBeDefined();
    expect(secondTarget).toBe(firstTarget);
  });

  it('gives worktrees of two different repositories different target directories', async () => {
    const firstWorktree = addLinkedWorktree(makeCargoRepo(), 'first');
    const secondWorktree = addLinkedWorktree(makeCargoRepo(), 'second');

    const firstTarget = (await launchIn(firstWorktree)).CARGO_TARGET_DIR;
    const secondTarget = (await launchIn(secondWorktree)).CARGO_TARGET_DIR;

    expect(firstTarget).toBeDefined();
    expect(secondTarget).toBeDefined();
    expect(secondTarget).not.toBe(firstTarget);
  });

  it('names the target directory by a bare hash under the cargo-target root, carrying neither the user path nor the project name', async () => {
    const repo = makeCargoRepo();
    const worktree = addLinkedWorktree(repo, 'my-secret-feature');

    const target = (await launchIn(worktree)).CARGO_TARGET_DIR!;

    expect(relative(cargoTargetRoot, target)).toMatch(/^[0-9a-f]{16}$/);
  });

  it('sets nothing for a repository without any Cargo.toml', async () => {
    const worktree = addLinkedWorktree(makeRepo(), 'plain');

    const childEnv = await launchIn(worktree);

    expect(childEnv.CARGO_TARGET_DIR).toBeUndefined();
  });

  it('sets the variable for a repository whose Cargo.toml lives in apps/*/src-tauri', async () => {
    const repo = makeRepo();
    writeTracked(repo, 'apps/desktop/src-tauri/Cargo.toml', '[package]\nname = "desktop"\nversion = "0.1.0"\n');
    const worktree = addLinkedWorktree(repo, 'tauri');

    const childEnv = await launchIn(worktree);

    expect(childEnv.CARGO_TARGET_DIR).toBeDefined();
  });

  it('keeps a CARGO_TARGET_DIR the daemon environment already carries', async () => {
    const worktree = addLinkedWorktree(makeCargoRepo(), 'preset');

    const childEnv = await launchIn(worktree, { CARGO_TARGET_DIR: '/the/humans/own/target' });

    expect(childEnv.CARGO_TARGET_DIR).toBe('/the/humans/own/target');
  });

  it('sets nothing when the repository itself sets build.target-dir', async () => {
    const repo = makeCargoRepo();
    writeTracked(repo, '.cargo/config.toml', '[build]\njobs = 4\ntarget-dir = "build-output"\n');
    const worktree = addLinkedWorktree(repo, 'configured');

    const childEnv = await launchIn(worktree);

    expect(childEnv.CARGO_TARGET_DIR).toBeUndefined();
  });

  it('sets the variable when .cargo/config.toml exists without build.target-dir', async () => {
    const repo = makeCargoRepo();
    writeTracked(repo, '.cargo/config.toml', '[build]\njobs = 4\n\n[net]\nretry = 2\ntarget-dir = "not-the-build-table"\n');
    const worktree = addLinkedWorktree(repo, 'unrelated-config');

    const childEnv = await launchIn(worktree);

    expect(childEnv.CARGO_TARGET_DIR).toBeDefined();
  });

  it('sets nothing for the main checkout of a repository, which is not a linked worktree', async () => {
    const repo = makeCargoRepo();

    const childEnv = await launchIn(repo);

    expect(childEnv.CARGO_TARGET_DIR).toBeUndefined();
  });

  it('hands two sessions of one repository the same CARGO_TARGET_DIR as a fake cargo on the PATH sees it', async () => {
    const binDirectory = mkdtempSync(join(tmpdir(), 'of-fake-cargo-'));
    const fakeCargo = join(binDirectory, 'cargo');
    writeFileSync(fakeCargo, '#!/bin/sh\nprintf "%s" "$CARGO_TARGET_DIR" > "$1"\n', { mode: 0o755 });
    const repo = makeCargoRepo();
    const worktrees = [addLinkedWorktree(repo, 'first'), addLinkedWorktree(repo, 'second')];
    const daemonEnv = { PATH: `${binDirectory}:${process.env.PATH}` };

    const valuesSeenByCargo = await Promise.all(worktrees.map(async (worktree, index) => {
      const childEnv = await launchIn(worktree, daemonEnv);
      const outputFile = join(worktree, `seen-${index}.txt`);
      execFileSync('cargo', [outputFile], { cwd: worktree, env: childEnv });
      return readFileSync(outputFile, 'utf8');
    }));

    expect(valuesSeenByCargo[0]).toMatch(/[0-9a-f]{16}$/);
    expect(valuesSeenByCargo[1]).toBe(valuesSeenByCargo[0]);
  });

  it('leaves the daemon environment object untouched', async () => {
    const worktree = addLinkedWorktree(makeCargoRepo(), 'untouched');
    const daemonEnv = { PATH: process.env.PATH, CARGO_HOME: cargoHome };
    const snapshotBefore = { ...daemonEnv };
    const { ClaudeCliHarness } = await import('./claudeCliHarness.js');

    new ClaudeCliHarness(sessionsRoot, daemonEnv, join(sessionsRoot, 'claude.json'), cargoTargetRoot).start({
      sessionId: '11111111-1111-4111-8111-111111111111', directory: worktree, hookUrl: 'http://127.0.0.1:7331/hooks/tok-hook', mcpUrl: 'http://127.0.0.1:7331/mcp', mcpToken: 'tok-mcp', displayName: 'Gimli',
    });

    expect(spawn.mock.calls.at(-1)![2].env.CARGO_TARGET_DIR).toBeDefined();
    expect(daemonEnv).toEqual(snapshotBefore);
    expect(process.env.CARGO_TARGET_DIR).toBeUndefined();
  });
});
