import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.js';
import { createTempDirTracker } from '../tempDirTracker.js';
import { ActivityRecorder } from './activityRecorder.js';
import { ActivityRepository } from './activityRepository.js';

const CALLS_MEASURED = 3000;
// Cold measure: ~0.1-0.2 ms of CPU per call. The budget counts the CPU time of the process, not the wall-clock time,
// so a loaded machine that deschedules the test does not fail it; 10 ms is 40x or more the cold measure and
// still catches a change of shape.
const MAX_MEAN_CPU_MILLISECONDS_PER_CALL = 10;
const MICROSECONDS_PER_MILLISECOND = 1000;

const directories = createTempDirTracker();
afterAll(() => directories.removeAll());

describe('the cost of recording one action', () => {
  it('stays within the per-call budget on a file database in WAL mode, masking and pruning included', () => {
    const db = openDatabase(join(directories.make('activity-latency-'), 'openfleet.db'));
    const recorder = new ActivityRecorder({ repository: new ActivityRepository(db), clock: () => new Date().toISOString(), onFailure: (error) => { throw error; } });
    const args = { project_id: 'p1', title: 'Plan', body_md: 'x'.repeat(2000), note: '--token abc123 Authorization: Bearer xyz', status: 'open' };

    const startedAt = process.cpuUsage();
    for (let call = 0; call < CALLS_MEASURED; call += 1) {
      recorder.record({ actorKind: 'agent', actorLabel: 'Worker', sessionId: 's1', managerId: 'm1', source: 'mcp', action: 'create_note', outcome: 'ok', durationMs: 3, args, resultText: '{"id":"n1"}' });
    }
    const spent = process.cpuUsage(startedAt);
    const meanCpuMilliseconds = (spent.user + spent.system) / MICROSECONDS_PER_MILLISECOND / CALLS_MEASURED;
    db.close();

    console.info(`[activity latency] mean ${(meanCpuMilliseconds * 1000).toFixed(0)} microseconds of CPU per recorded call over ${CALLS_MEASURED} calls`);
    expect(meanCpuMilliseconds, `recording used ${meanCpuMilliseconds.toFixed(2)} ms of CPU per call, budget ${MAX_MEAN_CPU_MILLISECONDS_PER_CALL} ms`).toBeLessThan(MAX_MEAN_CPU_MILLISECONDS_PER_CALL);
  });
});
