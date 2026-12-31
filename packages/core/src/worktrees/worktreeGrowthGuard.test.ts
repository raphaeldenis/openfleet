import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { OpenFleetError } from '@openfleet/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.js';
import { createFakeGh, listedPullRequest, type FakeGh } from '../github/fakeGh.testkit.js';
import { createGhRepositoryPullRequestsPort } from '../github/ghPullRequestPort.js';
import { makeRepo } from '../git/testRepo.js';
import { creatingProjectOf, writeProjectMarker } from '../git/worktreeProjectMarker.js';
import { createWorktree } from '../git/worktrees.js';
import { childEnvironmentForGit } from '../process/childEnvironment.js';
import { ProjectRepository } from '../projects/projectRepository.js';
import { createTempDirTracker } from '../tempDirTracker.js';
import { WorktreeGcDailyRepository } from './worktreeGcDailyRepository.js';
import { WorktreeGcService } from './worktreeGcService.js';
import { WorktreeGcStateRepository } from './worktreeGcStateRepository.js';
import { WorktreeGrowthGuard, type WorktreeGrowthWarning } from './worktreeGrowthGuard.js';
import { WorktreeService } from './worktreeService.js';

const tempDirs = createTempDirTracker();
const PROJECT_WITHOUT_REMOVAL = 'project-removal-off';
const PROJECT_WITH_REMOVAL = 'project-removal-on';
const LIMIT = 2;

let db: ReturnType<typeof openDatabase>;
let projects: ProjectRepository;
let state: WorktreeGcStateRepository;
let gh: FakeGh;
let worktreesRoot: string;
let repoPath: string;
let gc: WorktreeGcService;
let worktrees: WorktreeService;
let announced: WorktreeGrowthWarning[];
let isHealingBroken: boolean;
let guard: WorktreeGrowthGuard;

interface LinkedWorktree { path: string; branch: string; head: string }
let mergedWorktrees: LinkedWorktree[];

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, env: childEnvironmentForGit(process.env), encoding: 'utf8' });

async function aMergedWorktree(branch: string, { projectId = PROJECT_WITH_REMOVAL } = {}): Promise<LinkedWorktree> {
  const path = realpathSync((await createWorktree({ repoPath, branchName: branch, worktreesRoot })).path);
  await writeProjectMarker({ projectId, worktreePath: path });
  writeFileSync(join(path, `${branch}.txt`), branch);
  git(path, 'add', '.');
  git(path, 'commit', '-m', `work on ${branch}`);
  git(path, 'push', '-u', 'origin', branch);
  const worktree = { path, branch, head: git(path, 'rev-parse', 'HEAD').trim() };
  mergedWorktrees.push(worktree);
  gh.setBehaviour({ stdout: JSON.stringify(mergedWorktrees.map(({ branch: headRefName, head: headRefOid }, index) => listedPullRequest({ number: index + 1, headRefName, headRefOid, state: 'MERGED' }))) });
  return worktree;
}

const decidedByPassOfRemovalOffProject = (): Promise<void> => gc.passOfRepository({ projectId: PROJECT_WITHOUT_REMOVAL, repoPath });
const createFor = (projectId: string) => guard.check({ projectId, directory: repoPath });
const failureOf = (promise: Promise<unknown>) => promise.then(() => undefined, (error: unknown) => error as OpenFleetError);

