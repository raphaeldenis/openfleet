import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { ErrorEnvelope, RemovedWorktree, WorktreeEntry, WorktreeList } from '@openfleet/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pathWithFailingListing } from '../git/failingListingGit.testkit.js';
import { openDatabase } from '../db/database.js';
import { EventBus } from '../events/eventBus.js';
import { ApprovalService } from '../governance/approvalService.js';
import { createWorktree } from '../git/worktrees.js';
import { makeRepo } from '../git/testRepo.js';
import { FakeHarness } from '../harness/fakeHarness.js';
import { newId } from '../ids.js';
import { ManagerRepository } from '../managers/managerRepository.js';
import { ManagerService } from '../managers/managerService.js';
import { PulseScheduler } from '../managers/pulseScheduler.js';
import { DEFAULT_MODEL_TABLE } from '../models.js';
import { DocsFolderService } from '../notes/docsFolderService.js';
import { expandMentions } from '../notes/mentionExpander.js';
import { nodeDocsFolderFs } from '../notes/nodeDocsFolderFs.js';
import { NoteRepository } from '../notes/noteRepository.js';
import { NoteService } from '../notes/noteService.js';
import { ProjectRepository } from '../projects/projectRepository.js';
import { ProjectService } from '../projects/projectService.js';
import { SessionService } from '../sessions/sessionService.js';
import { createTempDirTracker } from '../tempDirTracker.js';
import { WorktreeGcStateRepository } from '../worktrees/worktreeGcStateRepository.js';
import { WorktreeService } from '../worktrees/worktreeService.js';
import { childEnvironmentForGit } from '../process/childEnvironment.js';
import { startServer } from './server.js';

const CLOCK = '2026-10-07T10:00:00.000Z';
const ADMIN_TOKEN = 'admin';
const tempDirs = createTempDirTracker();

let server: Awaited<ReturnType<typeof startServer>>;
let sessions: SessionService;
let worktreesRoot: string;
let gcState: WorktreeGcStateRepository;

const call = (method: string, path: string, body?: unknown) =>
  fetch(`${server.url}${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN_TOKEN}` }, body: body === undefined ? undefined : JSON.stringify(body) });
const createProject = async (name = 'Fleet'): Promise<string> => ((await (await call('POST', '/api/projects', { name })).json()) as { id: string }).id;
const listWorktrees = (projectId: string, query = '') => call('GET', `/api/projects/${projectId}/worktrees${query}`);
const removeWorktreeAt = (projectId: string, path: string) => call('DELETE', `/api/projects/${projectId}/worktrees?path=${encodeURIComponent(path)}`);
const listedOf = async (projectId: string, query = ''): Promise<WorktreeEntry[]> => ((await (await listWorktrees(projectId, query)).json()) as WorktreeList).items;

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, env: childEnvironmentForGit(process.env), encoding: 'utf8' });

const aRepository = (): string => realpathSync(makeRepo());
const aWorktreeOf = async (repoPath: string, branchName: string): Promise<string> =>
  realpathSync((await createWorktree({ repoPath, branchName, worktreesRoot })).path);
const sessionIn = (directory: string, projectId: string | undefined) =>
  sessions.create({ directory, name: `Session in ${directory.slice(-12)} ${crypto.randomUUID()}`, harness: 'fake', emoji: '🤖', projectId });

beforeEach(async () => {
  const db = openDatabase(':memory:');
  const bus = new EventBus();
  worktreesRoot = realpathSync(tempDirs.make('of-wt-routes-'));
  sessions = new SessionService({ db, bus, harnesses: [new FakeHarness()], baseUrl: 'http://127.0.0.1:0', worktreesRoot, submitKeystrokeDelayMs: 0 });
  const managerRepo = new ManagerRepository(db);
  const pulseScheduler = new PulseScheduler({ managers: managerRepo, sessions, bus });
  const managers = new ManagerService({ managers: managerRepo, sessions, bus, scheduler: pulseScheduler });
  const projects = new ProjectRepository(db);
  const noteRepo = new NoteRepository(db);
  const notes = new NoteService({ repo: noteRepo, db, expandMentions, clock: () => CLOCK, newId });
  const docs = new DocsFolderService({ notes, noteRepo, projects, fs: nodeDocsFolderFs, clock: () => CLOCK });
  const projectService = new ProjectService({ projects, docs, noteRepo, clock: () => CLOCK, newId });
  gcState = new WorktreeGcStateRepository(db);
  const worktrees = new WorktreeService({ projects, sessions, worktreesRoot, gcState });
  server = await startServer({
    host: '127.0.0.1', port: 0, adminToken: ADMIN_TOKEN, sessions, approvals: new ApprovalService({ db, bus }), managers, pulseScheduler, bus,
    modelTable: { ...DEFAULT_MODEL_TABLE }, modelConfigPath: '/tmp/of-unused/config.json', notes, noteRepo, docs, projects, projectService, worktrees,
  });
});
afterEach(async () => {
  await sessions.closeAll();
  await server.close();
  tempDirs.removeAll();
});

