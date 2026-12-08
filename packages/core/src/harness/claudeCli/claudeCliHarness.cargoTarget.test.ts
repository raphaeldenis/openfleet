import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { childEnvironmentForClaudeCli, childEnvironmentForGit } from '../../process/childEnvironment.js';
import { createTempDirTracker } from '../../tempDirTracker.js';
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

const tempDirs = createTempDirTracker();
afterEach(() => {
  tempDirs.removeAll();
  vi.unstubAllEnvs();
});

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
  let openfleetHome: string;
  let cargoTargetRoot: string;
  let cargoHome: string;

  beforeEach(() => {
    spawn.mockClear();
    sessionsRoot = mkdtempSync(join(tmpdir(), 'of-sessions-'));
    openfleetHome = mkdtempSync(join(tmpdir(), 'of-home-'));
    cargoTargetRoot = join(openfleetHome, 'cargo-target');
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

  // The root is OPENFLEET_HOME as configured, which the child already receives; the privacy invariant is on the part derived from the repository.
  it('derives the target directory suffix from a bare hash, carrying neither a user path nor a repository, project, branch or worktree name', async () => {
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

  describe('build.target-dir in a Cargo config file (every case checked against Cargo itself)', () => {
    const abstainsFor: Array<[string, string]> = [
      ['a quoted key under [build]', '[build]\n"target-dir" = "custom"\n'],
      ['a quoted [build] header', '["build"]\ntarget-dir = "custom"\n'],
      ['a dotted key with spaces and a quoted segment', 'build . "target-dir" = "custom"\n'],
      ['a multi-line inline table', 'build = {\n  target-dir = "custom"\n}\n'],
      ['a spaced header with comments, in CRLF', '[ build ] # comment\r\ntarget-dir = "custom" # trailing\r\n'],
      ['a quoted key inside an inline table', 'build = { "target-dir" = "custom" }\n'],
      ['a multi-line string value', '[build]\ntarget-dir = """custom"""\n'],
      ['an array of tables named build, which Cargo rejects', '[[build]]\ntarget-dir = "custom"\n'],
      ['a file that is not valid TOML', '[build\ntarget-dir = \n'],
      ['a unicode escape spelling the key, which Cargo accepts', '[build]\n"target\\u002ddir" = "custom"\n'],
      ['a long unicode escape spelling the key', '[build]\n"target\\U0000002ddir" = "custom"\n'],
      ['a backslash inside a quoted key', '[build]\n"t\\x61rget-dir" = "custom"\n'],
      ['a commented-out key (conservative: any mention disables the shared target)', '[build]\n# target-dir = "custom"\n'],
      ['a build.target-dir key nested under another table (conservative)', '[env.nested]\nbuild.target-dir = "custom"\n'],
      ['a key that only starts with target-dir (conservative)', 'build = { jobs = 4, target-directory = "custom" }\n'],
      ['the key written in upper case', '[build]\nTARGET-DIR = "custom"\n'],
    ];

    it.each(abstainsFor)('sets nothing for %s', async (_label, configText) => {
      const repo = makeCargoRepo();
      writeTracked(repo, '.cargo/config.toml', configText);

      const childEnv = await launchIn(addLinkedWorktree(repo, 'matrix'));

      expect(childEnv.CARGO_TARGET_DIR).toBeUndefined();
    });

    it('sets the shared target when the config file never mentions target-dir', async () => {
      const repo = makeCargoRepo();
      writeTracked(repo, '.cargo/config.toml', '[build]\njobs = 4\n\n[net]\nretry = 2\n');

      const childEnv = await launchIn(addLinkedWorktree(repo, 'matrix'));

      expect(childEnv.CARGO_TARGET_DIR).toBeDefined();
    });

    it('sets nothing when the config file is not valid UTF-8', async () => {
      const repo = makeCargoRepo();
      mkdirSync(join(repo, '.cargo'));
      writeFileSync(join(repo, '.cargo', 'config.toml'), Buffer.from([0x5b, 0x62, 0xff, 0xfe, 0x5d]));
      git(repo, 'add', '--', '.cargo/config.toml');
      git(repo, 'commit', '-m', 'add binary config');

      const childEnv = await launchIn(addLinkedWorktree(repo, 'matrix'));

      expect(childEnv.CARGO_TARGET_DIR).toBeUndefined();
    });

    it('sets nothing when the config file is larger than the bound the reader accepts', async () => {
      const repo = makeCargoRepo();
      writeTracked(repo, '.cargo/config.toml', `[net]\nretry = 2\n${'# padding\n'.repeat(30_000)}`);

      const childEnv = await launchIn(addLinkedWorktree(repo, 'matrix'));

      expect(childEnv.CARGO_TARGET_DIR).toBeUndefined();
    });

    it('reads the config of apps/*/src-tauri when the Cargo.toml that makes the repository eligible lives there', async () => {
      const repo = makeRepo();
      writeTracked(repo, 'apps/desktop/src-tauri/Cargo.toml', '[package]\nname = "desktop"\nversion = "0.1.0"\n');
      writeTracked(repo, 'apps/desktop/src-tauri/.cargo/config.toml', '[build]\ntarget-dir = "custom"\n');

      const childEnv = await launchIn(addLinkedWorktree(repo, 'tauri-config'));

      expect(childEnv.CARGO_TARGET_DIR).toBeUndefined();
    });

    it('resolves a relative CARGO_HOME from the session directory, not from the daemon working directory', async () => {
      const repo = makeCargoRepo();
      writeTracked(repo, 'relative-cargo-home/config.toml', '[build]\ntarget-dir = "custom"\n');

      const childEnv = await launchIn(addLinkedWorktree(repo, 'relative-home'), { CARGO_HOME: 'relative-cargo-home' });

      expect(childEnv.CARGO_TARGET_DIR).toBeUndefined();
    });
  });

  describe('the shared target is opt-in', () => {
    const startWithoutSharedTarget = async (directory: string, daemonEnv: NodeJS.ProcessEnv): Promise<Record<string, string>> => {
      const { ClaudeCliHarness } = await import('./claudeCliHarness.js');
      new ClaudeCliHarness(sessionsRoot, daemonEnv, join(sessionsRoot, 'claude.json')).start({
        sessionId: '11111111-1111-4111-8111-111111111111', directory, hookUrl: 'http://127.0.0.1:7331/hooks/tok-hook', mcpUrl: 'http://127.0.0.1:7331/mcp', mcpToken: 'tok-mcp', displayName: 'Gimli',
      });
      return spawn.mock.calls.at(-1)![2].env;
    };

    it('passes the child the very environment it got before the feature, and creates no cache directory, when no shared target root is given', async () => {
      const fakeUserHome = mkdtempSync(join(tmpdir(), 'of-fake-user-home-'));
      vi.stubEnv('HOME', fakeUserHome);
      const worktree = addLinkedWorktree(makeCargoRepo(), 'opted-out');
      const daemonEnv = { PATH: process.env.PATH, CARGO_HOME: cargoHome };

      const childEnv = await startWithoutSharedTarget(worktree, daemonEnv);

      expect(childEnv).toEqual({ ...childEnvironmentForClaudeCli(daemonEnv), TERM: 'xterm-256color' });
      expect(existsSync(join(fakeUserHome, '.openfleet'))).toBe(false);
    });
  });

  it('sets nothing when a Cargo config path is a special file rather than a regular file', async () => {
    const repo = makeCargoRepo();
    const specialConfigHome = mkdtempSync(join(tmpdir(), 'of-special-cargo-home-'));
    symlinkSync('/dev/null', join(specialConfigHome, 'config.toml'));

    const childEnv = await launchIn(addLinkedWorktree(repo, 'special-file'), { CARGO_HOME: specialConfigHome });

    expect(childEnv.CARGO_TARGET_DIR).toBeUndefined();
  });

  describe('a target variable present in the daemon environment', () => {
    it.each(['CARGO_TARGET_DIR', 'CARGO_BUILD_TARGET_DIR'])('disables the injection and the creation of the cache directory when %s is present but empty', async (variable) => {
      const worktree = addLinkedWorktree(makeCargoRepo(), 'empty-variable');

      const childEnv = await launchIn(worktree, { [variable]: '' });

      expect(childEnv.CARGO_TARGET_DIR).toBe(variable === 'CARGO_TARGET_DIR' ? '' : undefined);
      expect(existsSync(cargoTargetRoot)).toBe(false);
    });
  });

  describe('the cache directory placement', () => {
    it('sets nothing and writes nowhere outside OPENFLEET_HOME when cargo-target is a symlink to another directory', async () => {
      const externalDirectory = tempDirs.make('of-external-');
      mkdirSync(openfleetHome, { recursive: true });
      symlinkSync(externalDirectory, cargoTargetRoot);
      const worktree = addLinkedWorktree(makeCargoRepo(), 'symlinked-root');

      const childEnv = await launchIn(worktree);

      expect(childEnv.CARGO_TARGET_DIR).toBeUndefined();
      expect(readdirSync(externalDirectory)).toEqual([]);
    });

    it('still launches, without the variable, when a file sits where the repository directory should be', async () => {
      const repo = makeCargoRepo();
      const sharedTarget = (await launchIn(addLinkedWorktree(repo, 'first'))).CARGO_TARGET_DIR!;
      rmSync(sharedTarget, { recursive: true });
      writeFileSync(sharedTarget, 'not a directory');

      const childEnv = await launchIn(addLinkedWorktree(repo, 'second'));

      expect(childEnv.CARGO_TARGET_DIR).toBeUndefined();
    });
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
