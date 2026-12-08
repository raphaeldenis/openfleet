import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../db/database.js';
import { DiskGuard, GIB } from '../diskGuard/diskGuard.js';
import { EventBus } from '../events/eventBus.js';
import { FakeHarness } from '../harness/fakeHarness.js';
import { SessionRepository } from './sessionRepository.js';
import { SessionService } from './sessionService.js';

const LAUNCH_OUTPUT_TIMEOUT_MS = 30_000;
const SPEC = { directory: '/tmp', name: 'worker', emoji: '🤖', harness: 'fake' } as const;
const hook = (sessionId: string, event: object) => ({ kind: 'hook' as const, event: { session_id: sessionId, ...event } as never });

function bootDaemon() {
  const db = openDatabase(':memory:');
  const harness = new FakeHarness();
  const disk = { freeGiB: 100 };
  const alerts: unknown[] = [];
  const diskGuard = new DiskGuard({ probe: () => disk.freeGiB * GIB, thresholds: { minFreeGiB: 20, rearmFreeGiB: 25 }, watchedPaths: ['/home'], onLow: (alert) => alerts.push(alert) });
  const service = new SessionService({ db, bus: new EventBus(), harnesses: [harness], baseUrl: 'http://127.0.0.1:0', worktreesRoot: '/tmp/of-wt', diskGuard, launchOutputTimeoutMs: LAUNCH_OUTPUT_TIMEOUT_MS, firstStartTimeoutMs: 600_000 });
  return { db, harness, disk, alerts, service };
}

async function idleSession() {
  const daemon = bootDaemon();
  const session = await daemon.service.create(SPEC);
  daemon.harness.markPrompted(session.id);
  daemon.service.applyInput(session.id, hook(session.id, { hook_event_name: 'SessionStart' }));
  return { ...daemon, session };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

// The guard stops growth, not work in progress: a session already admitted keeps working and relaunching as it does without a guard.
describe('work in progress is not guarded: a live session relaunches under the threshold as it does without a disk guard', () => {
  it('relaunches an idle session on a model change at 19 GiB', async () => {
    const { service, harness, disk, alerts, session } = await idleSession();
    disk.freeGiB = 19;

    const result = service.updateModel(session.id, 'claude-opus-5-5');
    await vi.advanceTimersByTimeAsync(0);

    expect(result.status).toBe('relaunching');
    expect(harness.handles[0]!.killed).toBe(true);
    expect(harness.launches[1]!.model).toBe('claude-opus-5-5');
    expect(alerts).toEqual([]);
  });

  it('applies a permission-mode change at 19 GiB', async () => {
    const { service, harness, disk, session } = await idleSession();
    disk.freeGiB = 19;

    expect(service.updatePermissionMode(session.id, 'acceptEdits').status).toBe('relaunching');
    await vi.advanceTimersByTimeAsync(0);

    expect(service.get(session.id)!.permissionMode).toBe('acceptEdits');
    expect(harness.launches).toHaveLength(2);
  });

  it('relaunches a deferred model change at the end of the turn even when the space dropped to 19 GiB meanwhile', async () => {
    const { service, harness, disk, session } = await idleSession();
    service.applyInput(session.id, hook(session.id, { hook_event_name: 'UserPromptSubmit' }));
    expect(service.updateModel(session.id, 'claude-opus-5-5').status).toBe('deferred');
    disk.freeGiB = 19;

    service.applyInput(session.id, hook(session.id, { hook_event_name: 'Stop' }));
    await vi.advanceTimersByTimeAsync(0);

    expect(harness.launches).toHaveLength(2);
    expect(harness.launches[1]!.model).toBe('claude-opus-5-5');
  });

  it('relaunches a launch that produced no output once, as before, at 19 GiB', async () => {
    const { db, service, harness, disk } = bootDaemon();
    const parent = await service.create({ ...SPEC, name: 'manager' });
    const child = await service.create({ ...SPEC, name: 'child', parentId: parent.id });
    const notifications = vi.spyOn(service, 'sendMessage');
    disk.freeGiB = 19;

    await vi.advanceTimersByTimeAsync(LAUNCH_OUTPUT_TIMEOUT_MS);

    expect(harness.launches.filter((launch) => launch.sessionId === child.id)).toHaveLength(2);
    expect(new SessionRepository(db).launchRetriesOf(child.id)).toBe(1);
    const toParent = notifications.mock.calls.map(([message]) => message).find((message) => message.sessionId === parent.id)!;
    expect(toParent.body).toContain('One automatic relaunch is under way.');
    expect(toParent.body).not.toContain('disk_space_low');
  });
});
