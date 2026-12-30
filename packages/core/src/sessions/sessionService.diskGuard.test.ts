import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { OpenFleetError } from '@openfleet/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.js';
import { DiskGuard, GIB, type DiskLowAlert } from '../diskGuard/diskGuard.js';
import { EventBus } from '../events/eventBus.js';
import { makeRepo } from '../git/testRepo.js';
import { FakeHarness } from '../harness/fakeHarness.js';
import { createTempDirTracker } from '../tempDirTracker.js';
import { SessionService } from './sessionService.js';

const tempDirs = createTempDirTracker();
const repositoriesToRemove: string[] = [];
afterEach(() => {
  tempDirs.removeAll();
  repositoriesToRemove.splice(0).forEach((repository) => rmSync(repository, { recursive: true, force: true }));
});

const aRepository = () => { const repository = makeRepo(); repositoriesToRemove.push(repository); return repository; };
const SPEC = { name: 'worker', emoji: '🤖', harness: 'fake' } as const;

/** A daemon boot over `db`: the guard reads the free space from `disk.freeGiB`. */
function bootDaemon({ db = openDatabase(':memory:'), disk }: { db?: ReturnType<typeof openDatabase>; disk: { freeGiB: number } }) {
  const harness = new FakeHarness();
  const alerts: DiskLowAlert[] = [];
  const diskGuard = new DiskGuard({ probe: () => disk.freeGiB * GIB, thresholds: { minFreeGiB: 20, rearmFreeGiB: 25 }, watchedPaths: ['/home'], onLow: (alert) => alerts.push(alert) });
  const worktreesRoot = join(tempDirs.make('of-disk-guard-wt-'), 'worktrees');
  const service = new SessionService({ db, bus: new EventBus(), harnesses: [harness], baseUrl: 'http://127.0.0.1:0', worktreesRoot, diskGuard, resumeTimeoutMs: 50 });
  return { db, harness, service, alerts, worktreesRoot };
}

const failureOf = (promise: Promise<unknown>) => promise.then(() => undefined, (error: unknown) => error as OpenFleetError);

describe('the disk guard on session creation', () => {
  it('refuses a session under the threshold: disk_space_low, no session row, nothing launched, one alert', async () => {
    const { service, harness, alerts } = bootDaemon({ disk: { freeGiB: 19.9 } });

    const failure = await failureOf(service.create({ ...SPEC, directory: tempDirs.make('of-disk-guard-dir-') }));

    expect(failure?.code).toBe('disk_space_low');
    expect(service.list()).toEqual([]);
    expect(harness.launches).toEqual([]);
    expect(alerts).toEqual([{ freeGiB: 19.9, minGiB: 20 }]);
  });

  it('creates a session at the threshold', async () => {
    const { service, harness } = bootDaemon({ disk: { freeGiB: 20 } });

    await service.create({ ...SPEC, directory: tempDirs.make('of-disk-guard-dir-') });

    expect(harness.launches).toHaveLength(1);
  });

  it('refuses a session in a worktree under the threshold: no worktree, no branch folder, no session row', async () => {
    const { service, worktreesRoot } = bootDaemon({ disk: { freeGiB: 5 } });
    const repoPath = aRepository();

    const failure = await failureOf(service.createInWorktree({ ...SPEC, directory: repoPath, repoPath, branchName: 'task/disk' }));

    expect(failure?.code).toBe('disk_space_low');
    expect(existsSync(worktreesRoot)).toBe(false);
    expect(service.list()).toEqual([]);
  });

  it('creates a session in a worktree above the threshold', async () => {
    const { service, worktreesRoot } = bootDaemon({ disk: { freeGiB: 100 } });
    const repoPath = aRepository();

    const session = await service.createInWorktree({ ...SPEC, directory: repoPath, repoPath, branchName: 'task/disk-ok' });

    expect(existsSync(session.directory)).toBe(true);
    expect(session.directory.startsWith(worktreesRoot)).toBe(true);
  });
});

describe('the disk guard on resuming sessions', () => {
  async function closedSessionOf({ db }: { db: ReturnType<typeof openDatabase> }) {
    const first = bootDaemon({ db, disk: { freeGiB: 100 } });
    const session = await first.service.create({ ...SPEC, directory: tempDirs.make('of-disk-guard-dir-') });
    await first.service.closeAll();
    return session;
  }

  it('refuses to reopen a closed session under the threshold and leaves it closed', async () => {
    const db = openDatabase(':memory:');
    const session = await closedSessionOf({ db });
    const { service, harness } = bootDaemon({ db, disk: { freeGiB: 3 } });

    const reopening = (): Promise<unknown> => service.reopen(session.id);

    await expect(reopening()).rejects.toThrowError(expect.objectContaining({ code: 'disk_space_low' }));
    expect(harness.launches).toEqual([]);
    expect(service.get(session.id)!.state).toBe('closed');
  });

  it('relaunches no child at daemon start under the threshold, keeps the rows resumable and alerts once', async () => {
    const db = openDatabase(':memory:');
    const first = await closedSessionOf({ db });
    const second = await closedSessionOf({ db });
    const { service, harness, alerts } = bootDaemon({ db, disk: { freeGiB: 3 } });

    await service.resumeAll();

    expect(harness.launches).toEqual([]);
    expect(service.get(first.id)!.state).toBe('closed');
    expect(service.get(second.id)!.state).toBe('closed');
    expect(alerts).toEqual([{ freeGiB: 3, minGiB: 20 }]);
  });

  it('alerts once at daemon start under the threshold even when no row is eligible to resume', async () => {
    const { service, harness, alerts } = bootDaemon({ disk: { freeGiB: 3 } });

    await service.resumeAll();

    expect(harness.launches).toEqual([]);
    expect(alerts).toEqual([{ freeGiB: 3, minGiB: 20 }]);
  });

  it('relaunches the children of the next boot once the space is back', async () => {
    const db = openDatabase(':memory:');
    const session = await closedSessionOf({ db });
    await bootDaemon({ db, disk: { freeGiB: 3 } }).service.resumeAll();
    const nextBoot = bootDaemon({ db, disk: { freeGiB: 80 } });

    await nextBoot.service.resumeAll();

    expect(nextBoot.harness.launches.map((launch) => launch.sessionId)).toEqual([session.id]);
  });
});
