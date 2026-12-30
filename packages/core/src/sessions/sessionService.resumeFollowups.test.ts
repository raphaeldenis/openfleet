import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../db/database.js';
import { EventBus } from '../events/eventBus.js';
import { FakeHarness } from '../harness/fakeHarness.js';
import { SessionService } from './sessionService.js';

type Db = ReturnType<typeof openDatabase>;

function bootDaemon(db: Db) {
  const harness = new FakeHarness();
  const bus = new EventBus();
  const events: Array<{ type: string; sessionId?: string; reason?: string }> = [];
  bus.subscribe((event) => events.push(event as never));
  const service = new SessionService({ db, bus, harnesses: [harness], baseUrl: 'http://127.0.0.1:7331', worktreesRoot: '/tmp/of-wt', resumeTimeoutMs: 100_000 });
  return { harness, service, events, bus };
}

const newSession = (service: SessionService) => service.create({ directory: '/tmp', name: 'Worker', harness: 'fake', emoji: '🤖' });

// The record has no public reader of its own: the manager's fleet changes are built from it.
const reopenRecordsOf = (db: Db, id: string) => (db.prepare("SELECT COUNT(*) AS n FROM session_events WHERE session_id = ? AND kind = 'reopened'").get(id) as { n: number }).n;

describe('resume on boot, review follow-ups', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each([
    ['the user', undefined],
    ['its parent', { closedByParent: true }],
  ])('announces closed_by_user when %s closes a session the shutdown is already closing', async (_who, closeOptions) => {
    const db = openDatabase(':memory:');
    const daemon = bootDaemon(db);
    const session = await newSession(daemon.service);
    daemon.harness.handles[0]!.ignoresGracefulKill = true;

    const shutdown = daemon.service.closeAll();
    const explicitClose = daemon.service.close(session.id, closeOptions);
    await vi.advanceTimersByTimeAsync(60_000);
    await Promise.all([shutdown, explicitClose]);

    const closures = daemon.events.filter((event) => event.type === 'session.closed');
    expect(closures.map((event) => event.reason)).toEqual(['closed_by_user']);
    expect(daemon.service.get(session.id)!.closeReason).toBe('closed_by_user');
  });

  it('announces closed_by_user for a user close still in flight when the shutdown begins', async () => {
    const db = openDatabase(':memory:');
    const daemon = bootDaemon(db);
    const session = await newSession(daemon.service);
    daemon.harness.handles[0]!.ignoresGracefulKill = true;

    const userClose = daemon.service.close(session.id);
    const shutdown = daemon.service.closeAll();
    await vi.advanceTimersByTimeAsync(60_000);
    await Promise.all([userClose, shutdown]);

    const closures = daemon.events.filter((event) => event.type === 'session.closed');
    expect(closures.map((event) => event.reason)).toEqual(['closed_by_user']);
  });

  it('leaves no reopened record when the reopen of an ordinary closed session cannot write its starting state', async () => {
    const db = openDatabase(':memory:');
    const daemon = bootDaemon(db);
    const session = await newSession(daemon.service);
    daemon.harness.handles[0]!.emitExit(0);
    db.exec("CREATE TRIGGER fail_start BEFORE UPDATE OF state ON sessions WHEN NEW.state = 'starting' BEGIN SELECT RAISE(ABORT, 'injected starting failure'); END");

    await expect(daemon.service.reopen(session.id)).rejects.toThrow('injected starting failure');

    expect(daemon.service.get(session.id)!.state).toBe('closed');
    expect(reopenRecordsOf(db, session.id)).toBe(0);
  });

  it('kills the launched process and holds no live launch when a reopen leaves the session closed', async () => {
    const db = openDatabase(':memory:');
    const daemon = bootDaemon(db);
    const session = await newSession(daemon.service);
    daemon.harness.handles[0]!.emitExit(0);
    db.exec("CREATE TRIGGER fail_start BEFORE UPDATE OF state ON sessions WHEN NEW.state = 'starting' BEGIN SELECT RAISE(ABORT, 'injected starting failure'); END");

    await expect(daemon.service.reopen(session.id)).rejects.toThrow('injected starting failure');

    expect(daemon.harness.handles[1]!.killed).toBe(true);
    expect(daemon.service.hasLiveLaunch(session.id)).toBe(false);
  });

  type ClosedSessionCase = [string, (daemon: ReturnType<typeof bootDaemon>, db: Db) => Promise<{ daemon: ReturnType<typeof bootDaemon>; sessionId: string }>];
  const closedByItsProcess: ClosedSessionCase[1] = async (daemon) => {
    const session = await newSession(daemon.service);
    daemon.harness.handles[0]!.emitExit(0);
    return { daemon, sessionId: session.id };
  };
  const closedByTheShutdown: ClosedSessionCase[1] = async (daemon, db) => {
    const session = await newSession(daemon.service);
    await daemon.service.closeAll();
    return { daemon: bootDaemon(db), sessionId: session.id };
  };
  const failTheStateAnnouncement = (daemon: ReturnType<typeof bootDaemon>) =>
    daemon.bus.subscribe((event) => { if (event.type === 'session.state') throw new Error('injected failure'); });
  const failTheSecondStartingWrite = (_daemon: ReturnType<typeof bootDaemon>, db: Db) =>
    db.exec("CREATE TRIGGER fail_second_start BEFORE UPDATE OF state ON sessions WHEN OLD.state = 'starting' AND NEW.state = 'starting' BEGIN SELECT RAISE(ABORT, 'injected failure'); END");

  it.each([
    ['an ordinary closed session whose starting state cannot be announced', closedByItsProcess, failTheStateAnnouncement],
    ['a shutdown-closed session whose starting state cannot be announced', closedByTheShutdown, failTheStateAnnouncement],
    ['a shutdown-closed session whose final state write fails', closedByTheShutdown, failTheSecondStartingWrite],
  ])('leaves no process, no reopened record and a closed row when the reopen of %s throws', async (_label, closeASession, injectFailure) => {
    const db = openDatabase(':memory:');
    const { daemon, sessionId } = await closeASession(bootDaemon(db), db);
    injectFailure(daemon, db);

    await expect(daemon.service.reopen(sessionId)).rejects.toThrow('injected failure');

    expect(daemon.harness.handles.at(-1)!.killed).toBe(true);
    expect(daemon.service.hasLiveLaunch(sessionId)).toBe(false);
    expect(reopenRecordsOf(db, sessionId)).toBe(0);
    expect(daemon.service.get(sessionId)!.state).toBe('closed');
  });

  it('keeps the running process and its reopened record when a second reopen of the session is refused', async () => {
    const db = openDatabase(':memory:');
    const { daemon, sessionId } = await closedByItsProcess(bootDaemon(db), db);
    await daemon.service.reopen(sessionId);

    await expect(daemon.service.reopen(sessionId)).rejects.toThrow('is not closed');

    expect(daemon.harness.handles.at(-1)!.killed).toBe(false);
    expect(daemon.service.hasLiveLaunch(sessionId)).toBe(true);
    expect(reopenRecordsOf(db, sessionId)).toBe(1);
  });

  it('leaves no reopened record when the reopen of a shutdown-closed session fails to launch', async () => {
    const db = openDatabase(':memory:');
    const first = bootDaemon(db);
    const session = await newSession(first.service);
    await first.service.closeAll();
    const second = bootDaemon(db);
    second.harness.start = () => { throw new Error('injected launch failure'); };

    await expect(second.service.reopen(session.id)).rejects.toThrow('injected launch failure');

    expect(reopenRecordsOf(db, session.id)).toBe(0);
  });

  it('shows a session resumed at boot as starting, with the close it comes back from', async () => {
    const db = openDatabase(':memory:');
    const first = bootDaemon(db);
    const session = await newSession(first.service);
    await first.service.closeAll();
    const closedAtOfTheShutdown = first.service.get(session.id)!.closedAt;
    const second = bootDaemon(db);

    await second.service.resumeAll();

    expect(second.service.list()).toMatchObject([{ state: 'starting', closedAt: closedAtOfTheShutdown }]);
  });
});