describe('GET /api/projects/:id/worktrees', () => {
  it('answers 404 project_not_found for an unknown project', async () => {
    const res = await listWorktrees('00000000-0000-4000-8000-000000000000');

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: 'project_not_found' });
  });

  it('answers an empty list for a project none of whose sessions is in a git repository', async () => {
    const projectId = await createProject();
    await sessionIn(tempDirs.make('of-not-a-repo-'), projectId);

    const res = await listWorktrees(projectId);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ items: [], total: 0 });
  });

  it('lists the worktrees of the repository of the project sessions, the main one first, once however many sessions live there', async () => {
    const projectId = await createProject();
    const repoPath = aRepository();
    const linked = await aWorktreeOf(repoPath, 'task/one');
    await sessionIn(repoPath, projectId);
    await sessionIn(repoPath, projectId);

    const res = await listWorktrees(projectId);

    expect(res.status).toBe(200);
    const list = (await res.json()) as WorktreeList;
    expect(list.total).toBe(2);
    expect(list.items.map((entry) => entry.path)).toEqual([repoPath, linked]);
    expect(list.items[0]).toMatchObject({ repoPath, branch: 'main', isMain: true, removable: false, notRemovableReason: 'main' });
    expect(list.items[1]).toMatchObject({ repoPath, branch: 'task/one', isMain: false, isDirty: false, isUnderWorktreesRoot: true, isInUse: false, removable: true });
    expect(list.items[1]).not.toHaveProperty('notRemovableReason');
  });

  it('adds the last known pull request state, the decision and its reason to each linked worktree, null before the first pass', async () => {
    const projectId = await createProject();
    const repoPath = aRepository();
    const decided = await aWorktreeOf(repoPath, 'task/decided');
    const undecided = await aWorktreeOf(repoPath, 'task/undecided');
    await sessionIn(repoPath, projectId);
    gcState.save({
      worktreePath: decided, repoPath, branch: 'task/decided', githubRepository: 'acme/widgets', decision: 'removable', reason: 'merged', decidedAt: CLOCK,
      pullRequest: { number: 7, url: 'https://github.com/acme/widgets/pull/7', state: 'MERGED', headSha: 'a'.repeat(40), seenAt: CLOCK },
    });

    const entries = await listedOf(projectId);

    expect(entries.find((entry) => entry.path === decided)).toMatchObject({ prState: 'MERGED', decision: 'removable', reason: 'merged' });
    expect(entries.find((entry) => entry.path === undecided)).toMatchObject({ prState: null, decision: null, reason: null });
    expect(entries.find((entry) => entry.path === repoPath)).toMatchObject({ prState: null, decision: null, reason: null });
  });

  describe('when the only session of the project works in a worktree that is then removed', () => {
    async function removedLastSessionWorktree() {
      const projectId = await createProject();
      const repoPath = aRepository();
      const worktree = await aWorktreeOf(repoPath, 'task/last');
      const session = await sessionIn(worktree, projectId);
      await sessions.close(session.id);
      expect((await removeWorktreeAt(projectId, worktree)).status).toBe(200);
      return { projectId, repoPath, worktree };
    }

    it('keeps the repository of the project listed', async () => {
      const { projectId, repoPath } = await removedLastSessionWorktree();

      expect((await listedOf(projectId)).map((entry) => entry.path)).toEqual([repoPath]);
    });

    it('keeps it listed when the removed worktree folder is there again without git', async () => {
      const { projectId, repoPath, worktree } = await removedLastSessionWorktree();
      mkdirSync(worktree);

      expect((await listedOf(projectId)).map((entry) => entry.path)).toEqual([repoPath]);
    });

    it('forgets the repository once its folder is gone, and answers an empty list', async () => {
      const { projectId, repoPath } = await removedLastSessionWorktree();
      await listedOf(projectId);
      rmSync(repoPath, { recursive: true });

      const res = await listWorktrees(projectId);

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ items: [], total: 0 });
    });
  });

  it('lists nothing from the repositories of another project', async () => {
    const projectId = await createProject('Fleet');
    const otherProjectId = await createProject('Other');
    const repoPath = aRepository();
    const otherRepoPath = aRepository();
    await sessionIn(repoPath, projectId);
    await sessionIn(otherRepoPath, otherProjectId);

    expect((await listedOf(projectId)).map((entry) => entry.repoPath)).toEqual([repoPath]);
    expect((await listedOf(otherProjectId)).map((entry) => entry.repoPath)).toEqual([otherRepoPath]);
  });

  it('marks a worktree used by a live session as in use, with that session, and not removable', async () => {
    const projectId = await createProject();
    const repoPath = aRepository();
    const linked = await aWorktreeOf(repoPath, 'task/busy');
    const session = await sessionIn(linked, projectId);

    const entry = (await listedOf(projectId)).find((candidate) => candidate.path === linked);

    expect(entry).toMatchObject({ isInUse: true, inUseBySessionId: session.id, removable: false, notRemovableReason: 'in_use' });
  });

  it('counts a session working in a subdirectory of the worktree as using it', async () => {
    const projectId = await createProject();
    const repoPath = aRepository();
    const linked = await aWorktreeOf(repoPath, 'task/sub');
    mkdirSync(join(linked, 'packages'));
    await sessionIn(repoPath, projectId);
    const subdirectorySession = await sessionIn(join(linked, 'packages'), projectId);

    const entry = (await listedOf(projectId)).find((candidate) => candidate.path === linked);

    expect(entry).toMatchObject({ isInUse: true, inUseBySessionId: subdirectorySession.id });
  });

  it('does not count a closed session as using the worktree', async () => {
    const projectId = await createProject();
    const repoPath = aRepository();
    const linked = await aWorktreeOf(repoPath, 'task/done');
    await sessionIn(repoPath, projectId);
    const session = await sessionIn(linked, projectId);
    await sessions.close(session.id);

    const entry = (await listedOf(projectId)).find((candidate) => candidate.path === linked);

    expect(entry).toMatchObject({ isInUse: false, removable: true });
  });

  it('flags dirty, detached and locked worktrees with their reason', async () => {
    const projectId = await createProject();
    const repoPath = aRepository();
    await sessionIn(repoPath, projectId);
    const dirty = await aWorktreeOf(repoPath, 'task/dirty');
    writeFileSync(join(dirty, 'wip.txt'), 'x');
    const detached = await aWorktreeOf(repoPath, 'task/detached');
    git(detached, 'checkout', '--detach');
    const locked = await aWorktreeOf(repoPath, 'task/locked');
    git(repoPath, 'worktree', 'lock', locked);

    const entries = await listedOf(projectId);
    const reasonOf = (path: string) => entries.find((entry) => entry.path === path)?.notRemovableReason;

    expect(reasonOf(dirty)).toBe('dirty');
    expect(reasonOf(detached)).toBe('detached');
    expect(reasonOf(locked)).toBe('locked');
  });

  it('flags a worktree outside the worktrees root as not removable', async () => {
    const projectId = await createProject();
    const repoPath = aRepository();
    await sessionIn(repoPath, projectId);
    const handmade = join(realpathSync(tempDirs.make('of-handmade-')), 'handmade');
    git(repoPath, 'worktree', 'add', '-b', 'handmade', handmade);

    const entry = (await listedOf(projectId)).find((candidate) => candidate.branch === 'handmade');

    expect(entry).toMatchObject({ isUnderWorktreesRoot: false, removable: false, notRemovableReason: 'outside_root' });
  });

  describe('search with ?q=', () => {
    it('keeps the worktrees whose repository, branch or path holds the text, in any case', async () => {
      const projectId = await createProject();
      const repoPath = aRepository();
      await sessionIn(repoPath, projectId);
      const alpha = await aWorktreeOf(repoPath, 'feature/Alpha-search');
      await aWorktreeOf(repoPath, 'bugfix/beta');

      expect((await listedOf(projectId, '?q=ALPHA')).map((entry) => entry.path)).toEqual([alpha]);
      expect((await listedOf(projectId, '?q=bugfix')).map((entry) => entry.branch)).toEqual(['bugfix/beta']);
      expect((await listedOf(projectId, `?q=${encodeURIComponent(repoPath.slice(-10))}`)).length).toBe(3);
      expect((await listedOf(projectId, '?q=nothing-matches-this')).length).toBe(0);
    });

    it('answers the matching count as total', async () => {
      const projectId = await createProject();
      const repoPath = aRepository();
      await sessionIn(repoPath, projectId);
      await aWorktreeOf(repoPath, 'feature/one');
      await aWorktreeOf(repoPath, 'feature/two');

      const list = (await (await listWorktrees(projectId, '?q=feature')).json()) as WorktreeList;

      expect(list.total).toBe(2);
    });
  });
});

