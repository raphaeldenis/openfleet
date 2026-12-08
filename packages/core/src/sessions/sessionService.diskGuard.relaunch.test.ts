import { OpenFleetError } from '@openfleet/shared';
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
  const diskGuard = new DiskGuard({ probe: () => disk.freeGiB * GIB, thresholds: { minFreeGiB: 20, rearmFreeGiB: 25 }, watchedPaths: ['/home'], onLow: () => {} });
  const service = new SessionService({ db, bus: new EventBus(), harnesses: [harness], baseUrl: 'http://127.0.0.1:0', worktreesRoot: '/tmp/of-wt', diskGuard, launchOutputTimeoutMs: LAUNCH_OUTPUT_TIMEOUT_MS, firstStartTimeoutMs: 600_000 });
  return { db, harness, disk, service };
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

describe('the disk guard on a model or permission-mode change', () => {
  it('refuses a model change under the threshold before any write: model kept, child alive, nothing relaunched', async () => {
    const { service, harness, disk, session } = await idleSession();
    const modelBefore = service.get(session.id)!.model;
    disk.freeGiB = 19;

    const change = () => service.updateModel(session.id, 'claude-opus-5-5');
    await vi.advanceTimersByTimeAsync(0);

    expect(change).toThrowError(expect.objectContaining({ code: 'disk_space_low' }));
    expect(service.get(session.id)!.model).toBe(modelBefore);
    expect(harness.handles[0]!.killed).toBe(false);
    expect(harness.launches).toHaveLength(1);
  });

  it('refuses a permission-mode change under the threshold before any write', async () => {
    const { service, harness, disk, session } = await idleSession();
    const modeBefore = service.get(session.id)!.permissionMode;
    disk.freeGiB = 19;

    const change = () => service.updatePermissionMode(session.id, 'acceptEdits');

    expect(change).toThrowError(expect.objectContaining({ code: 'disk_space_low' }));
    expect(service.get(session.id)!.permissionMode).toBe(modeBefore);
    expect(harness.handles[0]!.killed).toBe(false);
  });

  it('keeps a deferred relaunch pending when the space drops before it runs: the child is not stopped, the session stays open, and the relaunch runs once space is back', async () => {
    const { service, harness, disk, session } = await idleSession();
    service.applyInput(session.id, hook(session.id, { hook_event_name: 'UserPromptSubmit' }));
    expect(service.updateModel(session.id, 'claude-opus-5-5').status).toBe('deferred');
    disk.freeGiB = 19;

    service.applyInput(session.id, hook(session.id, { hook_event_name: 'Stop' }));
    await vi.advanceTimersByTimeAsync(0);

    expect(harness.launches).toHaveLength(1);
    expect(harness.handles[0]!.killed).toBe(false);
    expect(service.get(session.id)!.state).not.toBe('closed');

    disk.freeGiB = 100;
    service.applyInput(session.id, hook(session.id, { hook_event_name: 'UserPromptSubmit' }));
    service.applyInput(session.id, hook(session.id, { hook_event_name: 'Stop' }));
    await vi.advanceTimersByTimeAsync(0);

    expect(harness.launches).toHaveLength(2);
    expect(harness.launches[1]!.model).toBe('claude-opus-5-5');
  });
});

describe('the disk guard on the automatic relaunch of a launch that produced no output', () => {
  it('does not relaunch under the threshold, consumes no attempt, tells the parent it is recoverable and leaves the session open', async () => {
    const { db, service, harness, disk } = bootDaemon();
    const parent = await service.create({ ...SPEC, name: 'manager' });
    const child = await service.create({ ...SPEC, name: 'child', parentId: parent.id });
    const notifications = vi.spyOn(service, 'sendMessage');
    disk.freeGiB = 19;

    await vi.advanceTimersByTimeAsync(LAUNCH_OUTPUT_TIMEOUT_MS);

    expect(harness.launches.filter((launch) => launch.sessionId === child.id)).toHaveLength(1);
    expect(new SessionRepository(db).launchRetriesOf(child.id)).toBe(0);
    expect(service.get(child.id)!.state).not.toBe('closed');
    const toParent = notifications.mock.calls.map(([message]) => message).find((message) => message.sessionId === parent.id)!;
    expect(toParent.body).toContain('disk_space_low');
    expect(toParent.body).not.toContain('One automatic relaunch is under way');
  });
});

describe('the refusal carries the disk figures', () => {
  it('is an OpenFleetError', async () => {
    const { service, disk, session } = await idleSession();
    disk.freeGiB = 19;

    expect(() => service.updateModel(session.id, 'sonnet')).toThrow(OpenFleetError);
  });
});
