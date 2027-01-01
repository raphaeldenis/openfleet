import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { openDatabase } from '../db/database.js';
import { createFakeGh, listedPullRequest, type FakeGh } from '../github/fakeGh.testkit.js';
import { createGhRepositoryPullRequestsPort } from '../github/ghPullRequestPort.js';
import { pathWithFailingCommand, pathWithFailingListing } from '../git/failingListingGit.testkit.js';
import { makeRepo } from '../git/testRepo.js';
import { recentLogLines } from '../logger.js';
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
let beforeRemoval: (worktreePath: string) => void;
let service: WorktreeGcService;
let worktrees: WorktreeService;
let gitEnv: NodeJS.ProcessEnv;
let now: string;
let announced: unknown[];
let dailyLines: string[];

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, env: childEnvironmentForGit(process.env), encoding: 'utf8' });

const buildService = (): WorktreeGcService => {
  worktrees = new WorktreeService({
    projects, worktreesRoot, gcState: state, env: gitEnv,
    sessions: { list: () => [{ id: 'main-session', projectId: PROJECT_ID, directory: repoPath, state: 'closed' }] as never, directoryRealpathOf: () => undefined },
  });
  return new WorktreeGcService({
    projects, worktrees, state, worktreesRoot, env: gitEnv, clock: () => now,
    announce: (summary) => announced.push(summary),
    announceDaily: (line) => { dailyLines.push(line); return true; },
    gh: createGhRepositoryPullRequestsPort({ ghExecutable: gh.executable }),
    githubRepositoryOf: async () => GITHUB_REPOSITORY,
    processCwds: async () => [],
    daily: new WorktreeGcDailyRepository(db),
    afterRemovalChecks: (worktreePath) => afterRemovalChecks(worktreePath),
    beforeRemoval: (worktreePath) => beforeRemoval(worktreePath),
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
  beforeRemoval = () => {};
  gitEnv = { ...process.env };
  now = '2026-12-08T10:00:00.000Z';
  announced = [];
  dailyLines = [];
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

  it('removes and records nothing in a removing pass over worktrees never judged, while the worktrees root is away', async () => {
    const worktree = await aWorktree('feat-merged');
    ghListsMergedPullRequestOf(worktree);
    turnAutoRemovalOn();

    await whileTheWorktreesRootIsAway(() => service.runAllProjects());

    expect(registeredWorktreePaths()).toContain(worktree.path);
    expect(existsSync(join(worktree.path, 'feat-merged.txt'))).toBe(true);
    expect(state.listOfRepository(repoPath)).toEqual([]);
  });

  it('advises removing nothing when the folder goes away just before a removal', async () => {
    const worktree = await aWorktree('feat-merged');
    const folderAway = `${worktree.path}-away`;

    const removal = worktrees.removeFromRepository(repoPath, worktree.path, { afterChecks: () => renameSync(worktree.path, folderAway) });

    await expect(removal).rejects.toMatchObject({
      code: 'constraint_violation',
      message: 'the worktree folder is not there now: nothing was removed.',
      options: { hint: 'Do not remove or prune anything: check that the worktrees folder is mounted and readable.', detail: { reason: 'missing' } },
    });
  });
});

/** A judged worktree that a human then removes with git, next to another one that keeps the root non-empty. */
async function aWorktreeRemovedOutsideOpenFleet(): Promise<LinkedWorktree> {
  const worktree = await aWorktree('feat-merged');
  await aWorktree('feat-other');
  ghListsMergedPullRequestOf(worktree);
  await service.runAllProjects();
  git(repoPath, 'worktree', 'remove', worktree.path);
  return worktree;
}

describe('the record of a worktree removed outside OpenFleet, while the worktrees root holds something', () => {
  it('is kept by a report pass', async () => {
    const worktree = await aWorktreeRemovedOutsideOpenFleet();

    await service.runAllProjects();

    expect(state.get(worktree.path)).toBeDefined();
  });

  it('is erased by a removing pass, once git answers its list without it', async () => {
    const worktree = await aWorktreeRemovedOutsideOpenFleet();
    turnAutoRemovalOn();

    await service.runAllProjects();

    expect(state.get(worktree.path)).toBeUndefined();
  });

  it('is kept by a removing pass when git fails to list the repository', async () => {
    const worktree = await aWorktreeRemovedOutsideOpenFleet();
    turnAutoRemovalOn();
    gitEnv.PATH = pathWithFailingListing({ binDirectory: tempDirs.make('of-gc-failing-listing-'), repoPath, answeredListings: 0, inheritedPath: gitEnv.PATH });

    await expect(service.passOfRepository({ projectId: PROJECT_ID, repoPath })).rejects.toThrow();

    expect(state.get(worktree.path)).toBeDefined();
  });

  it('is kept by a removing pass when the repository folder is not there', async () => {
    const worktree = await aWorktreeRemovedOutsideOpenFleet();
    turnAutoRemovalOn();
    renameSync(repoPath, `${repoPath}-away`);

    await service.passOfRepository({ projectId: PROJECT_ID, repoPath });

    expect(state.get(worktree.path)).toBeDefined();
  });
});

describe('the limits of what an empty or repopulated worktrees root tells', () => {
  /** L1: the folder of a partly removed worktree is on a root that is away, while a new root holds another worktree. */
  it('does not list a record kept for a folder on a root recreated and repopulated, and lists it again with the folder', async () => {
    const worktree = await aPartlyRemovedWorktree();
    renameSync(worktreesRoot, `${worktreesRoot}-away`);
    mkdirSync(worktreesRoot);
    await aWorktree('feat-other');

    await service.runAllProjects();

    expect(await inventoryOf(worktree.path)).toBeUndefined();
    expect(state.get(worktree.path)).toMatchObject({ reason: 'removal_refused' });
    renameSync(worktreesRoot, `${worktreesRoot}-new`);
    renameSync(`${worktreesRoot}-away`, worktreesRoot);
    expect(await inventoryOf(worktree.path)).toMatchObject({ reason: 'removal_refused' });
  });

  /** L2 */
  it('keeps, neither lists nor counts, and announces no change for the record of a leftover folder deleted by hand', async () => {
    const worktree = await aPartlyRemovedWorktree();
    await aWorktree('feat-other');
    chmodSync(join(worktree.path, 'cache'), 0o755);
    rmSync(worktree.path, { recursive: true });
    await service.runAllProjects();
    announced = [];
    dailyLines = [];
    now = '2026-12-09T10:00:00.000Z';

    await service.runAllProjects();

    expect(state.get(worktree.path)).toMatchObject({ reason: 'removal_refused' });
    expect(await inventoryOf(worktree.path)).toBeUndefined();
    expect(dailyLines).toEqual(['worktree-gc daily seen=1 removable=0 to_triage=1 kept=0 removed=0']);
    expect(announced).toEqual([]);
  });

  it('shows as unreachable a leftover folder deleted by hand that was all the root held', async () => {
    const worktree = await aPartlyRemovedWorktree();
    chmodSync(join(worktree.path, 'cache'), 0o755);
    rmSync(worktree.path, { recursive: true });

    await service.runAllProjects();

    expect(await inventoryOf(worktree.path)).toMatchObject({ isUnreachable: true, reason: 'removal_refused' });
  });

  /** L3: with the last worktree gone, an empty root cannot be told from a recreated one. */
  it('keeps the record of the last worktree removed outside OpenFleet, even on a removing pass', async () => {
    const worktree = await aWorktree('feat-merged');
    ghListsMergedPullRequestOf(worktree);
    await service.runAllProjects();
    git(repoPath, 'worktree', 'remove', worktree.path);
    turnAutoRemovalOn();

    await service.runAllProjects();

    expect(state.get(worktree.path)).toBeDefined();
  });

  it('says the state is unknown, and says it once, while the root is away', async () => {
    const worktree = await aWorktree('feat-merged');
    await service.runAllProjects();
    const startedAt = new Date().toISOString();

    await whileTheWorktreesRootIsAway(async () => {
      await service.runAllProjects();
      await service.runAllProjects();
    });

    const unknownStateLines = recentLogLines().filter((line) => line.includes(`worktree-gc repo=${basename(repoPath)} state=unknown`) && (JSON.parse(line) as { ts: string }).ts >= startedAt);
    expect(unknownStateLines).toHaveLength(1);
    expect(state.get(worktree.path)).toBeDefined();
  });

  it('keeps a recorded refused removal while git lists the worktree and its folder is gone', async () => {
    const worktree = await aWorktree('feat-merged');
    await aWorktree('feat-other');
    state.save({ worktreePath: worktree.path, repoPath, branch: worktree.branch, githubRepository: GITHUB_REPOSITORY, decision: 'to_triage', reason: 'removal_refused', decidedAt: 'now' });
    rmSync(worktree.path, { recursive: true });

    await service.runAllProjects();

    expect(state.get(worktree.path)).toMatchObject({ decision: 'to_triage', reason: 'removal_refused' });
  });
});

const recordRefusedRemovalOf = ({ path, branch }: LinkedWorktree): void =>
  state.save({ worktreePath: path, repoPath, branch, githubRepository: GITHUB_REPOSITORY, decision: 'to_triage', reason: 'removal_refused', decidedAt: 'now' });

/** The folder of git's own files about a linked worktree. */
const gitAdminDirectoryOf = (worktreePath: string): string => git(worktreePath, 'rev-parse', '--absolute-git-dir').trim();

/** A merged worktree next to another one, which keeps the root non-empty. */
async function aMergedWorktreeAndAnother(): Promise<LinkedWorktree> {
  const worktree = await aWorktree('feat-merged');
  await aWorktree('feat-other');
  ghListsMergedPullRequestOf(worktree);
  return worktree;
}

/** A PATH whose `git worktree remove` fails and leaves no folder at the path, running the inherited git for the other calls. */
function pathWithRemovalLosingTheFolder(inheritedPath = process.env.PATH): string {
  const inheritedGit = execFileSync('which', ['git'], { encoding: 'utf8', env: { ...process.env, PATH: inheritedPath } }).trim();
  const binDirectory = tempDirs.make('of-gc-losing-git-');
  const wrapper = join(binDirectory, 'git');
  writeFileSync(wrapper, `#!/bin/sh\nif [ "$1 $2" = "worktree remove" ]; then mv "$4" "$4-away"; exit 128; fi\nexec '${inheritedGit}' "$@"\n`);
  chmodSync(wrapper, 0o755);
  return `${binDirectory}:${inheritedPath}`;
}

const theNextDay = (): void => {
  now = '2026-12-09T10:00:00.000Z';
  announced = [];
  dailyLines = [];
};

describe('the record of a refused removal, while git lists the worktree', () => {
  it('stays when the worktree has lost its .git file, through a prune and a removing pass', async () => {
    const worktree = await aMergedWorktreeAndAnother();
    recordRefusedRemovalOf(worktree);
    rmSync(join(worktree.path, '.git'));

    await service.runAllProjects();

    expect.soft(state.get(worktree.path)).toMatchObject({ reason: 'removal_refused' });
    git(repoPath, 'worktree', 'prune');
    turnAutoRemovalOn();
    await service.runAllProjects();
    expect(state.get(worktree.path)).toMatchObject({ reason: 'removal_refused' });
  });

  it('stays while the state of the worktree cannot be read', async () => {
    const worktree = await aMergedWorktreeAndAnother();
    recordRefusedRemovalOf(worktree);
    writeFileSync(join(gitAdminDirectoryOf(worktree.path), 'index'), 'not an index');

    await service.runAllProjects();

    expect(state.get(worktree.path)).toMatchObject({ reason: 'removal_refused' });
  });

  it('stays while a locked worktree has a state that cannot be read', async () => {
    const worktree = await aMergedWorktreeAndAnother();
    recordRefusedRemovalOf(worktree);
    git(repoPath, 'worktree', 'lock', worktree.path);
    writeFileSync(join(gitAdminDirectoryOf(worktree.path), 'index'), 'not an index');

    await service.runAllProjects();

    expect(state.get(worktree.path)).toMatchObject({ reason: 'removal_refused' });
  });

  it('stays while the push state of a merged worktree cannot be read, its git status answering', async () => {
    const worktree = await aMergedWorktreeAndAnother();
    recordRefusedRemovalOf(worktree);
    gitEnv.PATH = pathWithFailingCommand({ binDirectory: tempDirs.make('of-gc-failing-ref-'), argumentsPattern: '"for-each-ref "*"refs/heads/feat-merged"', inheritedPath: gitEnv.PATH });

    await service.runAllProjects();

    expect(state.get(worktree.path)).toMatchObject({ reason: 'removal_refused' });
  });

  it('is replaced by the decision of the worktree once it is read normally, as one recreated by hand is', async () => {
    const worktree = await aMergedWorktreeAndAnother();
    recordRefusedRemovalOf(worktree);

    await service.runAllProjects();

    expect(state.get(worktree.path)).toMatchObject({ decision: 'removable', reason: 'merged' });
  });
});

describe('a listed worktree whose folder goes away', () => {
  it('keeps its record when the folder goes away before the removal judges it again', async () => {
    const worktree = await aMergedWorktreeAndAnother();
    turnAutoRemovalOn();
    beforeRemoval = (path) => renameSync(path, `${path}-away`);

    await service.runAllProjects();

    expect(state.get(worktree.path)).toMatchObject({ decision: 'removable', reason: 'merged' });
    expect(announced).toEqual([{ repoName: basename(repoPath), mode: 'remove', removable: 1, kept: 0, toTriage: 1, removed: 0 }]);
  });

  it('records the refusal of git, in the announcement too, when the folder is gone once git has answered', async () => {
    const worktree = await aMergedWorktreeAndAnother();
    turnAutoRemovalOn();
    gitEnv.PATH = pathWithRemovalLosingTheFolder(gitEnv.PATH);

    await service.runAllProjects();

    expect(state.get(worktree.path)).toMatchObject({ decision: 'to_triage', reason: 'removal_refused' });
    expect(announced).toEqual([{ repoName: basename(repoPath), mode: 'remove', removable: 0, kept: 0, toTriage: 2, removed: 0 }]);
  });

  it('is announced as still removable when its folder goes away just before git is asked', async () => {
    const worktree = await aMergedWorktreeAndAnother();
    turnAutoRemovalOn();
    afterRemovalChecks = (path) => renameSync(path, `${path}-away`);

    await service.runAllProjects();

    expect(announced).toEqual([{ repoName: basename(repoPath), mode: 'remove', removable: 1, kept: 0, toTriage: 1, removed: 0 }]);
    expect(state.get(worktree.path)).toMatchObject({ decision: 'removable', reason: 'merged' });
  });

  it('stays counted as it was recorded, with no change announced', async () => {
    const worktree = await aMergedWorktreeAndAnother();
    await service.runAllProjects();
    rmSync(worktree.path, { recursive: true });
    theNextDay();

    await service.runAllProjects();

    expect(announced).toEqual([]);
    expect(dailyLines).toEqual(['worktree-gc daily seen=2 removable=1 to_triage=1 kept=0 removed=0']);
  });
});

describe('the daily line and the announcements, once a record no longer counts', () => {
  it('takes an erased record off the daily line once', async () => {
    await aWorktreeRemovedOutsideOpenFleet();
    turnAutoRemovalOn();
    theNextDay();

    await service.runAllProjects();

    expect(dailyLines).toEqual(['worktree-gc daily seen=1 removable=0 to_triage=1 kept=0 removed=0']);
  });

  it('does not announce the drop of a count in report mode, which the next daily line shows and the list no longer does', async () => {
    const worktree = await aWorktreeRemovedOutsideOpenFleet();
    theNextDay();

    await service.runAllProjects();

    expect(announced).toEqual([]);
    expect(dailyLines).toEqual(['worktree-gc daily seen=1 removable=0 to_triage=1 kept=0 removed=0']);
    expect(await inventoryOf(worktree.path)).toBeUndefined();
  });

  it('counts every recorded decision while the state is unknown, as a restarted daemon does', async () => {
    const worktree = await aPartlyRemovedWorktree();
    await aWorktree('feat-other');
    chmodSync(join(worktree.path, 'cache'), 0o755);
    rmSync(worktree.path, { recursive: true });
    await service.runAllProjects();
    theNextDay();

    await whileTheWorktreesRootIsAway(() => service.runAllProjects());

    expect(dailyLines).toEqual(['worktree-gc daily seen=2 removable=0 to_triage=2 kept=0 removed=0']);
  });
});

describe('the limits of what git and the worktrees root prove', () => {
  it('erases, on a removing pass, the record of a worktree whose git administration folder cannot be read', async () => {
    const worktree = await aMergedWorktreeAndAnother();
    await service.runAllProjects();
    const adminDirectory = gitAdminDirectoryOf(worktree.path);
    turnAutoRemovalOn();
    chmodSync(adminDirectory, 0o000);

    try {
      await service.runAllProjects();
    } finally {
      chmodSync(adminDirectory, 0o755);
    }

    expect(state.get(worktree.path)).toBeUndefined();
  });

  it('counts any entry under the root, a .DS_Store file included, as a root that holds something', async () => {
    const worktree = await aWorktree('feat-merged');
    ghListsMergedPullRequestOf(worktree);
    await service.runAllProjects();
    git(repoPath, 'worktree', 'remove', worktree.path);
    writeFileSync(join(worktreesRoot, '.DS_Store'), '');
    turnAutoRemovalOn();

    await service.runAllProjects();

    expect(state.get(worktree.path)).toBeUndefined();
  });
});
