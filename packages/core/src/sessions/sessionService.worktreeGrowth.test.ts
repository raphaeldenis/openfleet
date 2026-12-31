import { existsSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { OpenFleetError } from '@openfleet/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.js';
import { EventBus } from '../events/eventBus.js';
import { makeRepo } from '../git/testRepo.js';
import { FakeHarness } from '../harness/fakeHarness.js';
import { ProjectRepository } from '../projects/projectRepository.js';
import { createTempDirTracker } from '../tempDirTracker.js';
import type { WorktreeGcRecord } from '../worktrees/worktreeGcStateRepository.js';
import { WorktreeGrowthGuard } from '../worktrees/worktreeGrowthGuard.js';
import { SessionService } from './sessionService.js';

const tempDirs = createTempDirTracker();
const repositoriesToRemove: string[] = [];
afterEach(() => {
  tempDirs.removeAll();
  repositoriesToRemove.splice(0).forEach((repository) => rmSync(repository, { recursive: true, force: true }));
});

const PROJECT_ID = 'project-1';
const LIMIT = 2;
const SPEC = { name: 'worker', emoji: '🤖', harness: 'fake', projectId: PROJECT_ID } as const;
const failureOf = (promise: Promise<unknown>) => promise.then(() => undefined, (error: unknown) => error as OpenFleetError);

function bootDaemon({ isRemovalOn }: { isRemovalOn: boolean }) {
  const db = openDatabase(':memory:');
  const projects = new ProjectRepository(db);
  projects.insert({ id: PROJECT_ID, name: 'Fleet', docsFolderPath: null, createdAt: 'now' });
  if (isRemovalOn) projects.update(PROJECT_ID, { worktreeAutoRemoval: true });
  const growth = { removableCount: 0 };
  const worktreeGrowth = new WorktreeGrowthGuard({
    state: { listOfRepository: () => Array.from({ length: growth.removableCount }, (_, index) => ({ decision: 'removable', worktreePath: `/worktree-${index}` }) as WorktreeGcRecord) },
    projects, heal: async () => {}, repositoryRootOf: async (directory) => directory, limit: LIMIT, announce: () => {}, creatingProjectOf: async () => PROJECT_ID,
    listedWorktreePathsOf: async () => Array.from({ length: growth.removableCount }, (_, index) => `/worktree-${index}`),
  });
  const harness = new FakeHarness();
  const worktreesRoot = join(tempDirs.make('of-growth-wt-'), 'worktrees');
  const service = new SessionService({ db, bus: new EventBus(), harnesses: [harness], baseUrl: 'http://127.0.0.1:0', worktreesRoot, worktreeGrowth, resumeTimeoutMs: 50 });
  const repoPath = makeRepo();
  repositoriesToRemove.push(repoPath);
  return { service, harness, growth, worktreesRoot, repoPath };
}

describe('the growth guard on a session created in a new worktree', () => {
  it('refuses at the limit for a project whose removal is on: no worktree, no root folder, no session row, nothing launched', async () => {
    const { service, harness, growth, worktreesRoot, repoPath } = bootDaemon({ isRemovalOn: true });
    growth.removableCount = LIMIT;

    const failure = await failureOf(service.createInWorktree({ ...SPEC, directory: repoPath, repoPath, branchName: 'task/refused' }));

    expect(failure?.code).toBe('worktree_growth_limit');
    expect(existsSync(worktreesRoot)).toBe(false);
    expect(service.list()).toEqual([]);
    expect(harness.launches).toEqual([]);
  });

  it('creates the session at the limit for a project whose removal is off and carries the growthWarning without storing it', async () => {
    const { service, growth, repoPath } = bootDaemon({ isRemovalOn: false });
    growth.removableCount = LIMIT;

    const session = await service.createInWorktree({ ...SPEC, directory: repoPath, repoPath, branchName: 'task/warned' });

    expect(session.growthWarning).toEqual({ removableCount: LIMIT, limit: LIMIT, repo: basename(repoPath) });
    expect(service.get(session.id)).not.toHaveProperty('growthWarning');
  });

  it('adds no growthWarning below the limit', async () => {
    const { service, growth, repoPath } = bootDaemon({ isRemovalOn: false });
    growth.removableCount = LIMIT - 1;

    const session = await service.createInWorktree({ ...SPEC, directory: repoPath, repoPath, branchName: 'task/below' });

    expect(session).not.toHaveProperty('growthWarning');
  });

  it('does not judge a session created in an existing directory, nor the reopening of a closed one', async () => {
    const { service, growth, repoPath } = bootDaemon({ isRemovalOn: true });
    growth.removableCount = LIMIT;

    const session = await service.create({ ...SPEC, directory: repoPath });
    await service.close(session.id);
    const reopened = await service.reopen(session.id);

    expect(reopened.id).toBe(session.id);
  });
});
