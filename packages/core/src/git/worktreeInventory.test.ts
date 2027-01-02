import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { OpenFleetError } from '@openfleet/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { describeError } from '../errors/describeError.js';
import { childEnvironmentForGit } from '../process/childEnvironment.js';
import { createTempDirTracker } from '../tempDirTracker.js';
import { pathWithFailingCommand } from './failingListingGit.testkit.js';
import { makeRepo } from './testRepo.js';
import { listRepoWorktrees, notRemovableReasonOf, removeWorktree, upstreamStateOf } from './worktreeInventory.js';
import { createWorktree } from './worktrees.js';

const tempDirs = createTempDirTracker();
afterEach(() => tempDirs.removeAll());

const gitEnv = childEnvironmentForGit(process.env);
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'protocol.file.allow=always', ...args], { cwd, env: gitEnv, encoding: 'utf8' });

interface Fixture { repoPath: string; worktreesRoot: string }
const aFixture = (): Fixture => ({ repoPath: realpathSync(makeRepo()), worktreesRoot: realpathSync(tempDirs.make('of-wt-root-')) });
const aWorktree = async (fixture: Fixture, branchName: string): Promise<string> => {
  const created = await createWorktree({ repoPath: fixture.repoPath, branchName, worktreesRoot: fixture.worktreesRoot });
  return realpathSync(created.path);
};
const worktreePathsOf = (repoPath: string): string[] =>
  git(repoPath, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).map((line) => line.slice('worktree '.length));
const entryFor = async (fixture: Fixture, path: string) => (await listRepoWorktrees(fixture)).find((entry) => entry.path === path);

const OUTLAST_THE_REMOVAL_BOUND = 'exec /bin/sleep 8';
const DIE_FROM_AN_OUTSIDE_SIGNAL = 'kill -TERM $$';

/** An environment whose `git worktree remove` deletes one file of the worktree, then ends as told; every other git command is the real one. */
function envWithGitThatDeletesThen(ending: string, fileName: string): NodeJS.ProcessEnv {
  const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { env: gitEnv, encoding: 'utf8' }).trim();
  const binDir = tempDirs.make('of-stopping-git-');
  const script = ['#!/bin/sh', 'if [ "$1 $2" = "worktree remove" ]; then', `  /bin/mv "$4/${fileName}" "${binDir}/taken"`, `  ${ending}`, 'fi', `exec "${realGit}" "$@"`, ''].join('\n');
  writeFileSync(join(binDir, 'git'), script, { mode: 0o755 });
  return { ...gitEnv, PATH: `${binDir}${delimiter}${gitEnv['PATH']}` };
}

async function expectRefusal(removal: Promise<unknown>, reason: string): Promise<void> {
  const refusal = await removal.then(() => undefined, (error: unknown) => error);
  expect(refusal).toBeInstanceOf(OpenFleetError);
  expect(refusal).toMatchObject({ code: 'constraint_violation', options: { detail: { reason } } });
}