beforeEach(() => {
  db = openDatabase(':memory:');
  projects = new ProjectRepository(db);
  state = new WorktreeGcStateRepository(db);
  projects.insert({ id: PROJECT_WITHOUT_REMOVAL, name: 'Off', docsFolderPath: null, createdAt: 'now' });
  projects.insert({ id: PROJECT_WITH_REMOVAL, name: 'On', docsFolderPath: null, createdAt: 'now' });
  projects.update(PROJECT_WITH_REMOVAL, { worktreeAutoRemoval: true });
  worktreesRoot = realpathSync(tempDirs.make('of-growth-root-'));
  const remote = realpathSync(tempDirs.make('of-growth-remote-'));
  git(remote, 'init', '--bare', '-b', 'main');
  repoPath = realpathSync(makeRepo());
  git(repoPath, 'remote', 'add', 'origin', remote);
  git(repoPath, 'push', '-u', 'origin', 'main');
  gh = createFakeGh({ stdout: '[]' });
  mergedWorktrees = [];
  announced = [];
  isHealingBroken = false;
  const sessions = [PROJECT_WITHOUT_REMOVAL, PROJECT_WITH_REMOVAL].map((projectId) => ({ id: `main-${projectId}`, projectId, directory: repoPath, state: 'closed' }));
  worktrees = new WorktreeService({ projects, worktreesRoot, gcState: state, sessions: { list: () => sessions as never, directoryRealpathOf: () => undefined } });
  gc = new WorktreeGcService({
    projects, worktrees, state, worktreesRoot, clock: () => '2026-12-09T10:00:00.000Z', daily: new WorktreeGcDailyRepository(db),
    onRepositoryCounted: (counted) => guard.noteRemovableCount(counted),
    gh: createGhRepositoryPullRequestsPort({ ghExecutable: gh.executable }), githubRepositoryOf: async () => 'acme/widgets', processCwds: async () => [],
  });
  guard = new WorktreeGrowthGuard({
    state, projects, limit: LIMIT, creatingProjectOf: (worktreePath) => creatingProjectOf({ worktreePath }),repositoryRootOf: async (directory) => directory, listedWorktreePathsOf: async (repository) => (await worktrees.listWorktreesOf(repository)).map(({ path }) => path), announce: (warning) => announced.push(warning),
    heal: (target) => (isHealingBroken ? Promise.reject(new Error('the pass cannot run')) : gc.passOfRepository(target)),
  });
});
afterEach(() => tempDirs.removeAll());

describe('the growth guard below the limit', () => {
  it('says nothing: no warning, no announcement', async () => {
    await aMergedWorktree('feat-one');
    await decidedByPassOfRemovalOffProject();

    expect(await createFor(PROJECT_WITHOUT_REMOVAL)).toBeUndefined();
    expect(announced).toEqual([]);
  });
});

describe('the growth guard for a project whose automatic removal is off', () => {
  beforeEach(async () => {
    await aMergedWorktree('feat-one');
    await aMergedWorktree('feat-two');
    await decidedByPassOfRemovalOffProject();
  });

  it('lets the creation succeed and returns the count, the limit and the repository name only', async () => {
    const warning = await createFor(PROJECT_WITHOUT_REMOVAL);

    expect(warning).toEqual({ removableCount: LIMIT, limit: LIMIT, repo: basename(repoPath) });
    expect(JSON.stringify(warning)).not.toContain(worktreesRoot);
    expect(JSON.stringify(warning)).not.toContain('feat-');
  });

  it('announces once per crossing however many creations follow, and again after the count fell under the limit', async () => {
    await createFor(PROJECT_WITHOUT_REMOVAL);
    await createFor(PROJECT_WITHOUT_REMOVAL);
    await createFor(PROJECT_WITHOUT_REMOVAL);
    expect(announced).toEqual([{ removableCount: LIMIT, limit: LIMIT, repo: basename(repoPath) }]);

    git(repoPath, 'worktree', 'remove', mergedWorktrees.shift()!.path);
    await decidedByPassOfRemovalOffProject();
    expect(await createFor(PROJECT_WITHOUT_REMOVAL)).toBeUndefined();
    await aMergedWorktree('feat-three');
    await decidedByPassOfRemovalOffProject();
    await createFor(PROJECT_WITHOUT_REMOVAL);

    expect(announced).toHaveLength(2);
  });

  it('does not count a worktree git no longer lists, even before the next pass', async () => {
    git(repoPath, 'worktree', 'remove', mergedWorktrees.shift()!.path);

    expect(await createFor(PROJECT_WITHOUT_REMOVAL)).toBeUndefined();
    expect(announced).toEqual([]);
  });

  it('announces a crossing again when a pass saw the count fall under the limit and rise back, with no creation in between', async () => {
    await createFor(PROJECT_WITHOUT_REMOVAL);
    git(repoPath, 'worktree', 'remove', mergedWorktrees.shift()!.path);
    await decidedByPassOfRemovalOffProject();
    await aMergedWorktree('feat-three');
    await decidedByPassOfRemovalOffProject();

    await createFor(PROJECT_WITHOUT_REMOVAL);

    expect(announced).toHaveLength(2);
  });

  it('removes nothing', async () => {
    await createFor(PROJECT_WITHOUT_REMOVAL);

    expect(mergedWorktrees.every(({ path }) => existsSync(path))).toBe(true);
  });
});

