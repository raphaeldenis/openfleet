import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.js';
import { recentLogLines } from '../logger.js';
import { createFakeGh, listedPullRequest, type FakeGh } from '../github/fakeGh.testkit.js';
import { createGhRepositoryPullRequestsPort } from '../github/ghPullRequestPort.js';
import { makeRepo } from '../git/testRepo.js';
import { createWorktreeWithHook } from '../git/worktreeCreation.js';
import { childEnvironmentForGit } from '../process/childEnvironment.js';
import { ProjectRepository } from '../projects/projectRepository.js';
import { createTempDirTracker } from '../tempDirTracker.js';
import { WorktreeGcDailyRepository } from './worktreeGcDailyRepository.js';
import { WorktreeGcService } from './worktreeGcService.js';
import { WorktreeGcStateRepository } from './worktreeGcStateRepository.js';
import { WorktreeService } from './worktreeService.js';

const tempDirs = createTempDirTracker();
const PROJECT_ID = 'project-1';
const OTHER_PROJECT_ID = 'project-2';
const MARKER = 'openfleet-project';

let db: ReturnType<typeof openDatabase>;
let projects: ProjectRepository;
let state: WorktreeGcStateRepository;
let gh: FakeGh;
let worktreesRoot: string;
let sessions: { id: string; projectId: string; directory: string; state: string }[];

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, env: childEnvironmentForGit(process.env), encoding: 'utf8' });

/** A repository on `main`, pushed to a bare remote of its own. */
function aPushedRepository(): string {
  const remote = realpathSync(tempDirs.make('of-guard-remote-'));
  git(remote, 'init', '--bare', '-b', 'main');
  const repoPath = realpathSync(makeRepo());
  git(repoPath, 'remote', 'add', 'origin', remote);
  git(repoPath, 'push', '-u', 'origin', 'main');
  return repoPath;
}

const aSessionIn = (directory: string, projectId = PROJECT_ID): void => {
  sessions.push({ id: `session-${sessions.length}`, projectId, directory, state: 'closed' });
};

/** A linked worktree, created for the project, whose pushed commit is in a merged pull request. */
async function aMergedWorktree(repoPath: string, { projectId = PROJECT_ID as string | null, root = worktreesRoot } = {}): Promise<string> {
  const path = realpathSync((await createWorktreeWithHook({ repoPath, branchName: 'feat-merged', worktreesRoot: root, projectId: projectId ?? undefined })).path);
  writeFileSync(join(path, 'work.txt'), 'work');
  git(path, 'add', '.');
  git(path, 'commit', '-m', 'work');
  git(path, 'push', '-u', 'origin', 'feat-merged');
  const headRefOid = git(path, 'rev-parse', 'HEAD').trim();
  gh.setBehaviour({ stdout: JSON.stringify([listedPullRequest({ number: 7, headRefName: 'feat-merged', headRefOid, state: 'MERGED' })]) });
  return path;
}

const adminDirectoryOf = (worktreePath: string): string => git(worktreePath, 'rev-parse', '--absolute-git-dir').trim();

/** The automatic pass of a daemon that has just started: it remembers no repository of any session. */
async function passAfterRestart({ root = worktreesRoot, projectId = PROJECT_ID, afterRemovalChecks = (_worktreePath: string): void => {} } = {}): Promise<void> {
  const worktrees = new WorktreeService({
    projects, worktreesRoot: root, gcState: state,
    sessions: { list: () => sessions as never, directoryRealpathOf: () => undefined },
  });
  const service = new WorktreeGcService({
    projects, worktrees, state, worktreesRoot: root, clock: () => '2026-12-31T10:00:00.000Z',
    gh: createGhRepositoryPullRequestsPort({ ghExecutable: gh.executable }),
    githubRepositoryOf: async () => 'acme/widgets',
    processCwds: async () => [],
    daily: new WorktreeGcDailyRepository(db),
    afterRemovalChecks,
  });
  await service.runPassForProject(projectId);
}

const judgementOf = (worktreePath: string) => {
  const record = state.get(worktreePath);
  return { decision: record?.decision, reason: record?.reason };
};
const UNVERIFIED = { decision: 'kept', reason: 'project_unverified' };

beforeEach(() => {
  db = openDatabase(':memory:');
  projects = new ProjectRepository(db);
  state = new WorktreeGcStateRepository(db);
  projects.insert({ id: PROJECT_ID, name: 'Fleet', docsFolderPath: null, createdAt: 'now' });
  projects.insert({ id: OTHER_PROJECT_ID, name: 'Other', docsFolderPath: null, createdAt: 'now' });
  projects.update(PROJECT_ID, { worktreeAutoRemoval: true });
  worktreesRoot = realpathSync(tempDirs.make('of-guard-root-'));
  gh = createFakeGh({ stdout: '[]' });
  sessions = [];
});
afterEach(() => tempDirs.removeAll());

describe('the marker of a new worktree', () => {
  it('is a plain file of the git admin folder holding the project id only', async () => {
    const worktreePath = await aMergedWorktree(aPushedRepository());
    const marker = join(adminDirectoryOf(worktreePath), MARKER);

    expect(lstatSync(marker).isFile()).toBe(true);
    expect(readFileSync(marker, 'utf8')).toBe(PROJECT_ID);
  });

  it('is absent for a creation without a project', async () => {
    const worktreePath = await aMergedWorktree(aPushedRepository(), { projectId: null });

    expect(existsSync(join(adminDirectoryOf(worktreePath), MARKER))).toBe(false);
  });
});