describe('upstreamStateOf', () => {
  /** A linked worktree whose branch is pushed to a bare remote. */
  async function aPushedWorktree() {
    const fixture = aFixture();
    const remote = realpathSync(tempDirs.make('of-wt-remote-'));
    git(remote, 'init', '--bare', '-b', 'main');
    git(fixture.repoPath, 'remote', 'add', 'origin', remote);
    const path = await aWorktree(fixture, 'task/pushed');
    git(path, 'push', '-u', 'origin', 'task/pushed');
    return { fixture, worktree: (await entryFor(fixture, path))! };
  }

  it('answers upstream_gone when the remote-tracking branch no longer exists', async () => {
    const { fixture, worktree } = await aPushedWorktree();
    git(fixture.repoPath, 'update-ref', '-d', 'refs/remotes/origin/task/pushed');

    expect(await upstreamStateOf(worktree)).toBe('upstream_gone');
  });

  it('throws git_unavailable for a broken remote-tracking ref file, which is not a vanished upstream', async () => {
    const { fixture, worktree } = await aPushedWorktree();
    writeFileSync(join(fixture.repoPath, '.git', 'refs', 'remotes', 'origin', 'task', 'pushed'), 'not a sha\n');

    await expect(upstreamStateOf(worktree)).rejects.toMatchObject({ code: 'git_unavailable' });
  });

  it('throws git_unavailable when the remote-tracking ref file cannot be opened', async () => {
    const { fixture, worktree } = await aPushedWorktree();
    const refFile = join(fixture.repoPath, '.git', 'refs', 'remotes', 'origin', 'task', 'pushed');
    rmSync(refFile);
    symlinkSync('pushed', refFile);

    await expect(upstreamStateOf(worktree)).rejects.toMatchObject({ code: 'git_unavailable' });
  });

  it.each([
    ['a deprecated setting', (repoPath: string) => { git(repoPath, 'config', 'core.fsyncObjectFiles', 'true'); }],
    ['a broken ref under the vanished name', (repoPath: string) => {
      const folder = join(repoPath, '.git', 'refs', 'remotes', 'origin', 'task', 'pushed');
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'old'), 'not a sha\n');
    }],
  ])('answers upstream_gone for a deleted ref while git warns about %s', async (_case, makeGitWarn) => {
    const { fixture, worktree } = await aPushedWorktree();
    git(fixture.repoPath, 'update-ref', '-d', 'refs/remotes/origin/task/pushed');
    makeGitWarn(fixture.repoPath);

    expect(await upstreamStateOf(worktree)).toBe('upstream_gone');
  });

  it('throws git_unavailable for a remote-tracking ref that holds the null object id', async () => {
    const { fixture, worktree } = await aPushedWorktree();
    writeFileSync(join(fixture.repoPath, '.git', 'refs', 'remotes', 'origin', 'task', 'pushed'), `${'0'.repeat(40)}\n`);

    await expect(upstreamStateOf(worktree)).rejects.toMatchObject({ code: 'git_unavailable' });
  });

  it('throws git_unavailable when git fails to list the vanished ref', async () => {
    const { fixture, worktree } = await aPushedWorktree();
    git(fixture.repoPath, 'update-ref', '-d', 'refs/remotes/origin/task/pushed');
    const path = pathWithFailingCommand({ binDirectory: tempDirs.make('of-failing-git-'), argumentsPattern: '"for-each-ref --format=%(refname) "*', inheritedPath: gitEnv['PATH'] });

    await expect(upstreamStateOf(worktree, { ...gitEnv, PATH: path })).rejects.toMatchObject({ code: 'git_unavailable' });
  });

  it('answers upstream_gone when other remote-tracking branches live under the vanished name', async () => {
    const { fixture, worktree } = await aPushedWorktree();
    git(fixture.repoPath, 'update-ref', '-d', 'refs/remotes/origin/task/pushed');
    git(fixture.repoPath, 'update-ref', 'refs/remotes/origin/task/pushed/follow-up', 'HEAD');

    expect(await upstreamStateOf(worktree)).toBe('upstream_gone');
  });

  it('throws git_unavailable when the repository can no longer be read', async () => {
    const { fixture, worktree } = await aPushedWorktree();
    writeFileSync(join(fixture.repoPath, '.git', 'config'), '[core\n');

    await expect(upstreamStateOf(worktree)).rejects.toMatchObject({ code: 'git_unavailable' });
  });

  it.each([['for-each-ref'], ['rev-parse'], ['rev-list']])('throws git_unavailable when git %s fails', async (command) => {
    const { worktree } = await aPushedWorktree();
    const path = pathWithFailingCommand({ binDirectory: tempDirs.make('of-failing-git-'), argumentsPattern: `"${command} "*`, inheritedPath: gitEnv['PATH'] });

    await expect(upstreamStateOf(worktree, { ...gitEnv, PATH: path })).rejects.toMatchObject({ code: 'git_unavailable' });
  });
});

