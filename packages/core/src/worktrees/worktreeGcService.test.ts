import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFailed, vi } from 'vitest';
import { recentLogLines } from '../logger.js';
import { openDatabase } from '../db/database.js';
import { createFakeGh, listedPullRequest, type FakeGh } from '../github/fakeGh.testkit.js';
import { createGhRepositoryPullRequestsPort } from '../github/ghPullRequestPort.js';
import { pathWithFailingCommand, pathWithFailingListing } from '../git/failingListingGit.testkit.js';
import { makeRepo } from '../git/testRepo.js';
import { writeProjectMarker } from '../git/worktreeProjectMarker.js';
import { createWorktree } from '../git/worktrees.js';
import { childEnvironmentForGit } from '../process/childEnvironment.js';
import { ProjectRepository } from '../projects/projectRepository.js';
import { createTempDirTracker } from '../tempDirTracker.js';
import { WorktreeGcDailyRepository } from './worktreeGcDailyRepository.js';
import { ActivityRecorder } from '../activity/activityRecorder.js';
import { ActivityRepository } from '../activity/activityRepository.js';
import { SystemActivity } from '../activity/systemActivity.js';
import { WorktreeGcService, worktreeGcLineOf, type WorktreeGcDeps, type WorktreeGcPassSummary } from './worktreeGcService.js';
import { WorktreeGcStateRepository } from './worktreeGcStateRepository.js';
import { WorktreeService } from './worktreeService.js';

const tempDirs = createTempDirTracker();
const PROJECT_ID = 'project-1';
const GITHUB_REPOSITORY = 'acme/widgets';

interface FakeSession { id: string; projectId: string; directory: string; state: string }

let db: ReturnType<typeof openDatabase>;
let projects: ProjectRepository;
let state: WorktreeGcStateRepository;
let gh: FakeGh;
let worktreesRoot: string;
let repoPath: string;
let gitCallLog: string;
let sessionList: FakeSession[];
let processCwds: string[];
let announced: WorktreeGcPassSummary[];
let dailyLines: string[];
let now: string;
let gitEnv: NodeJS.ProcessEnv;
let beforeRemoval: (worktreePath: string) => void;
let afterRemovalChecks: (worktreePath: string) => void;
let githubRepositoryOf: (repoPath: string) => Promise<string | undefined>;
let service: WorktreeGcService;
let worktrees: WorktreeService;

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, env: childEnvironmentForGit(process.env), encoding: 'utf8' });

/** A git wrapper on the PATH that records every argument it receives, one per line, then runs the real git. */
function installRecordingGit(): NodeJS.ProcessEnv {
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const binDirectory = tempDirs.make('of-gc-recording-git-');
  const wrapper = join(binDirectory, 'git');
  writeFileSync(wrapper, `#!/bin/sh\nfor argument in "$@"; do printf '%s\\n' "$argument"; done >> '${gitCallLog}'\nexec '${realGit}' "$@"\n`);
  chmodSync(wrapper, 0o755);
  return { ...process.env, PATH: `${binDirectory}:${process.env.PATH}` };
}

/** A git on the PATH that holds `git worktree remove` back until it is released, and runs the inherited one. */
function stallingWorktreeRemoval(inheritedPath: string): { path: string; untilGitIsAsked: () => Promise<void>; release: () => void } {
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8', env: { ...process.env, PATH: inheritedPath } }).trim();
  const binDirectory = tempDirs.make('of-gc-stalling-git-');
  const asked = join(binDirectory, 'asked');
  const gate = join(binDirectory, 'gate');
  execFileSync('mkfifo', [gate]);
  const wrapper = join(binDirectory, 'git');
  writeFileSync(wrapper, `#!/bin/sh\ncase "$*" in\n  "worktree remove "*) : > '${asked}'; cat '${gate}' > /dev/null ;;\nesac\nexec '${realGit}' "$@"\n`);
  chmodSync(wrapper, 0o755);
  return {
    path: `${binDirectory}:${inheritedPath}`,
    untilGitIsAsked: () => vi.waitFor(() => expect(existsSync(asked)).toBe(true), { timeout: 30_000 }),
    release: () => writeFileSync(gate, 'go'),
  };
}

/** A PATH holding one git only, which is gone once it has run the given command: the next call finds no git. */
function pathWithGitGoneAfter(command: string, inheritedPath: string): string {
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8', env: { ...process.env, PATH: inheritedPath } }).trim();
  const binDirectory = tempDirs.make('of-gc-vanishing-git-');
  const wrapper = join(binDirectory, 'git');
  writeFileSync(wrapper, `#!/bin/sh\ncase "$1" in\n  ${command}) /bin/rm "$0" ;;\nesac\nexec '${realGit}' "$@"\n`);
  chmodSync(wrapper, 0o755);
  return binDirectory;
}

const buildService = (overrides: Partial<WorktreeGcDeps> = {}): WorktreeGcService => {
  worktrees = new WorktreeService({
    projects, worktreesRoot, env: gitEnv, gcState: state,
    sessions: { list: () => sessionList as never, directoryRealpathOf: () => undefined },
  });
  return new WorktreeGcService({
    projects, worktrees, state, worktreesRoot, env: gitEnv, clock: () => now,
    gh: createGhRepositoryPullRequestsPort({ ghExecutable: gh.executable }),
    githubRepositoryOf: (path) => githubRepositoryOf(path),
    processCwds: async () => processCwds,
    announce: (summary) => announced.push(summary),
    daily: new WorktreeGcDailyRepository(db), announceDaily: (line) => { dailyLines.push(line); return true; },
    beforeRemoval: (worktreePath) => beforeRemoval(worktreePath), afterRemovalChecks: (worktreePath) => afterRemovalChecks(worktreePath),
    ...overrides,
  });
};

interface LinkedWorktree { path: string; branch: string; head: string }

/** A linked worktree with one commit of its own, pushed to the remote unless told otherwise. */
async function aWorktree(branch: string, { push = true, projectId = PROJECT_ID }: { push?: boolean; projectId?: string } = {}): Promise<LinkedWorktree> {
  const path = realpathSync((await createWorktree({ repoPath, branchName: branch, worktreesRoot })).path);
  await writeProjectMarker({ projectId, worktreePath: path });
  writeFileSync(join(path, `${branch}.txt`), branch);
  git(path, 'add', '.');
  git(path, 'commit', '-m', `work on ${branch}`);
  if (push) git(path, 'push', '-u', 'origin', branch);
  return { path, branch, head: git(path, 'rev-parse', 'HEAD').trim() };
}

const ghListsPullRequests = (...pullRequests: ReturnType<typeof listedPullRequest>[]): void => gh.setBehaviour({ stdout: JSON.stringify(pullRequests) });
const mergedFor = ({ branch, head }: LinkedWorktree, number = 7) => listedPullRequest({ number, headRefName: branch, headRefOid: head, state: 'MERGED' });
const turnAutoRemovalOn = (): void => projects.update(PROJECT_ID, { worktreeAutoRemoval: true });
const inventoryOf = async (path: string) => (await worktrees.listForRepository(repoPath)).items.find((entry) => entry.path === path);
const decisionOf = async (worktree: LinkedWorktree) => {
  const entry = await inventoryOf(worktree.path);
  return { decision: entry?.decision, reason: entry?.reason };
};
const gitLines = (): string[] => (existsSync(gitCallLog) ? readFileSync(gitCallLog, 'utf8').split('\n') : []);
const passFailureLinesSince = (startedAt: string): string[] =>
  recentLogLines().filter((line) => line.includes('worktree-gc: a pass failed') && (JSON.parse(line) as { ts: string }).ts >= startedAt);

/** On failure or timeout, prints the "a pass failed" log lines emitted since this call, so a red run says whether the pass was slow or threw. */
const reportPassFailuresIfTestFails = (): void => {
  const startedAt = new Date().toISOString();
  onTestFailed(() => console.error(['worktree-gc pass failures of this test:', ...passFailureLinesSince(startedAt)].join('\n')));
};
const registeredWorktreePaths = (): string => git(repoPath, 'worktree', 'list', '--porcelain');
const registeredBranches = (): string[] => git(repoPath, 'branch', '--list', '--format=%(refname:short)').split('\n').filter((branch) => branch !== '');

beforeEach(() => {
  db = openDatabase(':memory:');
  projects = new ProjectRepository(db);
  state = new WorktreeGcStateRepository(db);
  projects.insert({ id: PROJECT_ID, name: 'Fleet', docsFolderPath: null, createdAt: 'now' });
  worktreesRoot = realpathSync(tempDirs.make('of-gc-root-'));
  gitCallLog = join(tempDirs.make('of-gc-git-log-'), 'calls.log');
  const remote = realpathSync(tempDirs.make('of-gc-remote-'));
  git(remote, 'init', '--bare', '-b', 'main');
  repoPath = realpathSync(makeRepo());
  git(repoPath, 'remote', 'add', 'origin', remote);
  git(repoPath, 'push', '-u', 'origin', 'main');
  gh = createFakeGh({ stdout: '[]' });
  sessionList = [{ id: 'main-session', projectId: PROJECT_ID, directory: repoPath, state: 'closed' }];
  processCwds = [];
  announced = [];
  dailyLines = [];
  now = '2026-12-08T10:00:00.000Z';
  beforeRemoval = () => {};
  afterRemovalChecks = () => {};
  githubRepositoryOf = async () => GITHUB_REPOSITORY;
  gitEnv = installRecordingGit();
  service = buildService();
});
afterEach(() => tempDirs.removeAll());

