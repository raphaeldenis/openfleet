import { realpathSync } from 'node:fs';
import { basename } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeRepo } from '../git/testRepo.js';
import { createWorktree } from '../git/worktrees.js';
import { recentLogLines } from '../logger.js';
import { startTriggerWorld, type TriggerWorld } from '../triggers/triggerWorld.testkit.js';
import { WorktreeGcStateRepository } from './worktreeGcStateRepository.js';

let world: TriggerWorld | undefined;
afterEach(async () => { await world?.close(); world = undefined; });

/** A repository holding one worktree the last removal pass judged removable. */
async function aRepositoryWithOneRemovableWorktree({ db, worktreesRoot }: { db: TriggerWorld['db']; worktreesRoot: string }): Promise<string> {
  const repoPath = realpathSync(makeRepo());
  const { path, branch } = await createWorktree({ repoPath, branchName: 'feat-merged', worktreesRoot });
  new WorktreeGcStateRepository(db).save({ worktreePath: realpathSync(path), repoPath, branch, githubRepository: '', decision: 'removable', reason: 'merged', decidedAt: '2026-12-30T10:00:00.000Z' });
  return repoPath;
}

describe('a daemon whose worktree growth limit is reached', () => {
  it('announces one frame per crossing, with the two counts and the repository name only, beside the log and activity lines', async () => {
    world = await startTriggerWorld({ configJson: { worktreeGrowth: { maxRemovable: 1 } } });
    const repoPath = await aRepositoryWithOneRemovableWorktree({ db: world.db, worktreesRoot: world.config.worktreesRoot });
    const socket = await world.openSocket();

    await world.createSession('First', { repoPath, branchName: 'feat-first' });
    await world.createSession('Second', { repoPath, branchName: 'feat-second' });
    await vi.waitFor(() => expect(socket.framesOfType('session.created')).toHaveLength(2));

    const repo = basename(repoPath);
    expect(socket.framesOfType('notification.trigger')).toEqual([{ type: 'notification.trigger', category: 'worktreeGrowth', removableCount: 1, limit: 1, repo }]);
    expect(recentLogLines().filter((line) => line.includes(`worktree-gc growth removable=1 limit=1 repo=${repo}`))).toHaveLength(1);
    expect(world.db.prepare("SELECT detail FROM activity_log WHERE action = 'worktree.gc' AND detail LIKE 'worktree-gc growth%'").all()).toEqual([{ detail: 'worktree-gc growth removable=1 limit=1' }]);
  });
});