describe('listRepoWorktrees', () => {
  it('lists the main worktree first, then the linked ones, with branch, head and the root they live under', async () => {
    const fixture = aFixture();
    const linked = await aWorktree(fixture, 'task/one');

    const entries = await listRepoWorktrees(fixture);

    expect(entries.map((entry) => entry.path)).toEqual([fixture.repoPath, linked]);
    expect(entries[0]).toMatchObject({ repoPath: fixture.repoPath, branch: 'main', isMain: true, isUnderWorktreesRoot: false, isDetached: false, isLocked: false, isDirty: false });
    expect(entries[1]).toMatchObject({ branch: 'task/one', isMain: false, isUnderWorktreesRoot: true, isDetached: false, isLocked: false, isDirty: false });
    expect(entries[1]!.head).toMatch(/^[0-9a-f]{7,40}$/);
  });

  it('flags a detached HEAD, a locked worktree and an untracked file', async () => {
    const fixture = aFixture();
    const detached = await aWorktree(fixture, 'task/detached');
    git(detached, 'checkout', '--detach');
    const locked = await aWorktree(fixture, 'task/locked');
    git(fixture.repoPath, 'worktree', 'lock', '--reason', 'in use elsewhere', locked);
    const dirty = await aWorktree(fixture, 'task/dirty');
    writeFileSync(join(dirty, 'notes.txt'), 'wip\n');

    expect(await entryFor(fixture, detached)).toMatchObject({ branch: null, isDetached: true });
    expect(await entryFor(fixture, locked)).toMatchObject({ isLocked: true });
    expect(await entryFor(fixture, dirty)).toMatchObject({ isDirty: true });
  });

  it('does not call a worktree dirty because of ignored files only', async () => {
    const fixture = aFixture();
    writeFileSync(join(fixture.repoPath, '.gitignore'), 'node_modules/\n.env\n');
    git(fixture.repoPath, 'add', '.gitignore');
    git(fixture.repoPath, 'commit', '-m', 'ignore');
    const worktree = await aWorktree(fixture, 'task/ignored');
    mkdirSync(join(worktree, 'node_modules'));
    writeFileSync(join(worktree, 'node_modules', 'dep.js'), 'x');
    writeFileSync(join(worktree, '.env'), 'SECRET=1');

    expect(await entryFor(fixture, worktree)).toMatchObject({ isDirty: false });
  });

  it('flags a worktree whose directory is gone as prunable', async () => {
    const fixture = aFixture();
    const worktree = await aWorktree(fixture, 'task/gone');
    await aWorktree(fixture, 'task/neighbour');
    rmSync(worktree, { recursive: true, force: true });

    expect(await entryFor(fixture, worktree)).toMatchObject({ isPrunable: true });
  });

  it('keeps a worktree whose directory is gone under the root and not removable because it is missing', async () => {
    const fixture = aFixture();
    const worktree = await aWorktree(fixture, 'task/vanished');
    await aWorktree(fixture, 'task/neighbour');
    rmSync(worktree, { recursive: true, force: true });

    const entry = await entryFor(fixture, worktree);

    expect(entry).toMatchObject({ isPrunable: true, isUnderWorktreesRoot: true });
    expect(notRemovableReasonOf(entry!)).toBe('missing');
  });

  it('answers an empty list for a directory that is not a git repository', async () => {
    const notARepository = tempDirs.make('of-not-a-repo-');

    expect(await listRepoWorktrees({ repoPath: notARepository, worktreesRoot: tempDirs.make('of-wt-root-') })).toEqual([]);
  });
});