describe('the worktree pass, report only by default', () => {
  it('decides removable, journals it once, and removes nothing', async () => {
    const worktree = await aWorktree('feat-merged');
    ghListsPullRequests(mergedFor(worktree));

    await service.runPassForProject(PROJECT_ID);

    expect(await decisionOf(worktree)).toEqual({ decision: 'removable', reason: 'merged' });
    expect((await inventoryOf(worktree.path))?.prState).toBe('MERGED');
    expect(existsSync(worktree.path)).toBe(true);
    expect(announced).toEqual([{ repoName: expect.any(String), mode: 'report', removable: 1, kept: 0, toTriage: 0, removed: 0 }]);
  });

  it('writes the journal line in the documented shape', () => {
    expect(worktreeGcLineOf({ repoName: 'openfleet', mode: 'report', removable: 3, kept: 1, toTriage: 2, removed: 0 })).toBe('worktree-gc repo=openfleet mode=report removable=3 kept=1 to_triage=2 removed=0');
  });

  it('writes no line again while a pass changes no count and removes nothing', async () => {
    const worktree = await aWorktree('feat-merged');
    ghListsPullRequests(mergedFor(worktree));

    await service.runPassForProject(PROJECT_ID);
    await service.runPassForProject(PROJECT_ID);
    await service.runPassForProject(PROJECT_ID);

    expect(announced).toHaveLength(1);
  });

  it('writes a new line when a count changes', async () => {
    const first = await aWorktree('feat-first');
    ghListsPullRequests(mergedFor(first));
    await service.runPassForProject(PROJECT_ID);
    const second = await aWorktree('feat-second');
    ghListsPullRequests(mergedFor(first), mergedFor(second, 8));

    await service.runPassForProject(PROJECT_ID);

    expect(announced.map(({ removable }) => removable)).toEqual([1, 2]);
  });

  it('survives a restart: the decision stays in the inventory', async () => {
    const worktree = await aWorktree('feat-merged');
    ghListsPullRequests(mergedFor(worktree));
    await service.runPassForProject(PROJECT_ID);

    service = buildService();
    await service.runPassForProject(PROJECT_ID);

    expect(await decisionOf(worktree)).toEqual({ decision: 'removable', reason: 'merged' });
  });

  it('shows no decision before the first pass', async () => {
    const worktree = await aWorktree('feat-merged');

    const entry = await inventoryOf(worktree.path);

    expect(entry).toMatchObject({ prState: null, decision: null, reason: null });
  });
});

describe('the worktree pass with the project setting on', () => {
  beforeEach(() => turnAutoRemovalOn());

  it('removes the merged, clean, pushed worktree through git, keeps its branch, and journals the removal', async () => {
    const worktree = await aWorktree('feat-merged');
    ghListsPullRequests(mergedFor(worktree));

    await service.runPassForProject(PROJECT_ID);

    expect(existsSync(worktree.path)).toBe(false);
    expect(git(repoPath, 'worktree', 'list', '--porcelain')).not.toContain(worktree.path);
    expect(registeredBranches()).toContain('feat-merged');
    expect(announced).toEqual([{ repoName: expect.any(String), mode: 'remove', removable: 1, kept: 0, toTriage: 0, removed: 1 }]);
  });

  it.each([
    ['holds no sha', 'not a sha\n'],
    ['is empty', ''],
    ['names an object the repository lacks', `${'1'.repeat(40)}\n`],
    ['points at a ref that does not exist', 'ref: refs/remotes/origin/nowhere\n'],
  ])('keeps the merged worktree and its ignored files when the remote-tracking ref %s', async (_case, content) => {
    const worktree = await aWorktree('feat-merged');
    writeFileSync(join(repoPath, '.git', 'info', 'exclude'), 'local-data/\n');
    const localData = join(worktree.path, 'local-data', 'notes.txt');
    mkdirSync(join(worktree.path, 'local-data'));
    writeFileSync(localData, 'only here');
    writeFileSync(join(repoPath, '.git', 'refs', 'remotes', 'origin', worktree.branch), content);
    ghListsPullRequests(mergedFor(worktree));

    await service.runPassForProject(PROJECT_ID);

    expect(existsSync(localData)).toBe(true);
    expect(await decisionOf(worktree)).toEqual({ decision: 'to_triage', reason: 'status_failed' });
  });

  it('removes the merged worktree whose remote-tracking ref was deleted', async () => {
    const worktree = await aWorktree('feat-merged');
    git(repoPath, 'update-ref', '-d', `refs/remotes/origin/${worktree.branch}`);
    ghListsPullRequests(mergedFor(worktree));

    await service.runPassForProject(PROJECT_ID);

    expect(existsSync(worktree.path)).toBe(false);
  });

  it('never asks git to force, never deletes a branch and never runs rm', async () => {
    const worktree = await aWorktree('feat-merged');
    ghListsPullRequests(mergedFor(worktree));

    await service.runPassForProject(PROJECT_ID);

    const lines = gitLines();
    expect(lines).toContain('remove');
    expect(lines.filter((line) => ['--force', '-f', '-ff', '-D', '--delete', 'rm'].includes(line))).toEqual([]);
  });

  it('removes only the merged, clean, pushed, unlocked ones', async () => {
    const merged = await aWorktree('feat-merged');
    const dirty = await aWorktree('feat-dirty');
    writeFileSync(join(dirty.path, 'wip.txt'), 'wip');
    const unpushed = await aWorktree('feat-unpushed', { push: false });
    const locked = await aWorktree('feat-locked');
    git(repoPath, 'worktree', 'lock', locked.path);
    const open = await aWorktree('feat-open');
    ghListsPullRequests(mergedFor(merged), mergedFor(dirty, 8), mergedFor(unpushed, 9), mergedFor(locked, 10), { ...mergedFor(open, 11), state: 'OPEN' });

    await service.runPassForProject(PROJECT_ID);

    expect([merged, dirty, unpushed, locked, open].map(({ path }) => existsSync(path))).toEqual([false, true, true, true, true]);
    expect(await decisionOf(dirty)).toEqual({ decision: 'to_triage', reason: 'dirty' });
    expect(await decisionOf(unpushed)).toEqual({ decision: 'to_triage', reason: 'no_upstream' });
    expect(await decisionOf(locked)).toEqual({ decision: 'kept', reason: 'locked' });
    expect(await decisionOf(open)).toEqual({ decision: 'kept', reason: 'pr-open' });
  });

  it('never touches the main checkout', async () => {
    const worktree = await aWorktree('feat-merged');
    ghListsPullRequests(mergedFor(worktree), listedPullRequest({ number: 1, headRefName: 'main', headRefOid: git(repoPath, 'rev-parse', 'HEAD').trim() }));

    await service.runPassForProject(PROJECT_ID);

    expect(existsSync(join(repoPath, '.git'))).toBe(true);
    const mainEntry = await inventoryOf(repoPath);
    expect(mainEntry).toMatchObject({ isMain: true, decision: null });
  });

  it('refuses to remove a worktree that became dirty after the decision', async () => {
    const worktree = await aWorktree('feat-merged');
    ghListsPullRequests(mergedFor(worktree));
    beforeRemoval = (path) => writeFileSync(join(path, 'late.txt'), 'late');

    await service.runPassForProject(PROJECT_ID);

    expect(existsSync(worktree.path)).toBe(true);
    expect(announced.at(-1)).toMatchObject({ removed: 0 });
  });

  it('refuses to remove when the setting was turned off after the decision', async () => {
    const worktree = await aWorktree('feat-merged');
    ghListsPullRequests(mergedFor(worktree));
    beforeRemoval = () => projects.update(PROJECT_ID, { worktreeAutoRemoval: false });

    await service.runPassForProject(PROJECT_ID);

    expect(existsSync(worktree.path)).toBe(true);
  });

  it('refuses to remove a worktree locked after the decision', async () => {
    const worktree = await aWorktree('feat-merged');
    ghListsPullRequests(mergedFor(worktree));
    beforeRemoval = (path) => git(repoPath, 'worktree', 'lock', path);

    await service.runPassForProject(PROJECT_ID);

    expect(existsSync(worktree.path)).toBe(true);
  });

  describe('once the daemon shutdown has stopped the service', () => {
    it('removes nothing when the stop arrives after the decision, before the removal', async () => {
      turnAutoRemovalOn();
      const worktree = await aWorktree('feat-merged');
      ghListsPullRequests(mergedFor(worktree));
      beforeRemoval = () => { void service.stop(); };

      await service.runPassForProject(PROJECT_ID);

      expect(existsSync(worktree.path)).toBe(true);
    });

    it('removes nothing when the stop arrives after the last checks, at the last moment before git is asked', async () => {
      turnAutoRemovalOn();
      const worktree = await aWorktree('feat-merged');
      ghListsPullRequests(mergedFor(worktree));
      afterRemovalChecks = () => { void service.stop(); };

      await service.runPassForProject(PROJECT_ID);

      expect(existsSync(worktree.path)).toBe(true);
    });

    it('does not record a stopped removal as a triage decision', async () => {
      turnAutoRemovalOn();
      const worktree = await aWorktree('feat-merged');
      ghListsPullRequests(mergedFor(worktree));
      afterRemovalChecks = () => { void service.stop(); };

      await service.runPassForProject(PROJECT_ID);

      expect(state.get(worktree.path)).toMatchObject({ decision: 'removable' });
    });
  });
});

