import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionSpec } from '@openfleet/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../db/database.js';
import { EventBus } from '../events/eventBus.js';
import { makeRepo } from '../git/testRepo.js';
import { FakeHarness } from '../harness/fakeHarness.js';
import { childEnvironmentForGit } from '../process/childEnvironment.js';
import { SessionService } from './sessionService.js';

let root: string;
let repo: string;
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'of-session-worktree-')));
  repo = realpathSync.native(makeRepo());
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: childEnvironmentForGit(process.env), stdio: 'pipe' });

const makeDirectory = (name: string) => {
  const directory = join(root, name);
  mkdirSync(directory);
  return directory;
};

const addLinkedWorktree = () => {
  const directory = join(root, 'quenthira');
  git(repo, 'worktree', 'add', '-b', 'quenthira', directory);
  return directory;
};

const boot = () =>
  new SessionService({ db: openDatabase(':memory:'), bus: new EventBus(), harnesses: [new FakeHarness()], baseUrl: 'http://daemon.test', worktreesRoot: join(root, 'worktrees') });

const specIn = (directory: string): SessionSpec => ({ name: 'Zorbulax', emoji: '🛰️', directory, harness: 'fake' });

describe('the worktree a session records', () => {
  it('is its directory when that directory is a linked git worktree', async () => {
    const sessions = boot();
    const directory = addLinkedWorktree();

    const created = await sessions.create(specIn(directory));

    expect(created.worktree).toBe(directory);
    expect(sessions.get(created.id)?.worktree).toBe(directory);
  });

  it('is the worktree made for it when the session starts in a new one', async () => {
    const sessions = boot();

    const created = await sessions.createInWorktree({ ...specIn(repo), repoPath: repo, branchName: 'quenthira' });

    expect(created.worktree).toBe(created.directory);
    expect(created.directory).not.toBe(repo);
  });

  it('is found with no git on the PATH', async () => {
    const sessions = boot();
    const directory = addLinkedWorktree();
    vi.stubEnv('PATH', '');

    const created = await sessions.create(specIn(directory));

    expect(created.worktree).toBe(directory);
  });

  it.each([
    ['removed by git', (directory: string) => void git(repo, 'worktree', 'remove', directory)],
    ['deleted by hand', (directory: string) => rmSync(directory, { recursive: true, force: true })],
    [
      'replaced by a plain folder',
      (directory: string) => {
        rmSync(directory, { recursive: true, force: true });
        mkdirSync(directory);
      },
    ],
  ])('is no longer claimed once the worktree is %s', async (_label, remove) => {
    const sessions = boot();
    const directory = addLinkedWorktree();
    const created = await sessions.create(specIn(directory));

    remove(directory);

    expect(sessions.get(created.id)?.worktree).toBeUndefined();
    expect(sessions.list().map((session) => session.worktree)).toEqual([undefined]);
  });

  it.each([
    ['the main checkout of a repository', () => repo],
    [
      'a subfolder of a worktree',
      () => {
        const subfolder = join(addLinkedWorktree(), 'docs');
        mkdirSync(subfolder);
        return subfolder;
      },
    ],
    ['a plain folder', () => makeDirectory('plain')],
    [
      'a submodule',
      () => {
        const library = realpathSync.native(makeRepo());
        git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', library, 'library');
        rmSync(library, { recursive: true, force: true });
        return join(repo, 'library');
      },
    ],
    [
      'a folder whose git link points nowhere',
      () => {
        const directory = makeDirectory('broken');
        writeFileSync(join(directory, '.git'), 'gitdir: /nonexistent/zorbulax\n');
        return directory;
      },
    ],
  ])('stays unset for %s, and the session starts', async (_label, makeSessionDirectory) => {
    const sessions = boot();

    const created = await sessions.create(specIn(makeSessionDirectory()));

    expect(created.worktree).toBeUndefined();
    expect(created.state).toBe('starting');
  });
});
