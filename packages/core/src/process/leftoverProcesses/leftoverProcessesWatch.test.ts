import { describe, expect, it } from 'vitest';
import type { LeftoverProcessesFinding } from './leftoverProcessesFinding.js';
import { LeftoverProcessesWatch, LEFTOVER_PROCESSES_GRACE_MS } from './leftoverProcessesWatch.js';
import type { LeftoverProcess, LeftoverProcessLister } from './lsofLeftoverProcessLister.js';

const WORKTREE = '/worktrees/feat-x';
const closedChild = { id: 'child-1', name: 'worker', directory: WORKTREE, branch: 'feat/x', parentId: 'parent-1' };

function aWatch({ listed }: { listed: LeftoverProcess[] | undefined | 'throws' }) {
  const scheduled: Array<{ run: () => Promise<void>; delayMs: number }> = [];
  const listedWorktrees: string[] = [];
  const reports: Array<{ sessionId: string; finding: LeftoverProcessesFinding }> = [];
  const lister: LeftoverProcessLister = async ({ worktreePath }) => {
    listedWorktrees.push(worktreePath);
    if (listed === 'throws') throw new Error('lsof exploded');
    return listed;
  };
  const watch = new LeftoverProcessesWatch({
    lister,
    schedule: (run, delayMs) => { scheduled.push({ run, delayMs }); },
    report: (session, finding) => { reports.push({ sessionId: session.id, finding }); },
  });
  const elapseTheGrace = async () => { for (const { run } of scheduled.splice(0)) await run(); };
  return { watch, scheduled, listedWorktrees, reports, elapseTheGrace };
}

describe('the leftover processes watch on a closed session', () => {
  it('lists nothing before the grace delay is over', () => {
    const { watch, scheduled, listedWorktrees } = aWatch({ listed: [{ pid: 7, name: 'node' }] });

    watch.onSessionClosed(closedChild);

    expect(scheduled.map(({ delayMs }) => delayMs)).toEqual([LEFTOVER_PROCESSES_GRACE_MS]);
    expect(listedWorktrees).toEqual([]);
  });

  it('reports the count and the names of the processes left in the worktree once the grace is over', async () => {
    const { watch, reports, elapseTheGrace } = aWatch({ listed: [{ pid: 7, name: 'node' }, { pid: 8, name: 'node' }] });
    watch.onSessionClosed(closedChild);

    await elapseTheGrace();

    expect(reports).toEqual([{ sessionId: 'child-1', finding: { count: 2, names: ['node', 'node'], extraCount: 0 } }]);
  });

  it('looks in the worktree of the session', async () => {
    const { watch, listedWorktrees, elapseTheGrace } = aWatch({ listed: [] });
    watch.onSessionClosed(closedChild);

    await elapseTheGrace();

    expect(listedWorktrees).toEqual([WORKTREE]);
  });

  it('reports nothing when the worktree is clean', async () => {
    const { watch, reports, elapseTheGrace } = aWatch({ listed: [] });
    watch.onSessionClosed(closedChild);

    await elapseTheGrace();

    expect(reports).toEqual([]);
  });

  it('reports nothing when the listing is unavailable', async () => {
    const { watch, reports, elapseTheGrace } = aWatch({ listed: undefined });
    watch.onSessionClosed(closedChild);

    await elapseTheGrace();

    expect(reports).toEqual([]);
  });

  it('never throws when the listing fails', async () => {
    const { watch, reports, elapseTheGrace } = aWatch({ listed: 'throws' });
    watch.onSessionClosed(closedChild);

    await expect(elapseTheGrace()).resolves.toBeUndefined();
    expect(reports).toEqual([]);
  });

  it('never watches a session on the main checkout, which has no worktree of its own', async () => {
    const { watch, scheduled, listedWorktrees, reports, elapseTheGrace } = aWatch({ listed: [{ pid: 7, name: 'node' }] });

    watch.onSessionClosed({ ...closedChild, branch: undefined });
    await elapseTheGrace();

    expect(scheduled).toEqual([]);
    expect(listedWorktrees).toEqual([]);
    expect(reports).toEqual([]);
  });
});