describe('a removal that leaves files behind, once git no longer lists the worktree', () => {
  /** An ignored folder git cannot empty: the removal drops the registration and leaves the files. */
  async function aWorktreeGitCannotEmpty(): Promise<LinkedWorktree> {
    writeFileSync(join(repoPath, '.git', 'info', 'exclude'), 'cache/\n');
    const worktree = await aWorktree('feat-a');
    mkdirSync(join(worktree.path, 'cache'));
    writeFileSync(join(worktree.path, 'cache', 'entry.bin'), 'x');
    chmodSync(join(worktree.path, 'cache'), 0o555);
    ghListsPullRequests(mergedFor(worktree));
    turnAutoRemovalOn();
    return worktree;
  }

  async function aPartlyRemovedWorktree(): Promise<LinkedWorktree> {
    const worktree = await aWorktreeGitCannotEmpty();
    await service.runAllProjects();
    return worktree;
  }

  /** A pass whose removal is followed, while git runs, by `whileGitRemoves`. */
  const aServiceWhere = (whileGitRemoves: () => void): WorktreeGcService => {
    const gc: WorktreeGcService = buildService({
      worktrees: {
        repositoriesOf: (projectId) => worktrees.repositoriesOf(projectId),
        listWorktreesOf: (path) => worktrees.listWorktreesOf(path),
        liveSessionIn: (path) => worktrees.liveSessionIn(path),
        removeFromRepository: async (...removal) => {
          try {
            return await worktrees.removeFromRepository(...removal);
          } finally {
            whileGitRemoves();
          }
        },
      },
    });
    return gc;
  };

  it('records the refusal when auto removal is turned off while git removes', async () => {
    const worktree = await aWorktreeGitCannotEmpty();

    await aServiceWhere(() => projects.update(PROJECT_ID, { worktreeAutoRemoval: false })).runAllProjects();

    expect(state.get(worktree.path)).toMatchObject({ decision: 'to_triage', reason: 'removal_refused' });
  });

  it('records the refusal when the daemon stops while git removes', async () => {
    const worktree = await aWorktreeGitCannotEmpty();
    let stopping: Promise<void> | undefined;
    const stoppable: WorktreeGcService = aServiceWhere(() => { stopping = stoppable.stop(); });

    await stoppable.runAllProjects();
    await stopping;

    expect(state.get(worktree.path)).toMatchObject({ decision: 'to_triage', reason: 'removal_refused' });
  });

  it('has the refusal recorded by the time git is asked, for a removal the daemon does not outlive', async () => {
    const worktree = await aWorktreeGitCannotEmpty();
    const stall = stallingWorktreeRemoval(gitEnv.PATH!);
    gitEnv.PATH = stall.path;

    const pass = service.runAllProjects();
    try {
      await stall.untilGitIsAsked();

      expect(await decisionOf(worktree)).toEqual({ decision: 'to_triage', reason: 'removal_refused' });
      expect(existsSync(join(worktree.path, 'feat-a.txt'))).toBe(true);
    } finally {
      stall.release();
      await pass;
    }
  });

  it('does not list the folder once it is the worktree of another repository', async () => {
    const worktree = await aPartlyRemovedWorktree();
    chmodSync(join(worktree.path, 'cache'), 0o755);
    rmSync(worktree.path, { recursive: true });
    const otherRepository = realpathSync(makeRepo());
    git(otherRepository, 'worktree', 'add', '-b', 'elsewhere', worktree.path);

    expect(await inventoryOf(worktree.path)).toBeUndefined();
  });

  it('lists it to a caller that asks from a linked worktree of the repository', async () => {
    const worktree = await aPartlyRemovedWorktree();
    const other = await aWorktree('feat-other');

    const { items } = await worktrees.listForRepository(other.path);

    expect(items.map((entry) => entry.path)).toContain(worktree.path);
  });

  it('lists it as in use by a session that works in its folder', async () => {
    const worktree = await aPartlyRemovedWorktree();
    sessionList.push({ id: 'reopened', projectId: PROJECT_ID, directory: worktree.path, state: 'idle' });

    expect(await inventoryOf(worktree.path)).toMatchObject({ isInUse: true, inUseBySessionId: 'reopened', removable: false });
  });

  it('keeps the decision to triage on the passes after, and counts it in the daily line', async () => {
    const worktree = await aPartlyRemovedWorktree();
    expect(registeredWorktreePaths()).not.toContain(worktree.path);
    announced = [];

    now = '2026-12-09T10:00:00.000Z';
    await service.runAllProjects();

    expect(state.get(worktree.path)).toMatchObject({ decision: 'to_triage', reason: 'removal_refused' });
    expect(dailyLines.at(-1)).toBe('worktree-gc daily seen=1 removable=0 to_triage=1 kept=0 removed=0');
    expect(announced).toEqual([]);
  });

  it('lists it in the inventory with its decision, not removable, until the folder is deleted', async () => {
    const worktree = await aPartlyRemovedWorktree();

    await service.runAllProjects();

    expect(await inventoryOf(worktree.path)).toMatchObject({
      repoPath, branch: 'feat-a', decision: 'to_triage', reason: 'removal_refused', prState: 'MERGED', removable: false, notRemovableReason: 'removal_refused', isDirty: true,
    });
    chmodSync(join(worktree.path, 'cache'), 0o755);
    rmSync(worktree.path, { recursive: true });
    expect(await inventoryOf(worktree.path)).toBeUndefined();
  });

  it('forgets it once the folder is deleted', async () => {
    const worktree = await aPartlyRemovedWorktree();
    chmodSync(join(worktree.path, 'cache'), 0o755);
    rmSync(worktree.path, { recursive: true });

    await service.runAllProjects();

    expect(state.get(worktree.path)).toBeUndefined();
  });

  /** The leftover folder is gone and something of someone else stands at its path. */
  async function aPathReusedAfterALeftover(reuse: (path: string) => void): Promise<LinkedWorktree> {
    const worktree = await aPartlyRemovedWorktree();
    chmodSync(join(worktree.path, 'cache'), 0o755);
    rmSync(worktree.path, { recursive: true });
    reuse(worktree.path);
    return worktree;
  }

  it.each([
    ['a plain file', (path: string) => writeFileSync(path, 'notes')],
    ['a standalone clone', (path: string) => { git(tempDirs.make('of-gc-clone-from-'), 'clone', repoPath, path); }],
  ])('does not list %s at its path as leftover files', async (_kind, reuse) => {
    const worktree = await aPathReusedAfterALeftover(reuse);

    expect(await inventoryOf(worktree.path)).toBeUndefined();
  });

  /** The entry of a path in the two worktree lists: the project's and the repository's. */
  const entriesInBothLists = async (path: string) => {
    const lists = await Promise.all([worktrees.listForProject(PROJECT_ID), worktrees.listForRepository(repoPath)]);
    return lists.map(({ items }) => items.find((entry) => entry.path === path));
  };

  const unreachableEntryOf = ({ path }: LinkedWorktree) => ({
    repoPath, path, branch: 'feat-a', head: '', isUnreachable: true, removable: false, notRemovableReason: 'removal_refused', isDirty: true,
    prState: 'MERGED', decision: 'to_triage', reason: 'removal_refused',
  });

  const whileTheRootCannotBeRead = async (read: () => Promise<void>): Promise<void> => {
    chmodSync(worktreesRoot, 0o000);
    try {
      await read();
    } finally {
      chmodSync(worktreesRoot, 0o755);
    }
  };

  it('keeps its record while the folder cannot be reached, lists it as unreachable in both lists, and as leftover files after', async () => {
    const worktree = await aPartlyRemovedWorktree();
    announced = [];

    await whileTheRootCannotBeRead(async () => {
      await service.runAllProjects();

      const [inProject, inRepository] = await entriesInBothLists(worktree.path);
      expect(inProject).toMatchObject(unreachableEntryOf(worktree));
      expect(inRepository).toMatchObject(unreachableEntryOf(worktree));
    });

    const reachedAgain = await inventoryOf(worktree.path);
    expect(reachedAgain).toMatchObject({ decision: 'to_triage', reason: 'removal_refused' });
    expect(reachedAgain).not.toHaveProperty('isUnreachable');
    expect(announced).toEqual([]);
  });

  it('lists it as unreachable while the whole worktrees root is away, as on an unmounted volume', async () => {
    const worktree = await aPartlyRemovedWorktree();

    renameSync(worktreesRoot, `${worktreesRoot}-away`);
    try {
      await service.runAllProjects();

      const [inProject, inRepository] = await entriesInBothLists(worktree.path);
      expect(inProject).toMatchObject(unreachableEntryOf(worktree));
      expect(inRepository).toMatchObject(unreachableEntryOf(worktree));
    } finally {
      renameSync(`${worktreesRoot}-away`, worktreesRoot);
    }

    expect(await inventoryOf(worktree.path)).toMatchObject({ decision: 'to_triage', reason: 'removal_refused' });
  });

  it('finds an unreachable folder by its branch and counts it in the total', async () => {
    const worktree = await aPartlyRemovedWorktree();

    await whileTheRootCannotBeRead(async () => {
      const { items, total } = await worktrees.listForRepository(repoPath, 'feat-a');

      expect(items.map((entry) => entry.path)).toEqual([worktree.path]);
      expect(total).toBe(1);
    });
  });

  it('lists an unreachable folder as in use by a session that works in it', async () => {
    const worktree = await aPartlyRemovedWorktree();
    sessionList.push({ id: 'reopened', projectId: PROJECT_ID, directory: worktree.path, state: 'idle' });

    await whileTheRootCannotBeRead(async () => {
      expect(await inventoryOf(worktree.path)).toMatchObject({ isUnreachable: true, isInUse: true, inUseBySessionId: 'reopened' });
    });
  });

  it('gives the field to no reachable entry, leftover files included', async () => {
    const leftover = await aPartlyRemovedWorktree();

    const { items } = await worktrees.listForRepository(repoPath);

    expect(items.map((entry) => entry.path)).toContain(leftover.path);
    for (const entry of items) expect(entry).not.toHaveProperty('isUnreachable');
  });
});

