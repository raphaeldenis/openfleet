import { describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.js';
import { EventBus } from '../events/eventBus.js';
import { FakeHarness } from '../harness/fakeHarness.js';
import type { ClosedSession } from '../process/leftoverProcesses/leftoverProcessesWatch.js';
import { SessionService } from './sessionService.js';

const WORKTREE = '/tmp/of-wt/feat-x';
const spec = { name: 'worker', emoji: '🤖', directory: WORKTREE, harness: 'fake' } as const;
const PROCESS_EXIT_CODE = 1;

function bootDaemon({ onSessionClosed }: { onSessionClosed: (session: ClosedSession) => void }) {
  const harness = new FakeHarness();
  const service = new SessionService({
    db: openDatabase(':memory:'), bus: new EventBus(), harnesses: [harness], baseUrl: 'http://127.0.0.1:0', worktreesRoot: '/tmp/of-wt',
    leftoverProcesses: { onSessionClosed },
  });
  return { service, harness };
}

describe('the end of a session, seen by the leftover processes watch', () => {
  it('hands over the session in its worktree when its process ends', async () => {
    const closed: ClosedSession[] = [];
    const { service, harness } = bootDaemon({ onSessionClosed: (session) => closed.push(session) });
    const parent = await service.create({ ...spec, name: 'manager', directory: '/tmp/of-wt/manager' });
    const { id } = await service.create({ ...spec, parentId: parent.id }, { branch: 'feat/x' });

    harness.handles[1]!.emitExit(PROCESS_EXIT_CODE);

    expect(closed).toEqual([expect.objectContaining({ id, directory: WORKTREE, branch: 'feat/x', parentId: parent.id, closedAt: service.get(id)?.closedAt })]);
    expect(closed[0]?.closedAt).toEqual(expect.any(String));
  });

  it('hands over the session when it is closed on request', async () => {
    const closed: ClosedSession[] = [];
    const { service } = bootDaemon({ onSessionClosed: (session) => closed.push(session) });
    const { id } = await service.create(spec, { branch: 'feat/x' });

    await service.close(id);

    expect(closed.map((session) => session.id)).toEqual([id]);
  });

  it('hands over a session of the main checkout without a branch, for the watch to leave alone', async () => {
    const closed: ClosedSession[] = [];
    const { service, harness } = bootDaemon({ onSessionClosed: (session) => closed.push(session) });
    await service.create(spec);

    harness.handles[0]!.emitExit(PROCESS_EXIT_CODE);

    expect(closed).toEqual([expect.objectContaining({ branch: undefined })]);
  });

  it('still closes the session when the watch throws', async () => {
    const { service, harness } = bootDaemon({ onSessionClosed: () => { throw new Error('watch exploded'); } });
    const { id } = await service.create(spec, { branch: 'feat/x' });

    harness.handles[0]!.emitExit(PROCESS_EXIT_CODE);

    expect(service.get(id)).toMatchObject({ state: 'closed' });
  });
});