describe('the growth guard for a project whose automatic removal is on', () => {
  beforeEach(async () => {
    await aMergedWorktree('feat-one');
    await aMergedWorktree('feat-two');
    await decidedByPassOfRemovalOffProject();
  });

  it('removes the removable worktrees first, then lets the creation succeed', async () => {
    const warning = await createFor(PROJECT_WITH_REMOVAL);

    expect(warning).toBeUndefined();
    expect(mergedWorktrees.some(({ path }) => existsSync(path))).toBe(false);
    expect(git(repoPath, 'branch', '--list', 'feat-one')).toContain('feat-one');
  });

  it('refuses with worktree_growth_limit when the removal cannot run, naming the repository and nothing else', async () => {
    isHealingBroken = true;

    const failure = await failureOf(createFor(PROJECT_WITH_REMOVAL));

    expect(failure?.code).toBe('worktree_growth_limit');
    expect(failure?.options.detail).toEqual({ removableCount: LIMIT, limit: LIMIT, repo: basename(repoPath) });
    expect(JSON.stringify([failure?.message, failure?.options])).not.toContain(worktreesRoot);
    expect(mergedWorktrees.every(({ path }) => existsSync(path))).toBe(true);
    expect(announced).toEqual([]);
  });

  it('counts the last known states when the removal cannot run, and ignores the worktrees that are not removable', async () => {
    isHealingBroken = true;
    writeFileSync(join(mergedWorktrees[0]!.path, 'dirty.txt'), 'uncommitted');
    await decidedByPassOfRemovalOffProject();

    expect(await createFor(PROJECT_WITH_REMOVAL)).toBeUndefined();
  });
});

describe('the growth guard on a repository shared by two projects', () => {
  it('counts for a removing project only the worktrees created for it', async () => {
    await aMergedWorktree('feat-own');
    await aMergedWorktree('feat-theirs', { projectId: PROJECT_WITHOUT_REMOVAL });
    await decidedByPassOfRemovalOffProject();
    isHealingBroken = true;

    expect(await createFor(PROJECT_WITH_REMOVAL)).toBeUndefined();
  });

  it('follows the setting of the project of the call, at the same count', async () => {
    await aMergedWorktree('feat-one');
    await aMergedWorktree('feat-two');
    await decidedByPassOfRemovalOffProject();
    isHealingBroken = true;

    const withoutRemoval = await createFor(PROJECT_WITHOUT_REMOVAL);
    const withRemoval = await failureOf(createFor(PROJECT_WITH_REMOVAL));

    expect(withoutRemoval).toMatchObject({ removableCount: LIMIT });
    expect(withRemoval?.code).toBe('worktree_growth_limit');
  });

  it('treats a call without a project as a project whose removal is off', async () => {
    await aMergedWorktree('feat-one');
    await aMergedWorktree('feat-two');
    await decidedByPassOfRemovalOffProject();
    isHealingBroken = true;

    expect(await guard.check({ directory: repoPath })).toMatchObject({ removableCount: LIMIT });
  });
});