describe('a session directory that another repository reuses', () => {
  it('leaves the worktrees of that repository alone', async () => {
    const own = await aWorktree('feat-a');
    ghListsPullRequests(mergedFor(own));
    sessionList = [{ id: 'in-own-worktree', projectId: PROJECT_ID, directory: own.path, state: 'closed' }];
    turnAutoRemovalOn();
    await service.runAllProjects();
    expect(existsSync(own.path)).toBe(false);

    const otherRemote = realpathSync(tempDirs.make('of-gc-other-remote-'));
    git(otherRemote, 'init', '--bare', '-b', 'main');
    repoPath = realpathSync(makeRepo());
    git(repoPath, 'remote', 'add', 'origin', otherRemote);
    git(repoPath, 'push', '-u', 'origin', 'main');
    const foreign = await aWorktree('feat-a');
    expect(foreign.path).toBe(own.path);
    ghListsPullRequests(mergedFor(foreign));

    await service.runAllProjects();

    expect(existsSync(foreign.path)).toBe(true);
    expect(state.listOfRepository(repoPath)).toEqual([]);
  });
});

describe('a session of another project on a reused worktree path', () => {
  it('does not let that project remove the worktrees of the repository first seen there', async () => {
    const first = await aWorktree('feat-a');
    sessionList = [{ id: 'first-project-session', projectId: PROJECT_ID, directory: first.path, state: 'closed' }, { id: 'main-session', projectId: PROJECT_ID, directory: repoPath, state: 'closed' }];
    await service.runAllProjects();
    git(repoPath, 'worktree', 'remove', first.path);
    const kept = await aWorktree('feat-keep');

    const otherRemote = realpathSync(tempDirs.make('of-gc-other-remote-'));
    git(otherRemote, 'init', '--bare', '-b', 'main');
    repoPath = realpathSync(makeRepo());
    git(repoPath, 'remote', 'add', 'origin', otherRemote);
    git(repoPath, 'push', '-u', 'origin', 'main');
    const reusing = await aWorktree('feat-a', { projectId: 'project-2' });
    expect(reusing.path).toBe(first.path);
    projects.insert({ id: 'project-2', name: 'Other', docsFolderPath: null, createdAt: 'now' });
    projects.update('project-2', { worktreeAutoRemoval: true });
    sessionList.push({ id: 'second-project-session', projectId: 'project-2', directory: reusing.path, state: 'closed' });
    ghListsPullRequests(mergedFor(kept, 8), mergedFor(reusing, 9));

    await service.runAllProjects();

    expect([existsSync(kept.path), existsSync(reusing.path)]).toEqual([true, false]);
  });
});

describe('what the pass decides from the pull request', () => {
  it('keeps a pull request closed without merge as to_triage, even with the setting on', async () => {
    turnAutoRemovalOn();
    const worktree = await aWorktree('feat-closed');
    ghListsPullRequests({ ...mergedFor(worktree), state: 'CLOSED' });

    await service.runPassForProject(PROJECT_ID);

    expect(await decisionOf(worktree)).toEqual({ decision: 'to_triage', reason: 'closed-unmerged' });
    expect(existsSync(worktree.path)).toBe(true);
  });

  it('sends to triage a branch gh listed no pull request for, even clean, pushed and old, with the setting on', async () => {
    turnAutoRemovalOn();
    const worktree = await aWorktree('feat-no-pr');
    ghListsPullRequests(listedPullRequest({ number: 3, headRefName: 'someone-else' }));

    await service.runPassForProject(PROJECT_ID);

    expect(await decisionOf(worktree)).toEqual({ decision: 'to_triage', reason: 'no-pr' });
    expect(existsSync(worktree.path)).toBe(true);
  });

  it('decides a squash-merged branch removable although the main branch holds none of its commits', async () => {
    const worktree = await aWorktree('feat-squashed');
    ghListsPullRequests(mergedFor(worktree));
    expect(git(repoPath, 'branch', '--merged', 'main', '--format=%(refname:short)')).not.toContain('feat-squashed');

    await service.runPassForProject(PROJECT_ID);

    expect(await decisionOf(worktree)).toEqual({ decision: 'removable', reason: 'merged' });
  });

  it('retains the most recent pull request of a reused branch name', async () => {
    const worktree = await aWorktree('feat-reused');
    ghListsPullRequests(mergedFor(worktree, 4), { ...mergedFor(worktree, 9), state: 'OPEN', createdAt: '2026-12-05T10:00:00Z' });

    await service.runPassForProject(PROJECT_ID);

    expect(await decisionOf(worktree)).toEqual({ decision: 'kept', reason: 'pr-open' });
  });

  it('does not take a merged pull request from a fork with the same branch name: the worktree HEAD is not in its head', async () => {
    turnAutoRemovalOn();
    const worktree = await aWorktree('feat-fork');
    const unrelatedHead = 'f'.repeat(40);
    ghListsPullRequests(listedPullRequest({ number: 12, headRefName: 'feat-fork', headRefOid: unrelatedHead, state: 'MERGED' }));

    await service.runPassForProject(PROJECT_ID);

    expect(await decisionOf(worktree)).toEqual({ decision: 'to_triage', reason: 'commits-beyond-pr' });
    expect(existsSync(worktree.path)).toBe(true);
  });

  it('sends to triage a commit made, and pushed, beyond the merged pull request head', async () => {
    const worktree = await aWorktree('feat-beyond');
    ghListsPullRequests(mergedFor(worktree));
    writeFileSync(join(worktree.path, 'after-merge.txt'), 'x');
    git(worktree.path, 'add', '.');
    git(worktree.path, 'commit', '-m', 'after the merge');
    git(worktree.path, 'push');

    await service.runPassForProject(PROJECT_ID);

    expect(await decisionOf(worktree)).toEqual({ decision: 'to_triage', reason: 'commits-beyond-pr' });
  });

  it('decides removable when the upstream vanished after the merge and HEAD is the pull request head', async () => {
    const worktree = await aWorktree('feat-gone');
    git(repoPath, 'push', 'origin', '--delete', 'feat-gone');
    git(repoPath, 'fetch', '--prune', 'origin');
    ghListsPullRequests(mergedFor(worktree));

    await service.runPassForProject(PROJECT_ID);

    expect(await decisionOf(worktree)).toEqual({ decision: 'removable', reason: 'merged' });
  });

  it('sends to triage a branch with commits not pushed', async () => {
    const worktree = await aWorktree('feat-late');
    ghListsPullRequests(mergedFor(worktree));
    writeFileSync(join(worktree.path, 'local.txt'), 'x');
    git(worktree.path, 'add', '.');
    git(worktree.path, 'commit', '-m', 'local only');

    await service.runPassForProject(PROJECT_ID);

    expect(await decisionOf(worktree)).toEqual({ decision: 'to_triage', reason: 'unpushed_commits' });
  });
});