describe('when git cannot read a repository of the project', () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  const corruptConfigOf = (repoPath: string) => writeFileSync(join(repoPath, '.git', 'config'), '[core\n');
  const aProjectWithSessionsIn = async (...directories: string[]): Promise<string> => {
    const projectId = await createProject();
    for (const directory of directories) await sessionIn(directory, projectId);
    return projectId;
  };

  it('answers git_unavailable instead of an empty list when no repository answers', async () => {
    const brokenRepo = aRepository();
    const projectId = await aProjectWithSessionsIn(brokenRepo, tempDirs.make('of-not-a-repo-'));
    corruptConfigOf(brokenRepo);

    const res = await listWorktrees(projectId);

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: 'git_unavailable', message: 'git failed while reading the repository.' });
  });

  it('lists the repositories that still answer', async () => {
    const [brokenRepo, healthyRepo] = [aRepository(), aRepository()];
    const projectId = await aProjectWithSessionsIn(brokenRepo, healthyRepo);
    corruptConfigOf(brokenRepo);

    const entries = await listedOf(projectId);

    expect(entries.map((entry) => entry.path)).toEqual([healthyRepo]);
  });

  const failListingsAfterTheLookup = (repoPath: string) =>
    vi.stubEnv('PATH', pathWithFailingListing({ binDirectory: tempDirs.make('of-failing-listing-'), repoPath, answeredListings: 1 }));

  it('leaves out a repository whose listing fails after its lookup answered', async () => {
    const [flakyRepo, healthyRepo] = [aRepository(), aRepository()];
    const projectId = await aProjectWithSessionsIn(flakyRepo, healthyRepo);
    failListingsAfterTheLookup(flakyRepo);

    const entries = await listedOf(projectId);

    expect(entries.map((entry) => entry.path)).toEqual([healthyRepo]);
  });

  it('answers git_unavailable when no listing answers', async () => {
    const flakyRepo = aRepository();
    const projectId = await aProjectWithSessionsIn(flakyRepo);
    failListingsAfterTheLookup(flakyRepo);

    const res = await listWorktrees(projectId);

    expect(await res.json()).toMatchObject({ error: 'git_unavailable' });
  });

  it('removes a worktree although the listing of an earlier repository fails', async () => {
    const [flakyRepo, healthyRepo] = [aRepository(), aRepository()];
    const worktree = await aWorktreeOf(healthyRepo, 'task/readable');
    const projectId = await aProjectWithSessionsIn(flakyRepo, healthyRepo);
    failListingsAfterTheLookup(flakyRepo);

    const res = await removeWorktreeAt(projectId, worktree);

    expect(res.status).toBe(200);
    expect(existsSync(worktree)).toBe(false);
  });

  it('answers git_unavailable to a stale cleanup instead of nothing to clean', async () => {
    const brokenRepo = aRepository();
    const projectId = await aProjectWithSessionsIn(brokenRepo);
    corruptConfigOf(brokenRepo);

    const res = await call('POST', `/api/projects/${projectId}/worktrees/stale-cleanup`);

    expect(await res.json()).toMatchObject({ error: 'git_unavailable' });
  });

  it('answers git_unavailable to the removal of a worktree of the unreadable repository instead of not_found, and deletes nothing', async () => {
    const [brokenRepo, healthyRepo] = [aRepository(), aRepository()];
    const worktree = await aWorktreeOf(brokenRepo, 'task/unreadable');
    const projectId = await aProjectWithSessionsIn(brokenRepo, healthyRepo);
    corruptConfigOf(brokenRepo);

    const res = await removeWorktreeAt(projectId, worktree);

    expect(await res.json()).toMatchObject({ error: 'git_unavailable' });
    expect(existsSync(worktree)).toBe(true);
  });

  it('still removes a worktree of a repository that answers', async () => {
    const [brokenRepo, healthyRepo] = [aRepository(), aRepository()];
    const worktree = await aWorktreeOf(healthyRepo, 'task/readable');
    const projectId = await aProjectWithSessionsIn(brokenRepo, healthyRepo);
    corruptConfigOf(brokenRepo);

    const res = await removeWorktreeAt(projectId, worktree);

    expect(res.status).toBe(200);
    expect(existsSync(worktree)).toBe(false);
  });
});

