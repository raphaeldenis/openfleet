import { describe, expect, it } from 'vitest';
import type { ProcessWorkingDirectory } from './leftoverProcess.js';
import { LEFTOVER_LISTING_WAIT_AT_STOP_MS, LeftoverProcessesWatch, type ClosedSession } from './leftoverProcessesWatch.js';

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
  const tasks: Array<{ run: () => Promise<void>; delayMs: number; cancelled: boolean }> = [];
  const reportedSessionIds: string[] = [];
  const watch = new LeftoverProcessesWatch({
    takeSnapshot, daemonPid: DAEMON_PID,
    isClosureCurrent,
    worktreeRootsOf: async (session) => [session.directory],
    schedule: (run, delayMs) => { const task = { run, delayMs, cancelled: false }; tasks.push(task); return () => { task.cancelled = true; }; },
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

  it('serves the sessions still current and skips the one reopened meanwhile, with a single listing', async () => {
    const sessions = ['a', 'b', 'c'].map(aClosedSession);
    const machine = aMachineListedOnDemand(sessions.map((session, index) => nodeIn(10 + index, session)));
    const closedSessionIds = new Set(sessions.map(({ id }) => id));
    const { watch, dueTasks, reportedSessionIds } = aWatch({ ...machine, isClosureCurrent: (session) => closedSessionIds.has(session.id) });
    sessions.forEach((session) => watch.onSessionClosed(session));
    const allDone = Promise.all(dueTasks().map(({ run }) => run()));
    await flushMicrotasks();

    closedSessionIds.delete('b');
    machine.endTheOldestListing();
    await allDone;

    expect(machine.state.listingsStarted).toBe(1);
    expect(reportedSessionIds.sort()).toEqual(['a', 'c']);
  });
});

describe('a closure check that throws while the queued listing is being decided', () => {
  const aStoreThatFailsOnTheSecondCheckOf = (failingId: string) => {
    let checksOfTheFailingSession = 0;
    return (session: ClosedSession) => {
      if (session.id !== failingId) return true;
      checksOfTheFailingSession += 1;
      const isTheCheckOfTheQueuedListing = checksOfTheFailingSession > 1;
      if (isTheCheckOfTheQueuedListing) throw new Error('the session store is unreachable');
      return true;
    };
  };

  it('treats that session as stale and still lists and reports the sessions sharing the listing', async () => {
    const sessions = ['a', 'b'].map(aClosedSession);
    const machine = aMachineListedOnDemand(sessions.map((session, index) => nodeIn(10 + index, session)));
    const { watch, dueTasks, reportedSessionIds } = aWatch({ ...machine, isClosureCurrent: aStoreThatFailsOnTheSecondCheckOf('a') });
    sessions.forEach((session) => watch.onSessionClosed(session));

    const allDone = Promise.all(dueTasks().map(({ run }) => run()));
    await flushMicrotasks();
    machine.endTheOldestListing();

    await expect(allDone).resolves.toEqual([undefined, undefined]);
    expect(machine.state.listingsStarted).toBe(1);
    expect(reportedSessionIds).toEqual(['b']);
  });

  it('leaves the queue usable: a session due afterwards gets its own listing and its report', async () => {
    const sessions = ['a', 'b'].map(aClosedSession);
    const machine = aMachineListedOnDemand(sessions.map((session, index) => nodeIn(10 + index, session)));
    const { watch, dueTasks, reportedSessionIds } = aWatch({ ...machine, isClosureCurrent: aStoreThatFailsOnTheSecondCheckOf('a') });
    sessions.forEach((session) => watch.onSessionClosed(session));
    const [failingTask, afterwardsTask] = dueTasks();
    await failingTask!.run();
    await flushMicrotasks();

    const afterwardsDone = afterwardsTask!.run();
    await flushMicrotasks();
    machine.endTheOldestListing();
    await afterwardsDone;

    expect(machine.state.listingsStarted).toBe(1);
    expect(reportedSessionIds).toEqual(['b']);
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

  it('settles only once the listing running at that moment has ended, and reports nothing for it', async () => {
    const session = aClosedSession('a');
    const machine = aMachineListedOnDemand([nodeIn(10, session)]);
    const { watch, dueTasks, reportedSessionIds } = aWatch(machine);
    watch.onSessionClosed(session);
    const done = dueTasks()[0]!.run();
    await flushMicrotasks();
    let hasSettled = false;

    const stopped = Promise.resolve(watch.stop()).then(() => { hasSettled = true; });
    await flushMicrotasks();
    const hasSettledWhileTheListingRuns = hasSettled;
    machine.endTheOldestListing();
    await stopped;
    await done;

    expect(hasSettledWhileTheListingRuns).toBe(false);
    expect(hasSettled).toBe(true);
    expect(reportedSessionIds).toEqual([]);
  });

  it('gives up waiting for a listing that outlasts the wait at stop, which then reports nothing', async () => {
    const session = aClosedSession('a');
    const machine = aMachineListedOnDemand([nodeIn(10, session)]);
    const { watch, tasks, dueTasks, reportedSessionIds } = aWatch(machine);
    watch.onSessionClosed(session);
    const done = dueTasks()[0]!.run();
    await flushMicrotasks();
    let hasSettled = false;

    const stopped = Promise.resolve(watch.stop()).then(() => { hasSettled = true; });
    await flushMicrotasks();
    const waitAtStop = tasks.find(({ delayMs }) => delayMs === LEFTOVER_LISTING_WAIT_AT_STOP_MS);
    const hasSettledBeforeTheWaitEnds = hasSettled;
    await waitAtStop?.run();
    await stopped;
    const stillRunningListings = machine.state.listingsRunning;
    machine.endTheOldestListing();
    await done;

    expect(waitAtStop).toBeDefined();
    expect(hasSettledBeforeTheWaitEnds).toBe(false);
    expect(stillRunningListings).toBe(1);
    expect(reportedSessionIds).toEqual([]);
  });

  it('cancels its wait when the listing ends first', async () => {
    const session = aClosedSession('a');
    const machine = aMachineListedOnDemand([nodeIn(10, session)]);
    const { watch, tasks, dueTasks } = aWatch(machine);
    watch.onSessionClosed(session);
    const done = dueTasks()[0]!.run();
    await flushMicrotasks();

    const stopped = watch.stop();
    machine.endTheOldestListing();
    await stopped;
    await done;

    const waitAtStop = tasks.find(({ delayMs }) => delayMs === LEFTOVER_LISTING_WAIT_AT_STOP_MS);
    expect(waitAtStop?.cancelled).toBe(true);
  });

  it('settles at once when no listing is running', async () => {
    const { watch } = aWatch(aMachineListedOnDemand([]));

    await expect(Promise.resolve(watch.stop())).resolves.toBeUndefined();
  });

  it('starts nothing for a session closed after the stop', () => {
    const machine = aMachineListedOnDemand([]);
    const { watch, tasks } = aWatch(machine);

    watch.stop();
    watch.onSessionClosed(aClosedSession('a'));

    expect(tasks).toEqual([]);
  });
});