describe('what the pass decides from the working tree', () => {
  const merged = async (branch: string): Promise<LinkedWorktree> => {
    const worktree = await aWorktree(branch);
    ghListsPullRequests(mergedFor(worktree));
    return worktree;
  };

  it('sends to triage a modified file, an untracked file and a staged file', async () => {
    const modified = await aWorktree('feat-modified');
    const untracked = await aWorktree('feat-untracked');
    const staged = await aWorktree('feat-staged');
    ghListsPullRequests(mergedFor(modified, 1), mergedFor(untracked, 2), mergedFor(staged, 3));
    writeFileSync(join(modified.path, 'feat-modified.txt'), 'changed');
    writeFileSync(join(untracked.path, 'new.txt'), 'new');
    writeFileSync(join(staged.path, 'staged.txt'), 'staged');
    git(staged.path, 'add', 'staged.txt');

    await service.runPassForProject(PROJECT_ID);

    expect([await decisionOf(modified), await decisionOf(untracked), await decisionOf(staged)]).toEqual(Array(3).fill({ decision: 'to_triage', reason: 'dirty' }));
  });

  it('is not blocked by an ignored file alone', async () => {
    const worktree = await merged('feat-ignored');
    writeFileSync(join(repoPath, '.git', 'info', 'exclude'), 'node_modules/\n');
    const ignoredDirectory = join(worktree.path, 'node_modules');
    mkdirSync(ignoredDirectory);
    writeFileSync(join(ignoredDirectory, 'cache.js'), 'x');

    await service.runPassForProject(PROJECT_ID);

    expect(await decisionOf(worktree)).toEqual({ decision: 'removable', reason: 'merged' });
  });

  it('keeps a locked worktree, with a reason and without', async () => {
    const withReason = await merged('feat-lock-reason');
    const without = await aWorktree('feat-lock-bare');
    ghListsPullRequests(mergedFor(withReason, 1), mergedFor(without, 2));
    git(repoPath, 'worktree', 'lock', '--reason', 'keep for review', withReason.path);
    git(repoPath, 'worktree', 'lock', without.path);

    await service.runPassForProject(PROJECT_ID);

    expect([await decisionOf(withReason), await decisionOf(without)]).toEqual(Array(2).fill({ decision: 'kept', reason: 'locked' }));
  });

  it('keeps a worktree a live session works in', async () => {
    const worktree = await merged('feat-busy');
    sessionList.push({ id: 'child', projectId: PROJECT_ID, directory: worktree.path, state: 'running' });

    await service.runPassForProject(PROJECT_ID);

    expect(await decisionOf(worktree)).toEqual({ decision: 'kept', reason: 'in_use' });
  });

  it('keeps a worktree a process has as its working directory', async () => {
    const worktree = await merged('feat-process');
    processCwds = [join(worktree.path, 'src')];

    await service.runPassForProject(PROJECT_ID);

    expect(await decisionOf(worktree)).toEqual({ decision: 'kept', reason: 'in_use' });
  });
});

describe('when gh is silent', () => {
  it('keeps a worktree whose pull request was never seen, as gh-unavailable, and does not fall back on the main branch', async () => {
    turnAutoRemovalOn();
    const worktree = await aWorktree('feat-unseen');
    git(repoPath, 'merge', '--no-edit', worktree.branch);
    gh.setBehaviour({ exitCode: 1 });

    await service.runPassForProject(PROJECT_ID);

    expect(await decisionOf(worktree)).toEqual({ decision: 'kept', reason: 'gh-unavailable' });
    expect(existsSync(worktree.path)).toBe(true);
  });

  it('uses the last known state: a known open pull request keeps the worktree as pr-open', async () => {
    const worktree = await aWorktree('feat-open');
    ghListsPullRequests({ ...mergedFor(worktree), state: 'OPEN' });
    await service.runPassForProject(PROJECT_ID);
    gh.setBehaviour({ exitCode: 1 });

    await service.runPassForProject(PROJECT_ID);

    expect(await decisionOf(worktree)).toEqual({ decision: 'kept', reason: 'pr-open' });
  });

  it('keeps a known merged pull request valid while gh stays silent', async () => {
    const worktree = await aWorktree('feat-merged');
    ghListsPullRequests(mergedFor(worktree));
    await service.runPassForProject(PROJECT_ID);
    gh.setBehaviour({ exitCode: 1 });

    await service.runPassForProject(PROJECT_ID);
    await service.runPassForProject(PROJECT_ID);

    expect(await decisionOf(worktree)).toEqual({ decision: 'removable', reason: 'merged' });
  });

  it('lets the pull request gh lists for the branch decide, even when an older one was merged', async () => {
    const worktree = await aWorktree('feat-merged');
    ghListsPullRequests(mergedFor(worktree));
    await service.runPassForProject(PROJECT_ID);
    ghListsPullRequests({ ...mergedFor(worktree, 20), state: 'OPEN', createdAt: '2026-12-06T10:00:00Z' });

    await service.runPassForProject(PROJECT_ID);

    expect(await decisionOf(worktree)).toEqual({ decision: 'kept', reason: 'pr-open' });
  });
});

describe('one pass at a time', () => {
  it('runs a single gh call when two passes of the same repository are triggered together', async () => {
    const worktree = await aWorktree('feat-merged');
    ghListsPullRequests(mergedFor(worktree));

    await Promise.all([service.runPassForProject(PROJECT_ID), service.runPassForProject(PROJECT_ID)]);

    expect(gh.invocations()).toHaveLength(1);
  });

  it('asks gh once per repository however many worktrees it has', async () => {
    const [first, second, third] = [await aWorktree('feat-a'), await aWorktree('feat-b'), await aWorktree('feat-c')];
    ghListsPullRequests(mergedFor(first, 1), mergedFor(second, 2), mergedFor(third, 3));

    await service.runPassForProject(PROJECT_ID);

    expect(gh.invocations()).toHaveLength(1);
  });
});

describe('the removal path, right before git is asked', () => {
  beforeEach(() => turnAutoRemovalOn());

  it('does not spawn git remove when the setting is turned off after the last check, in the window before the spawn', async () => {
    const worktree = await aWorktree('feat-merged');
    ghListsPullRequests(mergedFor(worktree));
    afterRemovalChecks = () => projects.update(PROJECT_ID, { worktreeAutoRemoval: false });

    await service.runPassForProject(PROJECT_ID);

    expect(existsSync(worktree.path)).toBe(true);
    expect(gitLines()).not.toContain('remove');
  });

  it('records the recomputed decision, not the stale removable, when the worktree became locked during the pass', async () => {
    const worktree = await aWorktree('feat-merged');
    ghListsPullRequests(mergedFor(worktree));
    beforeRemoval = (path) => git(repoPath, 'worktree', 'lock', path);

    await service.runPassForProject(PROJECT_ID);

    expect(await decisionOf(worktree)).toEqual({ decision: 'kept', reason: 'locked' });
    expect(announced.at(-1)).toMatchObject({ removable: 0, kept: 1, removed: 0 });
  });

  it('leaves the registrations of worktrees outside the root alone: no global prune, a stale external registration survives a removal', async () => {
    const worktree = await aWorktree('feat-merged');
    ghListsPullRequests(mergedFor(worktree));
    const externalPath = join(realpathSync(tempDirs.make('of-gc-external-')), 'external');
    git(repoPath, 'worktree', 'add', '-b', 'external-branch', externalPath);
    rmSync(externalPath, { recursive: true });

    await service.runPassForProject(PROJECT_ID);

    expect(existsSync(worktree.path)).toBe(false);
    expect(git(repoPath, 'worktree', 'list', '--porcelain')).toContain(externalPath);
    expect(gitLines()).not.toContain('prune');
  });
});

