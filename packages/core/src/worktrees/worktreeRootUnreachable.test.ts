import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.js';
import { makeRepo } from '../git/testRepo.js';
import { writeProjectMarker } from '../git/worktreeProjectMarker.js';
import { createWorktree } from '../git/worktrees.js';
import { childEnvironmentForGit } from '../process/childEnvironment.js';
import { ProjectRepository } from '../projects/projectRepository.js';
import { createTempDirTracker } from '../tempDirTracker.js';
import { WorktreeGcStateRepository } from './worktreeGcStateRepository.js';
import { WorktreeService } from './worktreeService.js';

const tempDirs = createTempDirTracker();
const PROJECT_ID = 'project-1';
const UNKNOWN_STATE_MESSAGE = 'OpenFleet cannot reach its worktrees folder for now (permissions, an unmounted volume, or a renamed, missing or empty folder), so the state of this worktree is unknown. Nothing was removed.';
const HUMAN_HINT = 'Do not remove or prune anything: check that the worktrees folder is mounted and readable.';
const unreachableRefusal = { code: 'constraint_violation', message: UNKNOWN_STATE_MESSAGE, options: { hint: HUMAN_HINT, detail: { reason: 'removal_refused' } } };

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, env: childEnvironmentForGit(process.env), encoding: 'utf8' });

let gcState: WorktreeGcStateRepository;
let worktrees: WorktreeService;
let repoPath: string;
let worktreesRoot: string;

const serviceOver = (root: string): WorktreeService => {
  const db = openDatabase(':memory:');
  const projects = new ProjectRepository(db);
  projects.insert({ id: PROJECT_ID, name: 'Fleet', docsFolderPath: null, createdAt: 'now' });
  gcState = new WorktreeGcStateRepository(db);
  return new WorktreeService({
    projects, worktreesRoot: root, gcState,
    sessions: { list: () => [{ id: 'main-session', projectId: PROJECT_ID, directory: repoPath, state: 'closed' }] as never, directoryRealpathOf: () => undefined },
  });
};

const aWorktree = async (branchName: string, root = worktreesRoot): Promise<string> => {
  const path = realpathSync((await createWorktree({ repoPath, branchName, worktreesRoot: root })).path);
  await writeProjectMarker({ projectId: PROJECT_ID, worktreePath: path });
  return path;
};
const listedEntry = async (path: string) => (await worktrees.listForRepository(repoPath)).items.find((entry) => entry.path === path);
const registeredWorktrees = (): string => git(repoPath, 'worktree', 'list', '--porcelain');
const renameAway = (folder: string): string => {
  const away = join(tempDirs.make('of-unreachable-elsewhere-'), 'renamed-root');
  renameSync(folder, away);
  return away;
};

beforeEach(() => {
  repoPath = realpathSync(makeRepo());
  worktreesRoot = realpathSync(tempDirs.make('of-unreachable-root-'));
  worktrees = serviceOver(worktreesRoot);
});
afterEach(() => tempDirs.removeAll());

