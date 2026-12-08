import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.js';
import { createFakeGh, listedPullRequest, type FakeGh } from '../github/fakeGh.testkit.js';
import { createGhRepositoryPullRequestsPort } from '../github/ghPullRequestPort.js';
import { makeRepo } from '../git/testRepo.js';
import { createWorktree } from '../git/worktrees.js';
import { childEnvironmentForGit } from '../process/childEnvironment.js';
import { ProjectRepository } from '../projects/projectRepository.js';
import { createTempDirTracker } from '../tempDirTracker.js';
import { WorktreeGcService, worktreeGcLineOf, type WorktreeGcPassSummary } from './worktreeGcService.js';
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
let gitEnv: NodeJS.ProcessEnv;
let beforeRemoval: (worktreePath: string) => void;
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

const buildService = (): WorktreeGcService => {
  worktrees = new WorktreeService({
    projects, worktreesRoot, env: gitEnv, gcState: state,
    sessions: { list: () => sessionList as never, directoryRealpathOf: () => undefined },
  });
  return new WorktreeGcService({
    projects, worktrees, state, worktreesRoot, env: gitEnv, clock: () => '2026-12-08T10:00:00.000Z',
    gh: createGhRepositoryPullRequestsPort({ ghExecutable: gh.executable }),
    githubRepositoryOf: async () => GITHUB_REPOSITORY,
    processCwds: async () => processCwds,
    announce: (summary) => announced.push(summary),
    beforeRemoval: (worktreePath) => beforeRemoval(worktreePath),
  });
};

interface LinkedWorktree { path: string; branch: string; head: string }

/** A linked worktree with one commit of its own, pushed to the remote unless told otherwise. */
async function aWorktree(branch: string, { push = true }: { push?: boolean } = {}): Promise<LinkedWorktree> {
  const path = realpathSync((await createWorktree({ repoPath, branchName: branch, worktreesRoot })).path);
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
  beforeRemoval = () => {};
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

  it('survives a restart: the decision stays in the inventory and a merged pull request is not asked again', async () => {
    const worktree = await aWorktree('feat-merged');
    ghListsPullRequests(mergedFor(worktree));
    await service.runPassForProject(PROJECT_ID);
    const callsBeforeRestart = gh.invocations().length;

    service = buildService();
    await service.runPassForProject(PROJECT_ID);

    expect(await decisionOf(worktree)).toEqual({ decision: 'removable', reason: 'merged' });
    expect(gh.invocations()).toHaveLength(callsBeforeRestart);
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

  it('keeps a known merged pull request valid, and never asks gh about it again', async () => {
    const worktree = await aWorktree('feat-merged');
    ghListsPullRequests(mergedFor(worktree));
    await service.runPassForProject(PROJECT_ID);
    gh.setBehaviour({ exitCode: 1 });

    await service.runPassForProject(PROJECT_ID);
    await service.runPassForProject(PROJECT_ID);

    expect(await decisionOf(worktree)).toEqual({ decision: 'removable', reason: 'merged' });
    expect(gh.invocations()).toHaveLength(1);
  });

  it('keeps a merged pull request terminal: a later listing that shows the branch open does not undo it', async () => {
    const worktree = await aWorktree('feat-merged');
    ghListsPullRequests(mergedFor(worktree));
    await service.runPassForProject(PROJECT_ID);
    ghListsPullRequests({ ...mergedFor(worktree, 20), state: 'OPEN' });

    await service.runPassForProject(PROJECT_ID);

    expect(await decisionOf(worktree)).toEqual({ decision: 'removable', reason: 'merged' });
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

describe('the periodic pass', () => {
  it('runs every interval after start and stops after stop', async () => {
    const worktree = await aWorktree('feat-merged');
    ghListsPullRequests(mergedFor(worktree));
    service = new WorktreeGcService({
      projects, worktrees, state, worktreesRoot, env: gitEnv, clock: () => '2026-12-08T10:00:00.000Z', intervalMs: 20,
      gh: createGhRepositoryPullRequestsPort({ ghExecutable: gh.executable }), githubRepositoryOf: async () => GITHUB_REPOSITORY, processCwds: async () => [], announce: (summary) => announced.push(summary),
    });

    service.start();
    await expect.poll(() => announced.length, { timeout: 5000 }).toBe(1);
    await service.stop();

    expect(await decisionOf(worktree)).toEqual({ decision: 'removable', reason: 'merged' });
  });
});