describe('which pull request a worktree is judged against', () => {
  it('ignores a merged pull request from a fork with the same branch name even when it holds the same sha as the local branch', async () => {
    const worktree = await aWorktree('topic');
    ghListsPullRequests(
      { ...mergedFor(worktree, 5), state: 'OPEN', createdAt: '2026-12-01T10:00:00Z' },
      listedPullRequest({ number: 9, headRefName: 'topic', headRefOid: worktree.head, state: 'MERGED', createdAt: '2026-12-05T10:00:00Z', isCrossRepository: true, headOwner: 'mallory' }),
    );

    await service.runPassForProject(PROJECT_ID);

    expect(await decisionOf(worktree)).toEqual({ decision: 'kept', reason: 'pr-open' });
  });

  it('sends to triage as no-pr a branch whose only merged pull request comes from a fork at the same sha', async () => {
    turnAutoRemovalOn();
    const worktree = await aWorktree('topic');
    ghListsPullRequests(listedPullRequest({ number: 9, headRefName: 'topic', headRefOid: worktree.head, isCrossRepository: true, headOwner: 'mallory' }));

    await service.runPassForProject(PROJECT_ID);

    expect(await decisionOf(worktree)).toEqual({ decision: 'to_triage', reason: 'no-pr' });
    expect(existsSync(worktree.path)).toBe(true);
  });

  it('refuses conservatively a pull request whose source repository gh did not say', async () => {
    const worktree = await aWorktree('topic');
    ghListsPullRequests(listedPullRequest({ number: 9, headRefName: 'topic', headRefOid: worktree.head, isCrossRepository: null, headOwner: null }));

    await service.runPassForProject(PROJECT_ID);

    expect(await decisionOf(worktree)).toEqual({ decision: 'to_triage', reason: 'no-pr' });
  });

  it('judges a reused branch against its newest pull request, with a single worktree: open keeps it, closed unmerged sends it to triage', async () => {
    const reused = await aWorktree('topic');
    ghListsPullRequests(mergedFor(reused, 7));
    await service.runPassForProject(PROJECT_ID);
    const newerPullRequest = { ...mergedFor(reused, 9), createdAt: '2026-12-06T10:00:00Z' };
    ghListsPullRequests(mergedFor(reused, 7), { ...newerPullRequest, state: 'OPEN' });

    await service.runPassForProject(PROJECT_ID);
    const decisionWhileOpen = await decisionOf(reused);
    ghListsPullRequests(mergedFor(reused, 7), { ...newerPullRequest, state: 'CLOSED' });
    await service.runPassForProject(PROJECT_ID);

    expect(decisionWhileOpen).toEqual({ decision: 'kept', reason: 'pr-open' });
    expect(await decisionOf(reused)).toEqual({ decision: 'to_triage', reason: 'closed-unmerged' });
  });

  it('does not trust a merged pull request recorded for another origin: the clone now points to a repository where the branch is open', async () => {
    const worktree = await aWorktree('topic');
    ghListsPullRequests(mergedFor(worktree, 7));
    await service.runPassForProject(PROJECT_ID);
    githubRepositoryOf = async () => 'acme/other';
    ghListsPullRequests({ ...mergedFor(worktree, 7), state: 'OPEN' });

    await service.runPassForProject(PROJECT_ID);

    expect(await decisionOf(worktree)).toEqual({ decision: 'kept', reason: 'pr-open' });
  });

  it('keeps a merged pull request of the same repository and branch when gh answers without any pull request for the branch', async () => {
    const worktree = await aWorktree('topic');
    ghListsPullRequests(mergedFor(worktree, 7));
    await service.runPassForProject(PROJECT_ID);
    ghListsPullRequests(listedPullRequest({ number: 3, headRefName: 'unrelated' }));

    await service.runPassForProject(PROJECT_ID);

    expect(await decisionOf(worktree)).toEqual({ decision: 'removable', reason: 'merged' });
  });

  it('does not let a directory that switched branch inherit the merged decision of the old branch', async () => {
    const worktree = await aWorktree('topic');
    ghListsPullRequests(mergedFor(worktree, 7));
    await service.runPassForProject(PROJECT_ID);
    git(worktree.path, 'checkout', '-b', 'switched');
    git(worktree.path, 'push', '-u', 'origin', 'switched');
    ghListsPullRequests(listedPullRequest({ number: 3, headRefName: 'unrelated' }));

    await service.runPassForProject(PROJECT_ID);

    expect(await decisionOf(worktree)).toEqual({ decision: 'to_triage', reason: 'no-pr' });
  });
});