describe('automatic removal of a worktree the project created', () => {
  it('removes it, and git removes the marker with it', async () => {
    const repoPath = aPushedRepository();
    aSessionIn(repoPath);
    const worktreePath = await aMergedWorktree(repoPath);
    const adminDirectory = adminDirectoryOf(worktreePath);

    await passAfterRestart();

    expect(existsSync(worktreePath)).toBe(false);
    expect(existsSync(adminDirectory)).toBe(false);
  });

  it('removes it when the session and the worktrees root are reached through symbolic links', async () => {
    const repoPath = aPushedRepository();
    const links = tempDirs.make('of-guard-links-');
    symlinkSync(repoPath, join(links, 'repo'));
    symlinkSync(worktreesRoot, join(links, 'root'));
    aSessionIn(join(links, 'repo'));
    const worktreePath = await aMergedWorktree(join(links, 'repo'), { root: join(links, 'root') });

    await passAfterRestart({ root: join(links, 'root') });

    expect(existsSync(worktreePath)).toBe(false);
  });

  it('removes it when the session of the project works in another linked worktree', async () => {
    const repoPath = aPushedRepository();
    const linked = join(tempDirs.make('of-guard-linked-'), 'side');
    git(repoPath, 'worktree', 'add', '-b', 'side', linked);
    aSessionIn(linked);
    const worktreePath = await aMergedWorktree(linked);

    await passAfterRestart();

    expect(existsSync(worktreePath)).toBe(false);
  });

  const otherCasing = (path: string): string => join(dirname(path), basename(path).toUpperCase());
  const isCaseInsensitive = existsSync(process.execPath.toUpperCase());

  it.runIf(isCaseInsensitive)('removes it when the session spells the repository in another casing', async () => {
    const repoPath = aPushedRepository();
    aSessionIn(otherCasing(repoPath));
    const worktreePath = await aMergedWorktree(repoPath);

    await passAfterRestart();

    expect(existsSync(worktreePath)).toBe(false);
  });
});

describe('automatic removal of a worktree the project cannot be shown to have created', () => {
  it('keeps the worktrees of a repository that took over the path of the project', async () => {
    const projectPath = aPushedRepository();
    aSessionIn(projectPath);
    const otherRepository = aPushedRepository();
    renameSync(projectPath, join(tempDirs.make('of-guard-away-'), 'first'));
    renameSync(otherRepository, projectPath);
    const worktreePath = await aMergedWorktree(projectPath, { projectId: OTHER_PROJECT_ID });

    await passAfterRestart();

    expect(existsSync(worktreePath)).toBe(true);
  });

  it('keeps and reports a worktree without a marker', async () => {
    const repoPath = aPushedRepository();
    aSessionIn(repoPath);
    const worktreePath = await aMergedWorktree(repoPath, { projectId: null });

    await passAfterRestart();

    expect(existsSync(worktreePath)).toBe(true);
    expect(judgementOf(worktreePath)).toEqual(UNVERIFIED);
  });

  it('keeps and reports a worktree whose marker names a project that does not work in the repository', async () => {
    const repoPath = aPushedRepository();
    aSessionIn(repoPath);
    const worktreePath = await aMergedWorktree(repoPath, { projectId: OTHER_PROJECT_ID });

    await passAfterRestart();

    expect(existsSync(worktreePath)).toBe(true);
    expect(judgementOf(worktreePath)).toEqual(UNVERIFIED);
  });

  it('leaves a worktree of another project of a shared repository, keeps its decision and logs the refusal', async () => {
    const startedAt = new Date().toISOString();
    const repoPath = aPushedRepository();
    aSessionIn(repoPath);
    aSessionIn(repoPath, OTHER_PROJECT_ID);
    const worktreePath = await aMergedWorktree(repoPath, { projectId: OTHER_PROJECT_ID });
    const ownersDecision = { decision: 'removable', reason: 'merged' };

    for (const passingProjectId of [OTHER_PROJECT_ID, PROJECT_ID, OTHER_PROJECT_ID]) {
      await passAfterRestart({ projectId: passingProjectId });

      expect(judgementOf(worktreePath)).toEqual(ownersDecision);
    }

    expect(existsSync(worktreePath)).toBe(true);
    const refusals = recentLogLines().filter((line) => line.includes('created for another project') && (JSON.parse(line) as { ts: string }).ts >= startedAt);
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toContain('project_unverified');
  });

  it('keeps a worktree whose marker changes after the last checks, right before git runs', async () => {
    const repoPath = aPushedRepository();
    aSessionIn(repoPath);
    const worktreePath = await aMergedWorktree(repoPath);
    const marker = join(adminDirectoryOf(worktreePath), MARKER);

    await passAfterRestart({ afterRemovalChecks: () => writeFileSync(marker, OTHER_PROJECT_ID) });

    expect(existsSync(worktreePath)).toBe(true);
    expect(judgementOf(worktreePath)).toEqual(UNVERIFIED);
  });

  it('reports an unverified worktree while the project has removal off', async () => {
    projects.update(PROJECT_ID, { worktreeAutoRemoval: false });
    const repoPath = aPushedRepository();
    aSessionIn(repoPath);
    const worktreePath = await aMergedWorktree(repoPath, { projectId: null });

    await passAfterRestart();

    expect(judgementOf(worktreePath)).toEqual(UNVERIFIED);
  });

  it('keeps a worktree whose marker is a symbolic link', async () => {
    const repoPath = aPushedRepository();
    aSessionIn(repoPath);
    const worktreePath = await aMergedWorktree(repoPath);
    const marker = join(adminDirectoryOf(worktreePath), MARKER);
    const target = join(tempDirs.make('of-guard-target-'), 'id');
    writeFileSync(target, PROJECT_ID);
    rmSync(marker, { force: true });
    symlinkSync(target, marker);

    await passAfterRestart();

    expect(existsSync(worktreePath)).toBe(true);
    expect(judgementOf(worktreePath)).toEqual(UNVERIFIED);
  });
});