describe('removeWorktree', () => {
  it('removes a clean worktree directory and its git entry, and keeps the branch', async () => {
    const fixture = aFixture();
    const worktree = await aWorktree(fixture, 'task/clean');

    const result = await removeWorktree({ ...fixture, worktreePath: worktree });

    expect(result).toEqual({ removed: worktree, branch: 'task/clean', ignoredFileCount: 0 });
    expect(existsSync(worktree)).toBe(false);
    expect(worktreePathsOf(fixture.repoPath)).toEqual([fixture.repoPath]);
    expect(git(fixture.repoPath, 'branch', '--list', 'task/clean').trim()).toContain('task/clean');
  });

  it('removes a worktree that holds ignored files only, and says how many ignored files went with it', async () => {
    const fixture = aFixture();
    writeFileSync(join(fixture.repoPath, '.gitignore'), 'node_modules/\n.env\n');
    git(fixture.repoPath, 'add', '.gitignore');
    git(fixture.repoPath, 'commit', '-m', 'ignore');
    const worktree = await aWorktree(fixture, 'task/ignored');
    mkdirSync(join(worktree, 'node_modules'));
    writeFileSync(join(worktree, 'node_modules', 'a.js'), 'x');
    writeFileSync(join(worktree, 'node_modules', 'b.js'), 'x');
    writeFileSync(join(worktree, '.env'), 'SECRET=1');

    const result = await removeWorktree({ ...fixture, worktreePath: worktree });

    expect(result.ignoredFileCount).toBe(3);
    expect(existsSync(worktree)).toBe(false);
  });

  it('lets the same branch come back through createWorktree after its worktree was removed', async () => {
    const fixture = aFixture();
    const worktree = await aWorktree(fixture, 'task/again');
    writeFileSync(join(worktree, 'kept.txt'), 'x');
    git(worktree, 'add', 'kept.txt');
    git(worktree, 'commit', '-m', 'work');
    await removeWorktree({ ...fixture, worktreePath: worktree });

    const again = await aWorktree(fixture, 'task/again');

    expect(existsSync(join(again, 'kept.txt'))).toBe(true);
  });

  describe('refuses, leaves the worktree and the branch untouched, and says why', () => {
    const expectUntouched = (fixture: Fixture, worktree: string, pathsBefore: string[]): void => {
      expect(existsSync(worktree)).toBe(true);
      expect(worktreePathsOf(fixture.repoPath)).toEqual(pathsBefore);
    };

    it('an untracked file: dirty', async () => {
      const fixture = aFixture();
      const worktree = await aWorktree(fixture, 'task/untracked');
      writeFileSync(join(worktree, 'new.txt'), 'x');
      const pathsBefore = worktreePathsOf(fixture.repoPath);

      await expectRefusal(removeWorktree({ ...fixture, worktreePath: worktree }), 'dirty');

      expectUntouched(fixture, worktree, pathsBefore);
      expect(existsSync(join(worktree, 'new.txt'))).toBe(true);
    });

    it('a modified tracked file: dirty', async () => {
      const fixture = aFixture();
      writeFileSync(join(fixture.repoPath, 'tracked.txt'), 'one\n');
      git(fixture.repoPath, 'add', 'tracked.txt');
      git(fixture.repoPath, 'commit', '-m', 'tracked');
      const worktree = await aWorktree(fixture, 'task/modified');
      writeFileSync(join(worktree, 'tracked.txt'), 'two\n');

      await expectRefusal(removeWorktree({ ...fixture, worktreePath: worktree }), 'dirty');

      expect(existsSync(worktree)).toBe(true);
    });

    it('a staged file: dirty', async () => {
      const fixture = aFixture();
      const worktree = await aWorktree(fixture, 'task/staged');
      writeFileSync(join(worktree, 'staged.txt'), 'x');
      git(worktree, 'add', 'staged.txt');

      await expectRefusal(removeWorktree({ ...fixture, worktreePath: worktree }), 'dirty');

      expect(existsSync(worktree)).toBe(true);
    });

    it('a detached HEAD: detached', async () => {
      const fixture = aFixture();
      const worktree = await aWorktree(fixture, 'task/detach');
      git(worktree, 'checkout', '--detach');
      const pathsBefore = worktreePathsOf(fixture.repoPath);

      await expectRefusal(removeWorktree({ ...fixture, worktreePath: worktree }), 'detached');

      expectUntouched(fixture, worktree, pathsBefore);
    });

    it('a locked worktree: locked', async () => {
      const fixture = aFixture();
      const worktree = await aWorktree(fixture, 'task/lock');
      git(fixture.repoPath, 'worktree', 'lock', worktree);
      const pathsBefore = worktreePathsOf(fixture.repoPath);

      await expectRefusal(removeWorktree({ ...fixture, worktreePath: worktree }), 'locked');

      expectUntouched(fixture, worktree, pathsBefore);
    });

    it('the main worktree: main', async () => {
      const fixture = aFixture();
      await aWorktree(fixture, 'task/other');

      await expectRefusal(removeWorktree({ ...fixture, worktreePath: fixture.repoPath }), 'main');

      expect(existsSync(join(fixture.repoPath, '.git'))).toBe(true);
    });

    it('a worktree outside the worktrees root: outside_root', async () => {
      const fixture = aFixture();
      const elsewhere = join(realpathSync(tempDirs.make('of-elsewhere-')), 'handmade');
      git(fixture.repoPath, 'worktree', 'add', '-b', 'handmade', elsewhere);
      const pathsBefore = worktreePathsOf(fixture.repoPath);

      await expectRefusal(removeWorktree({ ...fixture, worktreePath: elsewhere }), 'outside_root');

      expectUntouched(fixture, elsewhere, pathsBefore);
    });

    it('a worktree whose directory is gone: missing', async () => {
      const fixture = aFixture();
      const worktree = await aWorktree(fixture, 'task/vanished');
      await aWorktree(fixture, 'task/neighbour');
      rmSync(worktree, { recursive: true, force: true });
      const pathsBefore = worktreePathsOf(fixture.repoPath);

      await expectRefusal(removeWorktree({ ...fixture, worktreePath: worktree }), 'missing');

      expect(worktreePathsOf(fixture.repoPath)).toEqual(pathsBefore);
    });

    it('a worktree outside the root whose directory is gone: outside_root', async () => {
      const fixture = aFixture();
      const elsewhere = join(realpathSync(tempDirs.make('of-elsewhere-')), 'handmade');
      git(fixture.repoPath, 'worktree', 'add', '-b', 'handmade', elsewhere);
      rmSync(elsewhere, { recursive: true, force: true });

      await expectRefusal(removeWorktree({ ...fixture, worktreePath: elsewhere }), 'outside_root');
    });

    it('a worktree in a sibling directory that merely shares the root name as a prefix: outside_root', async () => {
      const parent = realpathSync(tempDirs.make('of-wt-parent-'));
      const fixture: Fixture = { repoPath: realpathSync(makeRepo()), worktreesRoot: join(parent, 'worktrees') };
      const lookalikeRoot = `${fixture.worktreesRoot}-evil`;
      mkdirSync(fixture.worktreesRoot);
      mkdirSync(lookalikeRoot);
      const lookalike = join(lookalikeRoot, 'x');
      git(fixture.repoPath, 'worktree', 'add', '-b', 'lookalike', lookalike);
      const pathsBefore = worktreePathsOf(fixture.repoPath);

      await expectRefusal(removeWorktree({ ...fixture, worktreePath: lookalike }), 'outside_root');

      expectUntouched(fixture, lookalike, pathsBefore);
    });

    it('a worktree reached through a symlink placed in the root that points outside: outside_root', async () => {
      const fixture = aFixture();
      const elsewhere = join(realpathSync(tempDirs.make('of-elsewhere-')), 'handmade');
      git(fixture.repoPath, 'worktree', 'add', '-b', 'handmade', elsewhere);
      const escapeLink = join(fixture.worktreesRoot, 'escape');
      symlinkSync(elsewhere, escapeLink);
      const pathsBefore = worktreePathsOf(fixture.repoPath);

      await expectRefusal(removeWorktree({ ...fixture, worktreePath: escapeLink }), 'outside_root');

      expectUntouched(fixture, elsewhere, pathsBefore);
    });

    it('a worktree whose state cannot be read: status_failed', async () => {
      const fixture = aFixture();
      const worktree = await aWorktree(fixture, 'task/unreadable');
      writeFileSync(join(worktree, '.git'), 'gitdir: /nonexistent/of-broken\n');
      const pathsBefore = worktreePathsOf(fixture.repoPath);

      await expectRefusal(removeWorktree({ ...fixture, worktreePath: worktree }), 'status_failed');

      expectUntouched(fixture, worktree, pathsBefore);
    });

    it('a worktree that holds a submodule: submodules', async () => {
      const fixture = aFixture();
      const library = realpathSync(makeRepo());
      git(fixture.repoPath, 'submodule', 'add', library, 'lib');
      git(fixture.repoPath, 'commit', '-m', 'add submodule');
      const worktree = await aWorktree(fixture, 'task/submodule');
      git(worktree, 'submodule', 'update', '--init');
      const pathsBefore = worktreePathsOf(fixture.repoPath);

      await expectRefusal(removeWorktree({ ...fixture, worktreePath: worktree }), 'submodules');

      expectUntouched(fixture, worktree, pathsBefore);
    });

    it('a path that is not a worktree of the repository: not_found, and nothing is deleted', async () => {
      const fixture = aFixture();
      const stranger = join(fixture.worktreesRoot, 'not-a-worktree');
      mkdirSync(stranger);
      writeFileSync(join(stranger, 'precious.txt'), 'x');

      const refusal = await removeWorktree({ ...fixture, worktreePath: stranger }).then(() => undefined, (error: unknown) => error);

      expect(refusal).toBeInstanceOf(OpenFleetError);
      expect(refusal).toMatchObject({ code: 'not_found' });
      expect(existsSync(join(stranger, 'precious.txt'))).toBe(true);
    });

    it('a missing path far longer than any the OS accepts: not found, like any other unknown path', async () => {
      const fixture = aFixture();
      const endlessPath = join(fixture.worktreesRoot, '/a'.repeat(50_000));

      const removal = removeWorktree({ ...fixture, worktreePath: endlessPath });

      await expect(removal).rejects.toMatchObject({ code: 'not_found' });
    });

    it('a worktree that turns dirty after the checks: git refuses and the new file survives (no --force)', async () => {
      const fixture = aFixture();
      const worktree = await aWorktree(fixture, 'task/race');

      const removal = removeWorktree({ ...fixture, worktreePath: worktree, afterChecks: () => writeFileSync(join(worktree, 'late.txt'), 'x') });

      await expectRefusal(removal, 'removal_refused');
      expect(existsSync(join(worktree, 'late.txt'))).toBe(true);
      expect(git(fixture.repoPath, 'branch', '--list', 'task/race').trim()).toContain('task/race');
    });
  });

  it.each([
    ['its folder is gone', (worktree: string) => rmSync(worktree, { recursive: true })],
    ['its folder is there without its .git file', (worktree: string) => rmSync(join(worktree, '.git'))],
  ])('advises for a missing worktree steps that work when %s, and drop no other registration', async (_state, breakIt) => {
    const fixture = aFixture();
    const broken = await aWorktree(fixture, 'task/broken');
    const unmounted = await aWorktree(fixture, 'task/unmounted');
    const neighbour = await aWorktree(fixture, 'task/neighbour');
    breakIt(broken);
    rmSync(unmounted, { recursive: true });

    const refusal = await removeWorktree({ ...fixture, worktreePath: broken }).then(() => undefined, (error: unknown) => error);

    expect(describeError(refusal)).toMatchObject({
      message: 'git finds no worktree in this directory: it is gone or has lost its .git file.',
      hint: 'Save any files left in it, delete the directory if it is still there, then run git worktree remove <path> in its repository: it drops that registration only.',
    });
    rmSync(broken, { recursive: true, force: true });
    git(fixture.repoPath, 'worktree', 'remove', broken);
    expect(worktreePathsOf(fixture.repoPath)).toEqual([fixture.repoPath, neighbour, unmounted]);
  });

  it('when git refuses and keeps the worktree, points to git status, which answers there, and names no cause', async () => {
    const fixture = aFixture();
    const worktree = await aWorktree(fixture, 'task/refused');

    const failure = await removeWorktree({ ...fixture, worktreePath: worktree, afterChecks: () => writeFileSync(join(worktree, 'late.txt'), 'x') }).then(() => undefined, (error: unknown) => error);

    expect(describeError(failure)).toMatchObject({ message: 'git refused to remove the worktree.', hint: 'Check it with git status.' });
    expect(git(worktree, 'status', '--porcelain')).toContain('late.txt');
  });

  it('tells a human to commit or stash the files of a dirty worktree', async () => {
    const fixture = aFixture();
    const worktree = await aWorktree(fixture, 'task/zorbulax-dirty');
    writeFileSync(join(worktree, 'wip.txt'), 'x');

    const failure = await removeWorktree({ ...fixture, worktreePath: worktree }).then(() => undefined, (error: unknown) => error);

    expect(describeError(failure)).toMatchObject({ hint: 'Commit or stash them first.' });
  });

  it('when git is stopped part way, says not to commit what is left and to look for files to keep before deleting it', async () => {
    const fixture = aFixture();
    writeFileSync(join(fixture.repoPath, 'alpha.txt'), 'a\n');
    git(fixture.repoPath, 'add', 'alpha.txt');
    git(fixture.repoPath, 'commit', '-m', 'alpha');
    const worktree = await aWorktree(fixture, 'task/stopped');
    const env = envWithGitThatDeletesThen(OUTLAST_THE_REMOVAL_BOUND, 'alpha.txt');

    const failure = await removeWorktree({ ...fixture, worktreePath: worktree, env, removalTimeoutMs: 3_000 }).then(() => undefined, (error: unknown) => error);

    expect(failure).toMatchObject({ code: 'constraint_violation', options: { detail: { reason: 'removal_refused' } } });
    expect(existsSync(join(worktree, 'alpha.txt'))).toBe(false);
    const envelope = describeError(failure);
    expect(envelope.message).toMatch(/^do not commit what is left: git was stopped/);
    expect(envelope.message).toContain('half removed');
    expect(envelope.hint).toMatch(/files to keep.*git status.*if it fails, look through the directory.*Then delete.*git worktree remove <path>/);
    expect(envelope.hint).toContain('The branch is kept.');
    expect(envelope.hint).not.toContain('prune');
  });

  it('once a half-removed directory is deleted, git worktree remove drops that registration and no other', async () => {
    const fixture = aFixture();
    const halfRemoved = await aWorktree(fixture, 'task/half-removed');
    const unmounted = await aWorktree(fixture, 'task/unmounted');
    rmSync(halfRemoved, { recursive: true });
    rmSync(unmounted, { recursive: true });

    git(fixture.repoPath, 'worktree', 'remove', halfRemoved);

    expect(worktreePathsOf(fixture.repoPath)).toEqual([realpathSync(fixture.repoPath), unmounted]);
  });

  it('when git is killed from outside part way, also says not to commit what is left', async () => {
    const fixture = aFixture();
    writeFileSync(join(fixture.repoPath, 'alpha.txt'), 'a\n');
    git(fixture.repoPath, 'add', 'alpha.txt');
    git(fixture.repoPath, 'commit', '-m', 'alpha');
    const worktree = await aWorktree(fixture, 'task/killed');
    const env = envWithGitThatDeletesThen(DIE_FROM_AN_OUTSIDE_SIGNAL, 'alpha.txt');

    const failure = await removeWorktree({ ...fixture, worktreePath: worktree, env }).then(() => undefined, (error: unknown) => error);

    expect(existsSync(join(worktree, 'alpha.txt'))).toBe(false);
    expect(describeError(failure).message).toMatch(/^do not commit what is left: git was stopped/);
  });

  it('matches the worktree through a symlinked spelling of its path', async () => {
    const fixture = aFixture();
    const worktree = await aWorktree(fixture, 'task/symlink');
    const alias = join(tempDirs.make('of-alias-'), 'alias');
    symlinkSync(worktree, alias);

    const result = await removeWorktree({ ...fixture, worktreePath: alias });

    expect(result.removed).toBe(worktree);
    expect(existsSync(worktree)).toBe(false);
  });

  it('removes a worktree whose directory name has spaces and shell metacharacters without running anything', async () => {
    const fixture = aFixture();
    const hostile = join(fixture.worktreesRoot, 'a b $(touch pwned) `id`;x');
    git(fixture.repoPath, 'worktree', 'add', '-b', 'hostile', hostile);

    const result = await removeWorktree({ ...fixture, worktreePath: hostile });

    expect(result.branch).toBe('hostile');
    expect(existsSync(hostile)).toBe(false);
    expect(existsSync(join(fixture.repoPath, 'pwned'))).toBe(false);
    expect(existsSync(join(fixture.worktreesRoot, 'pwned'))).toBe(false);
  });
});