describe('the sweep of every project', () => {
  const anotherRepository = (): string => {
    const remote = realpathSync(tempDirs.make('of-gc-remote-b-'));
    git(remote, 'init', '--bare', '-b', 'main');
    const path = realpathSync(makeRepo());
    git(path, 'remote', 'add', 'origin', remote);
    git(path, 'push', '-u', 'origin', 'main');
    return path;
  };

  it('isolates the errors per repository: one repository that fails does not skip the next one of the project', async () => {
    const second = anotherRepository();
    sessionList.push({ id: 'second-main', projectId: PROJECT_ID, directory: second, state: 'closed' });
    const path = realpathSync((await createWorktree({ repoPath: second, branchName: 'feat-b', worktreesRoot })).path);
    await writeProjectMarker({ projectId: PROJECT_ID, worktreePath: path });
    writeFileSync(join(path, 'b.txt'), 'b');
    git(path, 'add', '.');
    git(path, 'commit', '-m', 'b');
    git(path, 'push', '-u', 'origin', 'feat-b');
    ghListsPullRequests(mergedFor({ path, branch: 'feat-b', head: git(path, 'rev-parse', 'HEAD').trim() }));
    githubRepositoryOf = async (repository) => { if (repository === repoPath) throw new Error('boom'); return GITHUB_REPOSITORY; };

    await service.runAllProjects();

    expect(state.get(path)).toMatchObject({ decision: 'removable' });
  });

  it('skips a repository git cannot read and still writes the daily line for the others', async () => {
    const broken = anotherRepository();
    sessionList.push({ id: 'broken-main', projectId: PROJECT_ID, directory: broken, state: 'closed' });
    writeFileSync(join(broken, '.git', 'config'), '[core\n');
    const worktree = await aWorktree('feat-a');
    ghListsPullRequests(mergedFor(worktree));

    await service.runAllProjects();

    expect(state.get(worktree.path)).toMatchObject({ decision: 'removable' });
    expect(dailyLines).toHaveLength(1);
  });

  it('keeps the recorded decisions of a repository that stops being readable during the sweep, and still writes the daily line', async () => {
    const second = anotherRepository();
    sessionList.push({ id: 'second-main', projectId: PROJECT_ID, directory: second, state: 'closed' });
    const path = realpathSync((await createWorktree({ repoPath: second, branchName: 'feat-b', worktreesRoot })).path);
    await service.passOfRepository({ projectId: PROJECT_ID, repoPath: second });
    const recordedBefore = state.get(path);
    githubRepositoryOf = async (repository) => {
      if (repository === repoPath) writeFileSync(join(second, '.git', 'config'), '[core\n');
      return GITHUB_REPOSITORY;
    };

    await service.runAllProjects();

    expect(recordedBefore).toBeDefined();
    expect(state.get(path)).toEqual(recordedBefore);
    expect(dailyLines).toHaveLength(1);
  });

  it('leaves a worktree whose push state cannot be read to triage, and still removes the others', async () => {
    const unreadable = await aWorktree('feat-a');
    const readable = await aWorktree('feat-b');
    ghListsPullRequests(mergedFor(unreadable, 7), mergedFor(readable, 8));
    turnAutoRemovalOn();
    gitEnv.PATH = pathWithFailingCommand({ binDirectory: tempDirs.make('of-gc-failing-ref-'), argumentsPattern: '"for-each-ref "*"refs/heads/feat-a"', inheritedPath: gitEnv.PATH });

    await service.runAllProjects();

    expect(state.get(unreadable.path)).toMatchObject({ decision: 'to_triage', reason: 'status_failed' });
    expect([existsSync(unreadable.path), existsSync(readable.path)]).toEqual([true, false]);
    expect(dailyLines).toHaveLength(1);
  });

  it('keeps the worktree and its branch when the remote-tracking ref cannot be read', async () => {
    const worktree = await aWorktree('feat-a');
    ghListsPullRequests(mergedFor(worktree));
    turnAutoRemovalOn();
    gitEnv.PATH = pathWithFailingCommand({ binDirectory: tempDirs.make('of-gc-failing-rev-parse-'), argumentsPattern: '"rev-parse "*"refs/remotes/origin/feat-a"*', inheritedPath: gitEnv.PATH });

    await service.runAllProjects();

    expect(state.get(worktree.path)).toMatchObject({ decision: 'to_triage', reason: 'status_failed' });
    expect(existsSync(worktree.path)).toBe(true);
    expect(registeredBranches()).toContain('feat-a');
  });

  it.each([
    ['locked', (path: string) => { git(repoPath, 'worktree', 'lock', path); }],
    ['missing', (path: string) => rmSync(join(path, '.git'))],
  ])('keeps a %s worktree for that reason when its push state cannot be read', async (reason, alter) => {
    const worktree = await aWorktree('feat-a');
    ghListsPullRequests(mergedFor(worktree));
    alter(worktree.path);
    gitEnv.PATH = pathWithFailingCommand({ binDirectory: tempDirs.make('of-gc-failing-ref-'), argumentsPattern: '"for-each-ref "*', inheritedPath: gitEnv.PATH });

    await service.runAllProjects();

    expect(state.get(worktree.path)).toMatchObject({ decision: 'kept', reason });
  });

  it('fails the pass, and writes no daily line, when git is not found while a worktree is judged', async () => {
    reportPassFailuresIfTestFails();
    const startedAt = new Date().toISOString();
    const worktree = await aWorktree('feat-a');
    ghListsPullRequests(mergedFor(worktree));
    turnAutoRemovalOn();
    gitEnv.PATH = pathWithGitGoneAfter('for-each-ref', gitEnv.PATH!);

    await service.runAllProjects();

    expect(passFailureLinesSince(startedAt)).toHaveLength(1);
    expect(state.get(worktree.path)).toBeUndefined();
    expect(dailyLines).toEqual([]);
    expect(existsSync(worktree.path)).toBe(true);
  });

  it('keeps the decision of each worktree whose repository fails to list during the removals, and removes none', async () => {
    const first = await aWorktree('feat-a');
    const second = await aWorktree('feat-b');
    ghListsPullRequests(mergedFor(first, 7), mergedFor(second, 8));
    turnAutoRemovalOn();
    // Listings in order: the lookup, the candidates, then the first worktree judged again; every later one fails.
    gitEnv.PATH = pathWithFailingListing({ binDirectory: tempDirs.make('of-gc-failing-listing-'), repoPath, answeredListings: 3, inheritedPath: gitEnv.PATH });

    await service.runAllProjects();

    expect(state.get(first.path)).toMatchObject({ decision: 'removable', reason: 'merged' });
    expect(state.get(second.path)).toMatchObject({ decision: 'removable', reason: 'merged' });
    expect([existsSync(first.path), existsSync(second.path)]).toEqual([true, true]);
    expect(dailyLines).toHaveLength(1);
  });

  it.each([
    ['while it is judged again', 2],
    ['while git is asked to remove it', 3],
  ])('removes the next worktree when the repository cannot be read for one of them %s', async (_moment, answeredListings) => {
    const first = await aWorktree('feat-a');
    const second = await aWorktree('feat-b');
    ghListsPullRequests(mergedFor(first, 7), mergedFor(second, 8));
    turnAutoRemovalOn();
    gitEnv.PATH = pathWithFailingListing({ binDirectory: tempDirs.make('of-gc-failing-once-'), repoPath, answeredListings, failedListings: 1, inheritedPath: gitEnv.PATH });

    await service.runAllProjects();

    expect(state.get(first.path)).toMatchObject({ decision: 'removable', reason: 'merged' });
    expect([existsSync(first.path), existsSync(second.path)]).toEqual([true, false]);
  });

  it('records a worktree that leaves the listing before its removal as kept and missing', async () => {
    const worktree = await aWorktree('feat-a');
    ghListsPullRequests(mergedFor(worktree));
    turnAutoRemovalOn();
    beforeRemoval = (path) => git(repoPath, 'worktree', 'remove', path);

    await service.runAllProjects();

    expect(state.get(worktree.path)).toMatchObject({ decision: 'kept', reason: 'missing' });
  });

  it('records a worktree git refuses to remove as to triage', async () => {
    const worktree = await aWorktree('feat-a');
    ghListsPullRequests(mergedFor(worktree));
    turnAutoRemovalOn();
    afterRemovalChecks = (path) => writeFileSync(join(path, 'late.txt'), 'late');

    await service.runAllProjects();

    expect(state.get(worktree.path)).toMatchObject({ decision: 'to_triage', reason: 'removal_refused' });
    expect(existsSync(worktree.path)).toBe(true);
  });

  it('survives a failure to list the projects', async () => {
    const failing = new WorktreeGcService({
      projects: { get: () => undefined, list: () => { throw new Error('database closed'); } }, worktrees, state, worktreesRoot, clock: () => 'now', daily: new WorktreeGcDailyRepository(db),
      gh: createGhRepositoryPullRequestsPort({ ghExecutable: gh.executable }), githubRepositoryOf: async () => GITHUB_REPOSITORY, processCwds: async () => [],
    });

    await expect(failing.runAllProjects()).resolves.toBeUndefined();
  });

  it('waits at stop for the sweep in flight and starts no further repository after stop', async () => {
    const second = anotherRepository();
    sessionList.push({ id: 'second-main', projectId: PROJECT_ID, directory: second, state: 'closed' });
    const first = await aWorktree('feat-a');
    ghListsPullRequests(mergedFor(first));
    let releaseProbe: () => void = () => {};
    processCwds = [];
    const blockedProbe = new Promise<string[]>((resolve) => { releaseProbe = () => resolve([]); });
    const seenRepositories: string[] = [];
    let signalFirstRepositorySeen: () => void = () => {};
    const firstRepositorySeen = new Promise<void>((resolve) => { signalFirstRepositorySeen = resolve; });
    githubRepositoryOf = async (repository) => { seenRepositories.push(repository); signalFirstRepositorySeen(); return GITHUB_REPOSITORY; };
    const stoppable = new WorktreeGcService({
      projects, worktrees, state, worktreesRoot, env: gitEnv, clock: () => 'now', daily: new WorktreeGcDailyRepository(db), gh: createGhRepositoryPullRequestsPort({ ghExecutable: gh.executable }),
      githubRepositoryOf: (repository) => githubRepositoryOf(repository), processCwds: () => blockedProbe,
    });

    reportPassFailuresIfTestFails();
    const sweep = stoppable.runAllProjects();
    try {
      await firstRepositorySeen;
    } finally {
      const stopped = stoppable.stop();
      releaseProbe();
      await stopped;
      await sweep;
    }

    expect(seenRepositories).toEqual([repoPath]);
    expect(state.get(first.path)).toMatchObject({ decision: 'removable' });
  });

  it('forgets the gh failure of a repository that left the inventory, so a later failure is reported again', async () => {
    const failureLinesBefore = recentLogLines().filter((line) => line.includes('could not list the pull requests')).length;
    const failureLines = () => recentLogLines().filter((line) => line.includes('could not list the pull requests')).length - failureLinesBefore;
    await aWorktree('feat-a');
    gh.setBehaviour({ exitCode: 1 });
    await service.runAllProjects();
    sessionList.length = 0;
    await service.runAllProjects();
    sessionList.push({ id: 'main-session', projectId: PROJECT_ID, directory: repoPath, state: 'closed' });
    await service.runAllProjects();

    expect(failureLines()).toBe(2);
  });
});

describe('the periodic pass', () => {
  it('runs every interval after start and stops after stop', async () => {
    const worktree = await aWorktree('feat-merged');
    ghListsPullRequests(mergedFor(worktree));
    let signalFirstAnnouncement: () => void = () => {};
    const firstAnnouncement = new Promise<void>((resolve) => { signalFirstAnnouncement = resolve; });
    service = new WorktreeGcService({
      projects, worktrees, state, worktreesRoot, env: gitEnv, clock: () => now, intervalMs: 20, daily: new WorktreeGcDailyRepository(db),
      gh: createGhRepositoryPullRequestsPort({ ghExecutable: gh.executable }), githubRepositoryOf: async () => GITHUB_REPOSITORY, processCwds: async () => [], announce: (summary) => { announced.push(summary); signalFirstAnnouncement(); },
    });
    reportPassFailuresIfTestFails();

    service.start();
    try {
      await firstAnnouncement;
    } finally {
      await service.stop();
    }

    expect(await decisionOf(worktree)).toEqual({ decision: 'removable', reason: 'merged' });
  });
});

