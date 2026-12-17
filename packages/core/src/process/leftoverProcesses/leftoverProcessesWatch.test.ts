import { describe, expect, it } from 'vitest';
import type { ProcessWorkingDirectory } from './leftoverProcess.js';
import type { LeftoverProcessesFinding } from './leftoverProcessesFinding.js';
import { LeftoverProcessesWatch, LEFTOVER_PROCESSES_GRACE_MS } from './leftoverProcessesWatch.js';

const WORKTREE = '/worktrees/feat-x';
const DAEMON_PID = 1;
const FIRST_PID = 7;
const SECOND_PID = 8;
const FIRST_CLOSE = '2026-12-17T10:00:00.000Z';
const SECOND_CLOSE = '2026-12-17T10:05:00.000Z';
const closedChild = { id: 'child-1', directory: WORKTREE, branch: 'feat/x', parentId: 'parent-1', closedAt: FIRST_CLOSE };
const nodeInWorktree = (pid: number): ProcessWorkingDirectory => ({ pid, name: 'node', directory: WORKTREE });

function aWatch({ snapshot }: { snapshot: ProcessWorkingDirectory[] | undefined | 'throws' }) {
  const scheduled: Array<{ run: () => Promise<void>; delayMs: number }> = [];
  const snapshotsTaken: number[] = [];
  const reports: Array<{ sessionId: string; finding: LeftoverProcessesFinding }> = [];
  // The close the session is in now; `undefined` while it is open or once it is deleted.
  const sessionStore: { currentClosedAt: string | undefined; whenSnapshotIsTaken: () => void } = { currentClosedAt: FIRST_CLOSE, whenSnapshotIsTaken: () => {} };
  const watch = new LeftoverProcessesWatch({
    takeSnapshot: async () => {
      snapshotsTaken.push(snapshotsTaken.length);
      sessionStore.whenSnapshotIsTaken();
      if (snapshot === 'throws') throw new Error('lsof exploded');
      return snapshot;
    },
    isClosureCurrent: (session) => sessionStore.currentClosedAt === session.closedAt,
    daemonPid: DAEMON_PID,
    worktreeRootsOf: async (session) => [session.directory],
    schedule: (run, delayMs) => { scheduled.push({ run, delayMs }); return () => {}; },
    report: (session, finding) => { reports.push({ sessionId: session.id, finding }); },
  });
  const elapseTheGrace = async () => { for (const { run } of scheduled.splice(0)) await run(); };
  return { watch, scheduled, snapshotsTaken, reports, elapseTheGrace, sessionStore };
}

describe('the leftover processes watch on a closed session', () => {
  it('looks at nothing before the grace delay is over', () => {
    const { watch, scheduled, snapshotsTaken } = aWatch({ snapshot: [nodeInWorktree(FIRST_PID)] });

    watch.onSessionClosed(closedChild);

    expect(scheduled.map(({ delayMs }) => delayMs)).toEqual([LEFTOVER_PROCESSES_GRACE_MS]);
    expect(snapshotsTaken).toEqual([]);
  });

  it('reports the count and the names of the processes left in the worktree once the grace is over', async () => {
    const { watch, reports, elapseTheGrace } = aWatch({ snapshot: [nodeInWorktree(FIRST_PID), nodeInWorktree(SECOND_PID)] });
    watch.onSessionClosed(closedChild);

    await elapseTheGrace();

    expect(reports).toEqual([{ sessionId: 'child-1', finding: { count: 2, names: ['node', 'node'], extraCount: 0 } }]);
  });

  it('counts a process once when the machine reports it under several directories of the worktree', async () => {
    const { watch, reports, elapseTheGrace } = aWatch({ snapshot: [nodeInWorktree(FIRST_PID), { ...nodeInWorktree(FIRST_PID), directory: `${WORKTREE}/sub` }] });
    watch.onSessionClosed(closedChild);

    await elapseTheGrace();

    expect(reports[0]?.finding.count).toBe(1);
  });

  it('does not count a process of another directory, nor the daemon itself', async () => {
    const { watch, reports, elapseTheGrace } = aWatch({ snapshot: [{ pid: SECOND_PID, name: 'node', directory: '/worktrees/other' }, nodeInWorktree(DAEMON_PID)] });
    watch.onSessionClosed(closedChild);

    await elapseTheGrace();

    expect(reports).toEqual([]);
  });

  it('reports nothing when the listing is unavailable', async () => {
    const { watch, reports, elapseTheGrace } = aWatch({ snapshot: undefined });
    watch.onSessionClosed(closedChild);

    await elapseTheGrace();

    expect(reports).toEqual([]);
  });

  it('never throws when the listing fails', async () => {
    const { watch, reports, elapseTheGrace } = aWatch({ snapshot: 'throws' });
    watch.onSessionClosed(closedChild);

    await expect(elapseTheGrace()).resolves.toBeUndefined();
    expect(reports).toEqual([]);
  });

  it('reports once, on the final state, when the session is closed, reopened and closed again', async () => {
    const { watch, reports, elapseTheGrace, sessionStore, snapshotsTaken } = aWatch({ snapshot: [nodeInWorktree(FIRST_PID)] });
    watch.onSessionClosed(closedChild);
    sessionStore.currentClosedAt = undefined;
    sessionStore.currentClosedAt = SECOND_CLOSE;
    watch.onSessionClosed({ ...closedChild, closedAt: SECOND_CLOSE });

    await elapseTheGrace();

    expect(reports.map(({ sessionId }) => sessionId)).toEqual(['child-1']);
    expect(snapshotsTaken).toHaveLength(1);
  });

  it('reports nothing for a session reopened during the grace', async () => {
    const { watch, reports, elapseTheGrace, sessionStore, snapshotsTaken } = aWatch({ snapshot: [nodeInWorktree(FIRST_PID)] });
    watch.onSessionClosed(closedChild);
    sessionStore.currentClosedAt = undefined;

    await elapseTheGrace();

    expect(snapshotsTaken).toEqual([]);
    expect(reports).toEqual([]);
  });

  it('reports nothing for a session deleted or reopened while the machine was being listed', async () => {
    const { watch, reports, elapseTheGrace, sessionStore } = aWatch({ snapshot: [nodeInWorktree(FIRST_PID)] });
    sessionStore.whenSnapshotIsTaken = () => { sessionStore.currentClosedAt = undefined; };
    watch.onSessionClosed(closedChild);

    await elapseTheGrace();

    expect(reports).toEqual([]);
  });

  it('never watches a session on the main checkout, which has no worktree of its own', async () => {
    const { watch, scheduled, snapshotsTaken, reports, elapseTheGrace } = aWatch({ snapshot: [nodeInWorktree(FIRST_PID)] });

    watch.onSessionClosed({ ...closedChild, branch: undefined });
    await elapseTheGrace();

    expect(scheduled).toEqual([]);
    expect(snapshotsTaken).toEqual([]);
    expect(reports).toEqual([]);
  });
});
