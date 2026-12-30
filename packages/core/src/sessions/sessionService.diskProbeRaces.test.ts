import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.js';
import { DiskGuard, GIB } from '../diskGuard/diskGuard.js';
import { EventBus } from '../events/eventBus.js';
import { makeRepo } from '../git/testRepo.js';
import { FakeHarness } from '../harness/fakeHarness.js';
import { ChildAutoRestarter } from '../managers/childAutoRestarter.js';
import { GLOBAL_CHILDREN_CAP } from '../managers/managerView.js';
import { createTempDirTracker } from '../tempDirTracker.js';
import { SessionService } from './sessionService.js';

const tempDirs = createTempDirTracker();
const repositoriesToRemove: string[] = [];
afterEach(() => {
  tempDirs.removeAll();
  repositoriesToRemove.splice(0).forEach((repository) => rmSync(repository, { recursive: true, force: true }));
});

/** A disk probe that answers only when the test says so, which opens the window between a check and its launch. */
function heldProbe() {
  const waiting: Array<() => void> = [];
  let isHolding = false;
  let freeGiB = 100;
  return {
    probe: () => (isHolding ? new Promise<number>((resolve) => waiting.push(() => resolve(freeGiB * GIB))) : freeGiB * GIB),
    hold: () => { isHolding = true; },
    fill: () => { freeGiB = 1; },
    /** Waits for a call to be held, then answers every held call. */
    answer: async () => {
      await new Promise((resolve) => setImmediate(resolve));
      expect(waiting.length).toBeGreaterThan(0);
      waiting.splice(0).forEach((resolve) => resolve());
      await new Promise((resolve) => setImmediate(resolve));
    },
    /** Answers the oldest held call only. */
    answerOldest: async () => {
      await new Promise((resolve) => setImmediate(resolve));
      expect(waiting.length).toBeGreaterThan(0);
      waiting.shift()!();
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

function bootDaemon({ db = openDatabase(':memory:'), bus = new EventBus() } = {}) {
  const disk = heldProbe();
  const harness = new FakeHarness();
  const diskGuard = new DiskGuard({ probe: disk.probe, thresholds: { minFreeGiB: 20, rearmFreeGiB: 25 }, watchedPaths: ['/home'], onLow: () => {} });
  const worktreesRoot = join(tempDirs.make('of-disk-race-wt-'), 'worktrees');
  const service = new SessionService({ db, bus, harnesses: [harness], baseUrl: 'http://127.0.0.1:0', worktreesRoot, diskGuard });
  return { db, bus, disk, harness, service, worktreesRoot };
}

const spawn = (service: SessionService, name: string, extra: { parentId?: string; role?: string } = {}) =>
  service.create({ directory: tempDirs.make('of-disk-race-'), name, harness: 'fake', emoji: '🤖', ...extra });

const outcomesOf = async (promises: Array<Promise<unknown>>) => (await Promise.allSettled(promises)).map((result) => result.status);

describe('calls that overlap while the disk is being measured', () => {
  it('refuses one of two spawns made one below the children cap', async () => {
    const { service, disk, harness } = bootDaemon();
    const parent = await spawn(service, 'lead');
    for (let child = 1; child < GLOBAL_CHILDREN_CAP; child++) await spawn(service, `child ${child}`, { parentId: parent.id });
    const launchesBefore = harness.launches.length;

    disk.hold();
    const spawns = outcomesOf([spawn(service, 'one more', { parentId: parent.id }), spawn(service, 'and another', { parentId: parent.id })]);
    await disk.answer();

    expect(await spawns).toEqual(['fulfilled', 'rejected']);
    expect(harness.launches).toHaveLength(launchesBefore + 1);
  });

  it('launches once for two reopens of the same session', async () => {
    const { service, disk, harness } = bootDaemon();
    const session = await spawn(service, 'worker');
    harness.handles[0]!.emitExit(0);

    disk.hold();
    const reopens = outcomesOf([service.reopen(session.id), service.reopen(session.id)]);
    await disk.answer();

    expect(await reopens).toEqual(['fulfilled', 'rejected']);
    expect(harness.launches).toHaveLength(2);
  });

  it('ends closed when the user closes a session whose reopen is still measuring', async () => {
    const { service, disk, harness } = bootDaemon();
    const session = await spawn(service, 'worker');
    harness.handles[0]!.emitExit(0);

    disk.hold();
    const reopened = service.reopen(session.id);
    const closed = service.close(session.id);
    await disk.answer();
    await Promise.all([reopened, closed]);

    expect(service.get(session.id)!.state).toBe('closed');
    expect(harness.handles[1]!.killed).toBe(true);
  });

  it('still closes after the second of two reopens when the first one failed to launch and the close came between', async () => {
    const { service, disk, harness } = bootDaemon();
    const session = await spawn(service, 'worker');
    harness.handles[0]!.emitExit(0);
    const launch = harness.start.bind(harness);
    harness.start = () => { harness.start = launch; throw new Error('injected launch failure'); };

    disk.hold();
    const reopens = outcomesOf([service.reopen(session.id), service.reopen(session.id)]);
    await disk.answerOldest();
    const closed = service.close(session.id);
    await disk.answer();
    await closed;

    expect(await reopens).toEqual(['rejected', 'fulfilled']);
    expect(service.get(session.id)!.state).toBe('closed');
    expect(harness.handles.at(-1)!.killed).toBe(true);
  });

  it('leaves no restart pending and tells the manager when the restart cannot be counted', async () => {
    const { db, bus, service, harness } = bootDaemon();
    let fireRestart = () => {};
    new ChildAutoRestarter({
      bus, sessions: service, clock: () => 0,
      managers: { get: () => ({ childAutoRestart: true }) as never },
      ledger: { record: () => { throw new Error('injected ledger failure'); }, remove: () => {}, countSince: () => 0 },
      schedule: (callback) => { fireRestart = callback; return () => {}; },
    });
    const manager = await spawn(service, 'lead', { role: 'manager' });
    const child = await spawn(service, 'worker', { parentId: manager.id });
    harness.handles[1]!.emitData('ready');
    harness.handles[1]!.emitExit(1);

    fireRestart();
    await new Promise((resolve) => setImmediate(resolve));

    expect(service.get(child.id)!.restartPending).toBeFalsy();
    const toldToTheManager = db.prepare('SELECT body FROM message_queue WHERE session_id = ?').all(manager.id) as Array<{ body: string }>;
    expect(toldToTheManager.filter(({ body }) => body.includes('could not be restarted'))).toHaveLength(1);
    expect(harness.launches).toHaveLength(2);
  });

  it('does not relaunch at boot a session the user closes during the measurement', async () => {
    const first = bootDaemon();
    const session = await spawn(first.service, 'worker');
    await first.service.closeAll();
    const second = bootDaemon({ db: first.db });

    second.disk.hold();
    const resume = second.service.resumeAll();
    await second.disk.answer();
    await second.service.close(session.id);
    await second.disk.answer();
    await resume;

    expect(second.harness.launches).toEqual([]);
    expect(second.service.get(session.id)!.state).toBe('closed');
  });

  it('launches nothing for a spawn that a shutdown overtakes', async () => {
    const { service, disk, harness } = bootDaemon();

    disk.hold();
    const spawned = outcomesOf([spawn(service, 'worker')]);
    await service.closeAll();
    await disk.answer();

    expect(await spawned).toEqual(['rejected']);
    expect(harness.launches).toEqual([]);
  });

  it('launches nothing at boot once a shutdown starts during the measurement', async () => {
    const first = bootDaemon();
    await spawn(first.service, 'worker');
    await first.service.closeAll();
    const second = bootDaemon({ db: first.db });

    second.disk.hold();
    const resume = second.service.resumeAll();
    await second.disk.answer();
    await second.service.closeAll();
    await second.disk.answer();
    await resume;

    expect(second.harness.launches).toEqual([]);
    const third = bootDaemon({ db: first.db });
    await third.service.resumeAll();
    expect(third.harness.launches).toHaveLength(1);
  });

  it('asks for no further measurement at boot once a shutdown starts during the first one', async () => {
    const first = bootDaemon();
    await spawn(first.service, 'worker');
    await first.service.closeAll();
    const second = bootDaemon({ db: first.db });

    second.disk.hold();
    let hasResumeEnded = false;
    void second.service.resumeAll().then(() => { hasResumeEnded = true; });
    await second.service.closeAll();
    await second.disk.answer();

    expect(hasResumeEnded).toBe(true);
  });

  it('leaves a session the next boot still resumes when a shutdown overtakes its reopen', async () => {
    const first = bootDaemon();
    const session = await spawn(first.service, 'worker');
    await first.service.closeAll();
    const second = bootDaemon({ db: first.db });

    second.disk.hold();
    const reopened = outcomesOf([second.service.reopen(session.id)]);
    await second.service.closeAll();
    await second.disk.answer();
    await reopened;

    const third = bootDaemon({ db: first.db });
    await third.service.resumeAll();
    expect(third.harness.launches).toHaveLength(1);
  });

  it('launches nothing for a reopen that a shutdown overtakes', async () => {
    const { service, disk, harness } = bootDaemon();
    const session = await spawn(service, 'worker');
    harness.handles[0]!.emitExit(0);

    disk.hold();
    const reopened = outcomesOf([service.reopen(session.id)]);
    await service.closeAll();
    await disk.answer();

    expect(await reopened).toEqual(['rejected']);
    expect(harness.launches).toHaveLength(1);
  });

  it('creates no worktree for a spawn that a shutdown overtakes', async () => {
    const { service, disk, worktreesRoot } = bootDaemon();
    const repoPath = makeRepo();
    repositoriesToRemove.push(repoPath);

    disk.hold();
    const spawned = outcomesOf([service.createInWorktree({ directory: repoPath, repoPath, branchName: 'task/late', name: 'worker', harness: 'fake', emoji: '🤖' })]);
    await service.closeAll();
    await disk.answer();

    expect(await spawned).toEqual(['rejected']);
    expect(existsSync(worktreesRoot)).toBe(false);
  });

  it('does not restart a crashed child that is closed during the measurement, and counts no restart', async () => {
    const { bus, service, disk, harness } = bootDaemon();
    const restarts = new Set<number>();
    let fireRestart = () => {};
    new ChildAutoRestarter({
      bus, sessions: service, clock: () => 0,
      managers: { get: () => ({ childAutoRestart: true }) as never },
      ledger: { record: () => { restarts.add(1); return 1; }, remove: (id) => { restarts.delete(id); }, countSince: () => restarts.size },
      schedule: (callback) => { fireRestart = callback; return () => {}; },
    });
    const manager = await spawn(service, 'lead', { role: 'manager' });
    const child = await spawn(service, 'worker', { parentId: manager.id });
    harness.handles[1]!.emitData('ready');
    harness.handles[1]!.emitExit(1);

    disk.hold();
    fireRestart();
    const closed = service.close(child.id);
    await disk.answer();
    await closed;

    expect(harness.launches).toHaveLength(2);
    expect(restarts.size).toBe(0);
  });

  it('says nothing to the manager when a child closed during the measurement meets a full disk', async () => {
    const { db, bus, service, disk, harness } = bootDaemon();
    const restarts = new Set<number>();
    let fireRestart = () => {};
    new ChildAutoRestarter({
      bus, sessions: service, clock: () => 0,
      managers: { get: () => ({ childAutoRestart: true }) as never },
      ledger: { record: () => { restarts.add(1); return 1; }, remove: (id) => { restarts.delete(id); }, countSince: () => restarts.size },
      schedule: (callback) => { fireRestart = callback; return () => {}; },
    });
    const manager = await spawn(service, 'lead', { role: 'manager' });
    const child = await spawn(service, 'worker', { parentId: manager.id });
    harness.handles[1]!.emitData('ready');
    harness.handles[1]!.emitExit(1);

    disk.fill();
    disk.hold();
    fireRestart();
    const closed = service.close(child.id);
    await disk.answer();
    await closed;

    const toldToTheManager = db.prepare('SELECT body FROM message_queue WHERE session_id = ?').all(manager.id) as Array<{ body: string }>;
    expect(toldToTheManager.filter(({ body }) => body.includes('could not be restarted'))).toEqual([]);
    expect(restarts.size).toBe(0);
  });
});