describe('the daily system-activity line', () => {
  const nextDay = '2026-12-09T03:30:00.000Z';
  const twoDaysLater = '2026-12-10T10:00:00.000Z';

  it('is written by the first sweep when none was ever written, even when nothing changed, with counts only', async () => {
    const worktree = await aWorktree('feat-merged');
    ghListsPullRequests(mergedFor(worktree));
    await service.runAllProjects();
    await service.runAllProjects();

    expect(dailyLines).toEqual(['worktree-gc daily seen=1 removable=1 to_triage=0 kept=0 removed=0']);
    expect(dailyLines[0]).not.toContain(worktree.path);
    expect(dailyLines[0]).not.toContain(worktree.branch);
    expect(dailyLines[0]).not.toContain(repoPath);
    expect(dailyLines[0]).not.toContain('acme');
  });

  it('is written once a day: several sweeps the same day add none, the next day adds one', async () => {
    await service.runAllProjects();
    now = '2026-12-08T23:59:00.000Z';
    await service.runAllProjects();
    await service.runAllProjects();
    expect(dailyLines).toHaveLength(1);

    now = nextDay;
    await service.runAllProjects();
    await service.runAllProjects();

    expect(dailyLines).toHaveLength(2);
  });

  it('is written right at the first sweep after a restart when the last line is older than a day', async () => {
    await service.runAllProjects();
    now = twoDaysLater;
    service = buildService();

    await service.runAllProjects();

    expect(dailyLines).toHaveLength(2);
  });

  it('is not written again by a restart within the same day: the date of the last line survives', async () => {
    await service.runAllProjects();
    service = buildService();
    now = '2026-12-08T22:00:00.000Z';

    await service.runAllProjects();

    expect(dailyLines).toHaveLength(1);
  });

  it('counts what the day removed, and a report-only day never asks git to remove', async () => {
    const worktree = await aWorktree('feat-merged');
    ghListsPullRequests(mergedFor(worktree));
    await service.runAllProjects();
    expect(gitLines()).not.toContain('remove');

    now = nextDay;
    turnAutoRemovalOn();
    await service.runAllProjects();

    expect(dailyLines.at(-1)).toBe('worktree-gc daily seen=0 removable=0 to_triage=0 kept=0 removed=1');
  });

  it('never goes back: a clock stepping back to an earlier day writes no second line for it, across a restart too', async () => {
    const sweepOn = async (instant: string, restart = false) => {
      now = instant;
      if (restart) service = buildService();
      await service.runAllProjects();
    };

    await sweepOn('2026-12-08T10:00:00.000Z');
    await sweepOn('2026-12-09T10:00:00.000Z');
    await sweepOn('2026-12-08T10:00:00.000Z');
    await sweepOn('2026-12-09T11:00:00.000Z', true);
    await sweepOn('2026-12-08T12:00:00.000Z', true);
    await sweepOn('2026-12-10T10:00:00.000Z');

    expect(dailyLines).toHaveLength(3);
  });

  it('is not written by a sweep that could not list the projects, and the next good sweep of the day writes it once', async () => {
    let isListFailing = true;
    service = buildService({ projects: { get: (id) => projects.get(id), list: () => { if (isListFailing) throw new Error('database closed'); return projects.list(); } } });
    await service.runAllProjects();
    expect(dailyLines).toEqual([]);

    isListFailing = false;
    await service.runAllProjects();
    await service.runAllProjects();

    expect(dailyLines).toHaveLength(1);
  });

  it('is not written by a sweep where a repository pass failed, and the next good sweep writes it', async () => {
    githubRepositoryOf = async () => { throw new Error('origin unreadable'); };
    await service.runAllProjects();
    expect(dailyLines).toEqual([]);

    githubRepositoryOf = async () => GITHUB_REPOSITORY;
    await service.runAllProjects();

    expect(dailyLines).toHaveLength(1);
  });

  it('is written by a daemon that has no project at all: an empty list is a complete sweep', async () => {
    service = buildService({ projects: { get: () => undefined, list: () => [] } });

    await service.runAllProjects();

    expect(dailyLines).toEqual(['worktree-gc daily seen=0 removable=0 to_triage=0 kept=0 removed=0']);
  });

  it('counts only the repositories of the sweep: a decision kept for a repository no longer swept is left out', async () => {
    state.save({ worktreePath: '/gone/wt', repoPath: '/gone', branch: 'b', githubRepository: GITHUB_REPOSITORY, decision: 'removable', reason: 'merged', decidedAt: now });

    await service.runAllProjects();

    expect(dailyLines).toEqual(['worktree-gc daily seen=0 removable=0 to_triage=0 kept=0 removed=0']);
  });

  describe('the free disk space', () => {
    const GIB = 1024 ** 3;
    const lineWithoutFree = 'worktree-gc daily seen=0 removable=0 to_triage=0 kept=0 removed=0';

    it('is carried as whole GiB rounded down, a number only', async () => {
      service = buildService({ freeBytes: () => 57.9 * GIB });

      await service.runAllProjects();

      expect(dailyLines).toEqual([`${lineWithoutFree} free=57`]);
    });

    it('is omitted when the probe throws, and the line is still written once', async () => {
      service = buildService({ freeBytes: () => { throw new Error('/Volumes/secret unreadable'); } });

      await service.runAllProjects();
      await service.runAllProjects();

      expect(dailyLines).toEqual([lineWithoutFree]);
    });

    it.each([[Number.NaN], [-1], [-Number.MIN_VALUE], [Number.POSITIVE_INFINITY], [undefined]])('is omitted when the probe answers %s', async (answer) => {
      service = buildService({ freeBytes: () => answer as number });

      await service.runAllProjects();

      expect(dailyLines).toEqual([lineWithoutFree]);
    });

    it('is carried when the probe answers later', async () => {
      service = buildService({ freeBytes: async () => 57.9 * GIB });

      await service.runAllProjects();

      expect(dailyLines).toEqual([`${lineWithoutFree} free=57`]);
    });

    it('is omitted when the probe gives up, and the line is still written once', async () => {
      service = buildService({ freeBytes: () => Promise.reject(new Error('the free-space probe did not answer in time')) });

      await Promise.all([service.runAllProjects(), service.runAllProjects()]);
      await service.runAllProjects();

      expect(dailyLines).toEqual([lineWithoutFree]);
    });

    it('is zero when the volume is full', async () => {
      service = buildService({ freeBytes: () => 0 });

      await service.runAllProjects();

      expect(dailyLines).toEqual([`${lineWithoutFree} free=0`]);
    });

    it('is written as a plain decimal integer of more than nine digits when the volume is huge', async () => {
      service = buildService({ freeBytes: () => 2 ** 60 });

      await service.runAllProjects();

      expect(dailyLines).toEqual([`${lineWithoutFree} free=1073741824`]);
    });

    it('is written at the largest safe integer of GiB', async () => {
      service = buildService({ freeBytes: () => (2 ** 53 - 1) * GIB });

      await service.runAllProjects();

      expect(dailyLines).toEqual([`${lineWithoutFree} free=9007199254740991`]);
    });

    it.each([[Number.MAX_VALUE], [2 ** 53 * GIB]])('is omitted, the line written once and the day consumed, when %s bytes give no safe integer of GiB', async (bytes) => {
      service = buildService({ freeBytes: () => bytes });

      await service.runAllProjects();
      await service.runAllProjects();

      expect(dailyLines).toEqual([lineWithoutFree]);
    });
  });

  describe('in the system activity', () => {
    let activity: ActivityRepository;
    const storedDetails = (): (string | undefined)[] => activity.list({ limit: 50 }).items.map(({ detail }) => detail);
    const failActivityInserts = (): void => { db.exec("CREATE TRIGGER activity_refused BEFORE INSERT ON activity_log BEGIN SELECT RAISE(ABORT, 'refused'); END"); };
    const allowActivityInserts = (): void => { db.exec('DROP TRIGGER activity_refused'); };

    beforeEach(() => {
      activity = new ActivityRepository(db);
      const systemActivity = new SystemActivity(new ActivityRecorder({ repository: activity, clock: () => now, onFailure: () => {} }));
      service = buildService({ announceDaily: (line) => systemActivity.worktreeGc(line) });
    });

    it('stores the exact line with its five counts as the detail', async () => {
      await service.runAllProjects();

      expect(storedDetails()).toEqual(['worktree-gc daily seen=0 removable=0 to_triage=0 kept=0 removed=0']);
    });

    it('stores the exact line with a free space of more than nine digits as the detail', async () => {
      service = buildService({ freeBytes: () => 2 ** 60, announceDaily: (line) => new SystemActivity(new ActivityRecorder({ repository: activity, clock: () => now, onFailure: () => {} })).worktreeGc(line) });

      await service.runAllProjects();

      expect(storedDetails()).toEqual(['worktree-gc daily seen=0 removable=0 to_triage=0 kept=0 removed=0 free=1073741824']);
    });

    it('stores the exact line with its free space as the detail', async () => {
      service = buildService({ freeBytes: () => 57.9 * 1024 ** 3, announceDaily: (line) => new SystemActivity(new ActivityRecorder({ repository: activity, clock: () => now, onFailure: () => {} })).worktreeGc(line) });

      await service.runAllProjects();

      expect(storedDetails()).toEqual(['worktree-gc daily seen=0 removable=0 to_triage=0 kept=0 removed=0 free=57']);
    });

    it('leaves the day open when the activity row could not be stored, so the line is retried', async () => {
      failActivityInserts();
      await service.runAllProjects();
      expect(new WorktreeGcDailyRepository(db).lastReportedDay()).toBeUndefined();

      allowActivityInserts();
      await service.runAllProjects();
      await service.runAllProjects();

      expect(storedDetails()).toHaveLength(1);
    });

    it('leaves no transaction open when writing the line throws, so a later sweep still writes it', async () => {
      let isThrowing = true;
      service = buildService({ announceDaily: (line) => { if (isThrowing) throw new Error('boom'); dailyLines.push(line); return true; } });
      await service.runAllProjects();
      expect(db.isTransaction).toBe(false);

      isThrowing = false;
      await service.runAllProjects();

      expect(dailyLines).toHaveLength(1);
    });

    it('stores no row when the day could not be advanced, so the next sweep does not duplicate it', async () => {
      db.exec("CREATE TRIGGER day_refused BEFORE INSERT ON worktree_gc_daily BEGIN SELECT RAISE(ABORT, 'refused'); END");
      await service.runAllProjects();
      expect(storedDetails()).toEqual([]);

      db.exec('DROP TRIGGER day_refused');
      await service.runAllProjects();

      expect(storedDetails()).toHaveLength(1);
    });
  });
});
