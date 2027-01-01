import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { openDatabase } from '../db/database.js';
import { createFakeGh, listedPullRequest, type FakeGh } from '../github/fakeGh.testkit.js';
import { createGhRepositoryPullRequestsPort } from '../github/ghPullRequestPort.js';
import { makeRepo } from '../git/testRepo.js';
import { writeProjectMarker } from '../git/worktreeProjectMarker.js';
import { createWorktree } from '../git/worktrees.js';
import { childEnvironmentForGit } from '../process/childEnvironment.js';
import { ProjectRepository } from '../projects/projectRepository.js';
import { createTempDirTracker } from '../tempDirTracker.js';
import { WorktreeGcDailyRepository } from './worktreeGcDailyRepository.js';
import { WorktreeGcService } from './worktreeGcService.js';
import { WorktreeGcStateRepository } from './worktreeGcStateRepository.js';
import { WorktreeService } from './worktreeService.js';

const tempDirs = createTempDirTracker();
const PROJECT_ID = 'project-1';
const GITHUB_REPOSITORY = 'acme/widgets';

let db: ReturnType<typeof openDatabase>;
let projects: ProjectRepository;
let state: WorktreeGcStateRepository;
let gh: FakeGh;
let worktreesRoot: string;
let repoPath: string;
let afterRemovalChecks: (worktreePath: string) => void;
let service: WorktreeGcService;
let worktrees: WorktreeService;

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, env: childEnvironmentForGit(process.env), encoding: 'utf8' });

const buildService = (): WorktreeGcService => {
  worktrees = new WorktreeService({
    projects, worktreesRoot, gcState: state,
    sessions: { list: () => [{ id: 'main-session', projectId: PROJECT_ID, directory: repoPath, state: 'closed' }] as never, directoryRealpathOf: () => undefined },
  });
  return new WorktreeGcService({
    projects, worktrees, state, worktreesRoot, clock: () => '2026-12-08T10:00:00.000Z',
    gh: createGhRepositoryPullRequestsPort({ ghExecutable: gh.executable }),
    githubRepositoryOf: async () => GITHUB_REPOSITORY,
    processCwds: async () => [],
    daily: new WorktreeGcDailyRepository(db),
    afterRemovalChecks: (worktreePath) => afterRemovalChecks(worktreePath),
  });
};

interface LinkedWorktree { path: string; branch: string; head: string }

/** A linked worktree with one commit of its own, pushed to the remote. */
async function aWorktree(branch: string): Promise<LinkedWorktree> {
  const path = realpathSync((await createWorktree({ repoPath, branchName: branch, worktreesRoot })).path);
  await writeProjectMarker({ projectId: PROJECT_ID, worktreePath: path });
  writeFileSync(join(path, `${branch}.txt`), branch);
  git(path, 'add', '.');
  git(path, 'commit', '-m', `work on ${branch}`);
  git(path, 'push', '-u', 'origin', branch);
  return { path, branch, head: git(path, 'rev-parse', 'HEAD').trim() };
}

const ghListsMergedPullRequestOf = ({ branch, head }: LinkedWorktree): void =>
  gh.setBehaviour({ stdout: JSON.stringify([listedPullRequest({ number: 7, headRefName: branch, headRefOid: head, state: 'MERGED' })]) });
const turnAutoRemovalOn = (): void => { projects.update(PROJECT_ID, { worktreeAutoRemoval: true }); };
const inventoryOf = async (path: string) => (await worktrees.listForRepository(repoPath)).items.find((entry) => entry.path === path);
const judgementOf = async (path: string) => {
  const entry = await inventoryOf(path);
  return { decision: entry?.decision, reason: entry?.reason, prState: entry?.prState };
};
const registeredWorktreePaths = (): string => git(repoPath, 'worktree', 'list', '--porcelain');

