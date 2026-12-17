import { describe, expect, it } from 'vitest';
import type { ProcessWorkingDirectory } from './leftoverProcess.js';
import { LeftoverProcessesWatch, type ClosedSession } from './leftoverProcessesWatch.js';

const DAEMON_PID = 1;
const CLOSED_AT = '2026-12-17T10:00:00.000Z';
const aClosedSession = (id: string): ClosedSession => ({ id, directory: `/worktrees/${id}`, branch: `feat/${id}`, closedAt: CLOSED_AT });
const nodeIn = (pid: number, session: ClosedSession): ProcessWorkingDirectory => ({ pid, name: 'node', directory: session.directory });

/** A machine whose listing ends only when the test says so, and that notes how many listings run at once. */
function aMachineListedOnDemand(processes: ProcessWorkingDirectory[]) {
  const pendingListings: Array<() => void> = [];
  const state = { listingsStarted: 0, listingsRunning: 0, mostListingsAtOnce: 0 };
  const takeSnapshot = () => new Promise<ProcessWorkingDirectory[]>((resolve) => {
    state.listingsStarted += 1;
    state.listingsRunning += 1;
    state.mostListingsAtOnce = Math.max(state.mostListingsAtOnce, state.listingsRunning);
    pendingListings.push(() => { state.listingsRunning -= 1; resolve(processes); });
  });
  const endTheOldestListing = () => pendingListings.shift()?.();
  return { takeSnapshot, state, endTheOldestListing };
}

function aWatch({ takeSnapshot, isClosureCurrent = () => true }: { takeSnapshot: () => Promise<ProcessWorkingDirectory[]>; isClosureCurrent?: (session: ClosedSession) => boolean }) {
  const tasks: Array<{ run: () => Promise<void>; cancelled: boolean }> = [];
  const reportedSessionIds: string[] = [];
  const watch = new LeftoverProcessesWatch({
    takeSnapshot, daemonPid: DAEMON_PID,
    isClosureCurrent,
    worktreeRootsOf: async (session) => [session.directory],
    schedule: (run) => { const task = { run, cancelled: false }; tasks.push(task); return () => { task.cancelled = true; }; },
    report: (session) => { reportedSessionIds.push(session.id); },
  });
  const dueTasks = () => tasks.filter((task) => !task.cancelled);
  return { watch, tasks, dueTasks, reportedSessionIds };
}

const flushMicrotasks = async () => { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve(); };

describe('the listings of the leftover processes watch', () => {
  it('serves every session due together with one listing of the machine', async () => {
    const sessions = ['a', 'b', 'c'].map(aClosedSession);
    const machine = aMachineListedOnDemand(sessions.map((session, index) => nodeIn(10 + index, session)));
    const { watch, dueTasks, reportedSessionIds } = aWatch(machine);
    sessions.forEach((session) => watch.onSessionClosed(session));

    const allDone = Promise.all(dueTasks().map(({ run }) => run()));
    await flushMicrotasks();
    machine.endTheOldestListing();
    await allDone;

    expect(machine.state.listingsStarted).toBe(1);
    expect(reportedSessionIds.sort()).toEqual(['a', 'b', 'c']);
  });

  it('never runs two listings at once: a session due while one runs waits for the next, which serves all those who waited', async () => {
    const sessions = ['a', 'b', 'c'].map(aClosedSession);
    const machine = aMachineListedOnDemand(sessions.map((session, index) => nodeIn(10 + index, session)));
    const { watch, dueTasks, reportedSessionIds } = aWatch(machine);
    sessions.forEach((session) => watch.onSessionClosed(session));
    const [first, second, third] = dueTasks();

    const firstDone = first!.run();
    await flushMicrotasks();
    const laterDone = Promise.all([second!.run(), third!.run()]);
    await flushMicrotasks();
    expect(machine.state.listingsStarted).toBe(1);
    machine.endTheOldestListing();
    await firstDone;
    await flushMicrotasks();
    machine.endTheOldestListing();
    await laterDone;

    expect(machine.state.listingsStarted).toBe(2);
    expect(machine.state.mostListingsAtOnce).toBe(1);
    expect(reportedSessionIds.sort()).toEqual(['a', 'b', 'c']);
  });
});

describe('a listing that waits its turn', () => {
  it('is not started when the watch is stopped meanwhile: one listing in all, and no report', async () => {
    const [scanned, queued] = ['a', 'b'].map(aClosedSession) as [ClosedSession, ClosedSession];
    const machine = aMachineListedOnDemand([nodeIn(10, scanned), nodeIn(11, queued)]);
    const { watch, dueTasks, reportedSessionIds } = aWatch(machine);
    watch.onSessionClosed(scanned);
    watch.onSessionClosed(queued);
    const [scannedTask, queuedTask] = dueTasks();
    const scannedDone = scannedTask!.run();
    await flushMicrotasks();
    const queuedDone = queuedTask!.run();
    await flushMicrotasks();

    watch.stop();
    machine.endTheOldestListing();
    await Promise.all([scannedDone, queuedDone]);
    await flushMicrotasks();

    expect(machine.state.listingsStarted).toBe(1);
    expect(reportedSessionIds).toEqual([]);
  });

  it('is not started when every session waiting for it was reopened or deleted meanwhile', async () => {
    const [scanned, queued] = ['a', 'b'].map(aClosedSession) as [ClosedSession, ClosedSession];
    const machine = aMachineListedOnDemand([nodeIn(10, scanned), nodeIn(11, queued)]);
    const closedSessionIds = new Set([scanned.id, queued.id]);
    const { watch, dueTasks, reportedSessionIds } = aWatch({ ...machine, isClosureCurrent: (session) => closedSessionIds.has(session.id) });
    watch.onSessionClosed(scanned);
    watch.onSessionClosed(queued);
    const [scannedTask, queuedTask] = dueTasks();
    const scannedDone = scannedTask!.run();
    await flushMicrotasks();
    const queuedDone = queuedTask!.run();
    await flushMicrotasks();

    closedSessionIds.delete(queued.id);
    machine.endTheOldestListing();
    await Promise.all([scannedDone, queuedDone]);
    await flushMicrotasks();

    expect(machine.state.listingsStarted).toBe(1);
    expect(reportedSessionIds).toEqual(['a']);
  });
});

describe('stopping the leftover processes watch', () => {
  it('cancels the sessions still waiting for their grace', () => {
    const machine = aMachineListedOnDemand([]);
    const { watch, tasks } = aWatch(machine);
    watch.onSessionClosed(aClosedSession('a'));
    watch.onSessionClosed(aClosedSession('b'));

    watch.stop();

    expect(tasks.map(({ cancelled }) => cancelled)).toEqual([true, true]);
  });

  it('reports nothing for a listing that ends after the stop', async () => {
    const session = aClosedSession('a');
    const machine = aMachineListedOnDemand([nodeIn(10, session)]);
    const { watch, dueTasks, reportedSessionIds } = aWatch(machine);
    watch.onSessionClosed(session);
    const done = dueTasks()[0]!.run();
    await flushMicrotasks();

    watch.stop();
    machine.endTheOldestListing();
    await done;

    expect(reportedSessionIds).toEqual([]);
  });

  it('starts nothing for a session closed after the stop', () => {
    const machine = aMachineListedOnDemand([]);
    const { watch, tasks } = aWatch(machine);

    watch.stop();
    watch.onSessionClosed(aClosedSession('a'));

    expect(tasks).toEqual([]);
  });
});
