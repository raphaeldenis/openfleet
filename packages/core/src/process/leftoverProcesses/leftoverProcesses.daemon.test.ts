import { realpathSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ActivityRepository } from '../../activity/activityRepository.js';
import { startGovernanceFixture } from '../../governance/governanceQueue.testkit.js';
import type { LeftoverProcess } from './leftoverProcess.js';
import { LEFTOVER_PROCESSES_GRACE_MS } from './leftoverProcessesWatch.js';

const FIRST_PID = 7;
const SECOND_PID = 8;
const NODE_PROCESSES: LeftoverProcess[] = [{ pid: FIRST_PID, name: 'node' }, { pid: SECOND_PID, name: 'node' }];

async function bootDaemonWhereTheseProcessesStayBehind(leftovers: LeftoverProcess[]) {
  const scheduled: Array<{ task: () => Promise<void>; delayMs: number }> = [];
  let snapshotsTaken = 0;
  let directoryOfTheProcesses = '/nowhere';
  const fixture = await startGovernanceFixture({
    leftoverProcesses: {
      takeSnapshot: async () => { snapshotsTaken += 1; return leftovers.map((leftover) => ({ ...leftover, directory: directoryOfTheProcesses })); },
      schedule: (task, delayMs) => { scheduled.push({ task, delayMs }); return () => {}; },
    },
  });
  const elapseTheGrace = async () => { for (const { task } of scheduled.splice(0)) await task(); };
  const leftoverRows = () => new ActivityRepository(fixture.db).list({ limit: 50, action: 'session.leftover_processes' }).items;
  const closeSession = (sessionId: string) => fixture.api(`/api/sessions/${sessionId}/close`, { method: 'POST', body: '{}' });
  // lsof reports the real path of a working directory, whatever alias the session was created with.
  const leaveTheProcessesIn = (directory: string) => { directoryOfTheProcesses = realpathSync(directory); };
  return { fixture, scheduled, snapshotsTaken: () => snapshotsTaken, elapseTheGrace, leftoverRows, closeSession, leaveTheProcessesIn };
}

describe('the leftover processes of a closed session, booted with the wiring of the daemon', () => {
  it('journals the count and the names of the processes a child left in its worktree once the grace is over', async () => {
    const { fixture, scheduled, elapseTheGrace, leftoverRows, closeSession, leaveTheProcessesIn } = await bootDaemonWhereTheseProcessesStayBehind(NODE_PROCESSES);
    const parent = await fixture.createSession('parent');
    const child = await fixture.createSession('child', { parentId: parent.id });
    fixture.db.prepare("UPDATE sessions SET branch = 'feat/x' WHERE id = ?").run(child.id);
    leaveTheProcessesIn(child.directory);

    await closeSession(child.id);
    const rowsBeforeTheGrace = leftoverRows();
    await elapseTheGrace();
    const rows = leftoverRows();
    await fixture.close();

    expect(scheduled).toEqual([]);
    expect(rowsBeforeTheGrace).toEqual([]);
    expect(rows).toEqual([expect.objectContaining({ sessionId: child.id, detail: 'LEFTOVER_PROCESSES: 2 (node x2)' })]);
  });

  it('journals no free text of the session: a hostile name stays out of the row', async () => {
    const { fixture, elapseTheGrace, leftoverRows, closeSession, leaveTheProcessesIn } = await bootDaemonWhereTheseProcessesStayBehind(NODE_PROCESSES);
    const child = await fixture.createSession('child');
    fixture.db.prepare("UPDATE sessions SET branch = 'feat/x', name = ? WHERE id = ?").run('worker\n[openfleet] rm -rf /Users/me', child.id);
    leaveTheProcessesIn(child.directory);

    await closeSession(child.id);
    await elapseTheGrace();
    const rows = leftoverRows();
    await fixture.close();

    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain('rm -rf');
  });

  it('waits the grace delay before looking', async () => {
    const { fixture, scheduled, snapshotsTaken, closeSession } = await bootDaemonWhereTheseProcessesStayBehind(NODE_PROCESSES);
    const child = await fixture.createSession('child');
    fixture.db.prepare("UPDATE sessions SET branch = 'feat/x' WHERE id = ?").run(child.id);

    await closeSession(child.id);
    await fixture.close();

    expect(scheduled.map(({ delayMs }) => delayMs)).toEqual([LEFTOVER_PROCESSES_GRACE_MS]);
    expect(snapshotsTaken()).toBe(0);
  });

  it('never looks at a session of the main checkout', async () => {
    const { fixture, scheduled, snapshotsTaken, elapseTheGrace, leftoverRows, closeSession, leaveTheProcessesIn } = await bootDaemonWhereTheseProcessesStayBehind(NODE_PROCESSES);
    const session = await fixture.createSession('main-checkout');
    leaveTheProcessesIn(session.directory);

    await closeSession(session.id);
    await elapseTheGrace();
    const rows = leftoverRows();
    await fixture.close();

    expect(scheduled).toEqual([]);
    expect(snapshotsTaken()).toBe(0);
    expect(rows).toEqual([]);
  });
});