/** An ignored folder git cannot empty: the removal drops the registration and leaves the files. */
async function aPartlyRemovedWorktree(): Promise<LinkedWorktree> {
  writeFileSync(join(repoPath, '.git', 'info', 'exclude'), 'cache/\n');
  const worktree = await aWorktree('feat-a');
  mkdirSync(join(worktree.path, 'cache'));
  writeFileSync(join(worktree.path, 'cache', 'entry.bin'), 'x');
  chmodSync(join(worktree.path, 'cache'), 0o555);
  ghListsMergedPullRequestOf(worktree);
  turnAutoRemovalOn();
  await service.runAllProjects();
  return worktree;
}

async function whileTheWorktreesRootIsAway(meanwhile: () => Promise<void>): Promise<void> {
  renameSync(worktreesRoot, `${worktreesRoot}-away`);
  try {
    await meanwhile();
  } finally {
    renameSync(`${worktreesRoot}-away`, worktreesRoot);
  }
}

beforeEach(() => {
  db = openDatabase(':memory:');
  projects = new ProjectRepository(db);
  state = new WorktreeGcStateRepository(db);
  projects.insert({ id: PROJECT_ID, name: 'Fleet', docsFolderPath: null, createdAt: 'now' });
  worktreesRoot = realpathSync(tempDirs.make('of-gc-root-'));
  const remote = realpathSync(tempDirs.make('of-gc-remote-'));
  git(remote, 'init', '--bare', '-b', 'main');
  repoPath = realpathSync(makeRepo());
  git(repoPath, 'remote', 'add', 'origin', remote);
  git(repoPath, 'push', '-u', 'origin', 'main');
  gh = createFakeGh({ stdout: '[]' });
  afterRemovalChecks = () => {};
  service = buildService();
});
afterEach(() => tempDirs.removeAll());

describe('the worktree records while a folder is missing', () => {
  it('keeps the decision, reason and pull request state through a report pass made while the worktrees root is away', async () => {
    const worktree = await aWorktree('feat-merged');
    ghListsMergedPullRequestOf(worktree);
    await service.runAllProjects();
    const judgementBefore = await judgementOf(worktree.path);
    expect(judgementBefore).toEqual({ decision: 'removable', reason: 'merged', prState: 'MERGED' });

    await whileTheWorktreesRootIsAway(() => service.runAllProjects());

    expect(await judgementOf(worktree.path)).toEqual(judgementBefore);
  });

  it('keeps the record, in report mode, of a worktree git removed outside OpenFleet', async () => {
    const worktree = await aWorktree('feat-merged');
    ghListsMergedPullRequestOf(worktree);
    await service.runAllProjects();
    git(repoPath, 'worktree', 'remove', worktree.path);

    await service.runAllProjects();

    expect(state.get(worktree.path)).toMatchObject({ decision: 'removable', reason: 'merged' });
  });

  it('keeps the record of a partly removed worktree once the worktrees root is recreated empty', async () => {
    const env = { OPENFLEET_HOME: tempDirs.make('of-gc-home-') };
    worktreesRoot = realpathSync(loadConfig(env).worktreesRoot);
    service = buildService();
    const worktree = await aPartlyRemovedWorktree();
    expect(registeredWorktreePaths()).not.toContain(worktree.path);
    expect(state.get(worktree.path)).toMatchObject({ decision: 'to_triage', reason: 'removal_refused' });

    renameSync(worktreesRoot, `${worktreesRoot}-away`);
    loadConfig(env);
    await service.runAllProjects();

    expect(state.get(worktree.path)).toMatchObject({ decision: 'to_triage', reason: 'removal_refused' });
  });

  it('leaves git its registration when the worktrees root goes away just before the removal', async () => {
    const worktree = await aWorktree('feat-merged');
    ghListsMergedPullRequestOf(worktree);
    turnAutoRemovalOn();
    let isRootAway = false;
    afterRemovalChecks = () => {
      renameSync(worktreesRoot, `${worktreesRoot}-away`);
      isRootAway = true;
    };

    try {
      await service.runAllProjects();
    } finally {
      if (isRootAway) renameSync(`${worktreesRoot}-away`, worktreesRoot);
    }

    expect(isRootAway).toBe(true);
    expect.soft(registeredWorktreePaths()).toContain(worktree.path);
    expect.soft(state.get(worktree.path)).toBeDefined();
  });
});