describe('listing while the worktrees root cannot be reached', () => {
  const unreachable = { isUnreachable: true, isUnderWorktreesRoot: true, removable: false, notRemovableReason: 'removal_refused', isPrunable: false, isDirty: true };

  it('lists a worktree OpenFleet created as unreachable, not as outside its root, once the root is renamed', async () => {
    const path = await aWorktree('feat-healthy');
    expect(await listedEntry(path)).toMatchObject({ isUnderWorktreesRoot: true, removable: true });

    renameAway(worktreesRoot);

    expect(await listedEntry(path)).toMatchObject({ ...unreachable, branch: 'feat-healthy' });
  });

  it('lists it as unreachable, not as missing, when the root is there but empty', async () => {
    const path = await aWorktree('feat-healthy');

    renameAway(worktreesRoot);
    mkdirSync(worktreesRoot);

    expect(await listedEntry(path)).toMatchObject(unreachable);
  });

  it('reads the only worktree, its folder deleted, as unreachable, and as missing once the root holds something', async () => {
    const path = await aWorktree('feat-deleted');
    rmSync(path, { recursive: true });
    expect(await listedEntry(path)).toMatchObject(unreachable);

    await aWorktree('feat-neighbour');

    const entry = await listedEntry(path);
    expect(entry).toMatchObject({ isPrunable: true, removable: false, notRemovableReason: 'missing' });
    expect(entry).not.toHaveProperty('isUnreachable');
  });

  it('lists it as unreachable when the root cannot be read', async () => {
    const path = await aWorktree('feat-healthy');
    chmodSync(worktreesRoot, 0o000);

    try {
      expect(await listedEntry(path)).toMatchObject(unreachable);
    } finally {
      chmodSync(worktreesRoot, 0o700);
    }
  });

  it('lists it as unreachable when the root is a link to a folder that is away', async () => {
    const volume = realpathSync(tempDirs.make('of-unreachable-volume-'));
    const linkedRoot = join(worktreesRoot, 'link');
    symlinkSync(volume, linkedRoot);
    const path = await aWorktree('feat-healthy', linkedRoot);
    worktrees = serviceOver(linkedRoot);

    renameAway(volume);

    expect(await listedEntry(path)).toMatchObject(unreachable);
  });

  it('still says a worktree made outside the root is outside it', async () => {
    const elsewhere = await aWorktree('feat-elsewhere', realpathSync(tempDirs.make('of-unreachable-other-')));

    renameAway(worktreesRoot);

    const entry = await listedEntry(elsewhere);
    expect(entry).toMatchObject({ isUnderWorktreesRoot: false, removable: false, notRemovableReason: 'outside_root' });
    expect(entry).not.toHaveProperty('isUnreachable');
  });

  it('lists the normal state again once the root is back, without a restart', async () => {
    const path = await aWorktree('feat-healthy');
    const away = renameAway(worktreesRoot);
    await listedEntry(path);

    renameSync(away, worktreesRoot);

    const entry = await listedEntry(path);
    expect(entry).toMatchObject({ removable: true, isDirty: false });
    expect(entry).not.toHaveProperty('isUnreachable');
  });
});

describe('removing while the worktrees root cannot be reached', () => {
  it('refuses with what a human is to check, and changes nothing', async () => {
    const path = await aWorktree('feat-healthy');
    gcState.save({ worktreePath: path, repoPath, branch: 'feat-healthy', githubRepository: '', decision: 'removable', reason: 'merged', decidedAt: 'now' });
    const recordBefore = gcState.get(path);
    const registrationBefore = registeredWorktrees().replace(/^prunable.*\n/m, '');
    const away = renameAway(worktreesRoot);

    await expect(worktrees.removeFromRepository(repoPath, path)).rejects.toMatchObject(unreachableRefusal);

    renameSync(away, worktreesRoot);
    expect(existsSync(join(path, '.git'))).toBe(true);
    expect(registeredWorktrees()).toBe(registrationBefore);
    expect(gcState.get(path)).toEqual(recordBefore);
  });

  it('refuses the same way a recorded removal git no longer lists', async () => {
    const path = join(worktreesRoot, 'gone');
    gcState.save({ worktreePath: path, repoPath, branch: 'feat-gone', githubRepository: '', decision: 'to_triage', reason: 'removal_refused', decidedAt: 'now' });

    await expect(worktrees.removeForProject(PROJECT_ID, path)).rejects.toMatchObject(unreachableRefusal);
    expect(gcState.get(path)).toBeDefined();
  });

  it('does not find, in one repository, a recorded removal of another', async () => {
    const path = join(worktreesRoot, 'gone');
    const otherRepoPath = realpathSync(makeRepo());
    gcState.save({ worktreePath: path, repoPath: otherRepoPath, branch: 'feat-gone', githubRepository: '', decision: 'to_triage', reason: 'removal_refused', decidedAt: 'now' });

    await expect(worktrees.removeFromRepository(repoPath, path)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('keeps it through the stale cleanup with apply', async () => {
    const path = await aWorktree('feat-healthy');
    renameAway(worktreesRoot);

    const cleanup = await worktrees.cleanStaleForProject(PROJECT_ID, { apply: true });

    expect(cleanup.removed).toEqual([]);
    expect(cleanup.items).toMatchObject([{ path, reason: 'removal_refused', eligible: false, outcome: 'kept' }]);
    expect(registeredWorktrees()).toContain(path);
  });
});