describe('DELETE /api/projects/:id/worktrees', () => {
  const projectWithAWorktree = async (branchName = 'task/clean') => {
    const projectId = await createProject();
    const repoPath = aRepository();
    await sessionIn(repoPath, projectId);
    const worktree = await aWorktreeOf(repoPath, branchName);
    return { projectId, repoPath, worktree };
  };

  it('removes a clean worktree, keeps its branch and says what it removed', async () => {
    const { projectId, repoPath, worktree } = await projectWithAWorktree();

    const res = await removeWorktreeAt(projectId, worktree);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ removed: worktree, branch: 'task/clean', ignoredFileCount: 0 } satisfies RemovedWorktree);
    expect(existsSync(worktree)).toBe(false);
    expect(git(repoPath, 'branch', '--list', 'task/clean')).toContain('task/clean');
    expect((await listedOf(projectId)).map((entry) => entry.path)).toEqual([repoPath]);
  });

  it('refuses a worktree used by a live session with 409 directory_in_use and removes nothing', async () => {
    const { projectId, worktree } = await projectWithAWorktree('task/busy');
    await sessionIn(worktree, projectId);

    const res = await removeWorktreeAt(projectId, worktree);

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'directory_in_use', kind: 'conflict', retry: 'never', detail: { reason: 'in_use' } });
    expect(existsSync(worktree)).toBe(true);
  });

  it('names the live session of a worktree that lost its .git file, in the list and in the removal', async () => {
    const { projectId, worktree } = await projectWithAWorktree('task/busy-broken');
    const session = await sessionIn(worktree, projectId);
    rmSync(join(worktree, '.git'));

    const listed = (await listedOf(projectId)).find((entry) => entry.path === worktree);
    const res = await removeWorktreeAt(projectId, worktree);

    expect(listed).toMatchObject({ notRemovableReason: 'in_use', inUseBySessionId: session.id });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'directory_in_use', detail: { reason: 'in_use', sessionId: session.id } });
  });

  describe('when the folder of a worktree is gone and the path goes through a symlinked parent', () => {
    const throughALinkTo = (folder: string): string => {
      const link = join(tempDirs.make('of-wt-link-'), 'link');
      symlinkSync(folder, link, 'dir');
      return link;
    };

    async function aDeletedWorktreeWithALiveSession() {
      const project = await projectWithAWorktree('task/gone');
      const session = await sessionIn(project.worktree, project.projectId);
      // Keeps the worktrees root non-empty: an empty one cannot be told from an unreachable one.
      mkdirSync(join(dirname(project.worktree), 'neighbour'));
      rmSync(project.worktree, { recursive: true });
      return { ...project, session };
    }

    it('refuses it with 409 directory_in_use while a session is live', async () => {
      const { projectId, worktree, session } = await aDeletedWorktreeWithALiveSession();

      const res = await removeWorktreeAt(projectId, join(throughALinkTo(dirname(worktree)), basename(worktree)));

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: 'directory_in_use', detail: { reason: 'in_use', sessionId: session.id } });
    });

    it('says it is gone once the session is closed, when more than the last folder is missing', async () => {
      const { projectId, repoPath } = await projectWithAWorktree('task/beside');
      const worktree = join(worktreesRoot, 'group', 'grouped');
      git(repoPath, 'worktree', 'add', '-b', 'grouped', worktree);
      const session = await sessionIn(worktree, projectId);
      await sessions.close(session.id);
      rmSync(dirname(worktree), { recursive: true });

      const res = await removeWorktreeAt(projectId, join(throughALinkTo(worktreesRoot), 'group', 'grouped'));

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'constraint_violation', detail: { reason: 'missing' }, message: expect.stringContaining('it is gone or has lost its .git file') });
      expect(git(repoPath, 'worktree', 'list')).toContain(worktree);
    });

    it.each([
      ['the same folder name under another parent', (worktree: string) => join(throughALinkTo(tempDirs.make('of-wt-elsewhere-')), basename(worktree))],
      ['a longer folder name under the same parent', (worktree: string) => join(throughALinkTo(dirname(worktree)), `${basename(worktree)}-other`)],
    ])('answers 404 for %s', async (_name, lookalikeOf) => {
      const { projectId, worktree } = await aDeletedWorktreeWithALiveSession();

      const res = await removeWorktreeAt(projectId, lookalikeOf(worktree));

      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ error: 'not_found' });
    });

    it('keeps a worktree that is still there when the path only climbs back to it from a missing folder through a link', async () => {
      const { projectId, worktree } = await projectWithAWorktree('task/still-there');
      const lookalike = `${throughALinkTo(dirname(worktree))}/${basename(worktree)}/nothing/..`;

      const res = await removeWorktreeAt(projectId, lookalike);

      expect(res.status).toBe(404);
      expect(existsSync(worktree)).toBe(true);
    });
  });

  it('refuses a worktree a session works in a subdirectory of', async () => {
    const { projectId, worktree } = await projectWithAWorktree('task/subdir');
    mkdirSync(join(worktree, 'src'));
    await sessionIn(join(worktree, 'src'), projectId);

    const res = await removeWorktreeAt(projectId, worktree);

    expect(res.status).toBe(409);
    expect(existsSync(worktree)).toBe(true);
  });

  it('removes a worktree whose session is closed', async () => {
    const { projectId, worktree } = await projectWithAWorktree('task/closed');
    const session = await sessionIn(worktree, projectId);
    await sessions.close(session.id);

    const res = await removeWorktreeAt(projectId, worktree);

    expect(res.status).toBe(200);
    expect(existsSync(worktree)).toBe(false);
  });

  it.each([
    ['dirty', (_repoPath: string, worktree: string) => writeFileSync(join(worktree, 'wip.txt'), 'x')],
    ['detached', (_repoPath: string, worktree: string) => git(worktree, 'checkout', '--detach')],
    ['locked', (repoPath: string, worktree: string) => git(repoPath, 'worktree', 'lock', worktree)],
  ])('refuses a %s worktree with 400 constraint_violation and its reason, and keeps it', async (reason, makeUnsafe) => {
    const { projectId, repoPath, worktree } = await projectWithAWorktree(`task/${reason}`);
    makeUnsafe(repoPath, worktree);

    const res = await removeWorktreeAt(projectId, worktree);

    expect(res.status).toBe(400);
    const envelope = (await res.json()) as ErrorEnvelope;
    expect(envelope).toMatchObject({ error: 'constraint_violation', kind: 'invalid_request', detail: { reason } });
    expect(JSON.stringify(envelope)).not.toContain(worktree);
    expect(existsSync(worktree)).toBe(true);
  });

  it('refuses the main worktree of a repository', async () => {
    const { projectId, repoPath } = await projectWithAWorktree();

    const res = await removeWorktreeAt(projectId, repoPath);

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'constraint_violation', detail: { reason: 'main' } });
    expect(existsSync(join(repoPath, '.git'))).toBe(true);
  });

  it('refuses a worktree outside the worktrees root', async () => {
    const { projectId, repoPath } = await projectWithAWorktree();
    const handmade = join(realpathSync(tempDirs.make('of-handmade-')), 'handmade');
    git(repoPath, 'worktree', 'add', '-b', 'handmade', handmade);

    const res = await removeWorktreeAt(projectId, handmade);

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'constraint_violation', detail: { reason: 'outside_root' } });
    expect(existsSync(handmade)).toBe(true);
  });

  it('answers 404 not_found for a directory that is no worktree of the project, and deletes nothing', async () => {
    const { projectId } = await projectWithAWorktree();
    const stranger = join(worktreesRoot, 'stranger');
    mkdirSync(stranger);
    writeFileSync(join(stranger, 'precious.txt'), 'x');

    const res = await removeWorktreeAt(projectId, stranger);

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: 'not_found' });
    expect(existsSync(join(stranger, 'precious.txt'))).toBe(true);
  });

  it('answers 404 not_found for a worktree that belongs to the repository of another project', async () => {
    const { projectId } = await projectWithAWorktree('task/mine');
    const otherProjectId = await createProject('Other');
    const otherRepo = aRepository();
    await sessionIn(otherRepo, otherProjectId);
    const foreign = await aWorktreeOf(otherRepo, 'task/foreign');

    const res = await removeWorktreeAt(projectId, foreign);

    expect(res.status).toBe(404);
    expect(existsSync(foreign)).toBe(true);
  });

  it('answers 404 project_not_found for an unknown project', async () => {
    const res = await removeWorktreeAt('00000000-0000-4000-8000-000000000000', '/tmp/anything');

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: 'project_not_found' });
  });

  it.each([['no path', ''], ['a relative path', '?path=task-clean']])('refuses %s with 400 invalid_body', async (_name, query) => {
    const { projectId, worktree } = await projectWithAWorktree();

    const res = await call('DELETE', `/api/projects/${projectId}/worktrees${query}`);

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'invalid_body' });
    expect(existsSync(worktree)).toBe(true);
  });

  it('says how many ignored files went with the worktree', async () => {
    const projectId = await createProject();
    const repoPath = aRepository();
    writeFileSync(join(repoPath, '.gitignore'), 'node_modules/\n');
    git(repoPath, 'add', '.gitignore');
    git(repoPath, 'commit', '-m', 'ignore');
    await sessionIn(repoPath, projectId);
    const worktree = await aWorktreeOf(repoPath, 'task/ignored');
    mkdirSync(join(worktree, 'node_modules'));
    writeFileSync(join(worktree, 'node_modules', 'a.js'), 'x');
    writeFileSync(join(worktree, 'node_modules', 'b.js'), 'x');

    const res = await removeWorktreeAt(projectId, worktree);

    expect(await res.json()).toMatchObject({ removed: worktree, ignoredFileCount: 2 });
  });

  describe('when git drops the registration of a worktree and cannot delete all of its files', () => {
    const readOnlyFolders: string[] = [];
    afterEach(() => readOnlyFolders.splice(0).filter((folder) => existsSync(folder)).forEach((folder) => chmodSync(folder, 0o755)));

    async function removalThatLeavesFiles() {
      const projectId = await createProject();
      const repoPath = aRepository();
      writeFileSync(join(repoPath, '.gitignore'), 'cache/\n');
      git(repoPath, 'add', '.gitignore');
      git(repoPath, 'commit', '-m', 'ignore');
      await sessionIn(repoPath, projectId);
      const worktree = await aWorktreeOf(repoPath, 'task/partial');
      const cache = join(worktree, 'cache');
      mkdirSync(cache);
      writeFileSync(join(cache, 'entry.bin'), 'x');
      chmodSync(cache, 0o555);
      readOnlyFolders.push(cache);
      const res = await removeWorktreeAt(projectId, worktree);
      return { res, repoPath, worktree, cache };
    }

    it('says that files remain and must not be committed, without guessing a cause', async () => {
      const { res, repoPath, worktree, cache } = await removalThatLeavesFiles();

      const envelope = (await res.json()) as ErrorEnvelope;
      expect(res.status).toBe(400);
      expect(envelope.detail).toEqual({ reason: 'removal_refused' });
      expect(envelope.message).toMatch(/^do not commit what is left: .*files remain/);
      expect(`${envelope.message} ${envelope.hint}`).not.toMatch(/changed|git status/);
      expect(existsSync(join(cache, 'entry.bin'))).toBe(true);
      expect(git(repoPath, 'worktree', 'list')).not.toContain(worktree);
    });

    it('tells a human how to finish: the steps of the hint work, and the branch comes back afterwards', async () => {
      const { res, repoPath, worktree } = await removalThatLeavesFiles();
      const { hint } = (await res.json()) as ErrorEnvelope;

      expect(hint).toBe('First save any files to keep. Then delete the directory; if the system refuses, make it writable first. The branch is kept.');
      expect(() => rmSync(worktree, { recursive: true })).toThrow();
      execFileSync('chmod', ['-R', 'u+w', worktree]);
      rmSync(worktree, { recursive: true });

      expect(await aWorktreeOf(repoPath, 'task/partial')).toBe(worktree);
    });
  });

  it('needs the admin token', async () => {
    const { projectId, worktree } = await projectWithAWorktree();

    const res = await fetch(`${server.url}/api/projects/${projectId}/worktrees?path=${encodeURIComponent(worktree)}`, { method: 'DELETE' });

    expect(res.status).toBe(401);
    expect(existsSync(worktree)).toBe(true);
  });
});
