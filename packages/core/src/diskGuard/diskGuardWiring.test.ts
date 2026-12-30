import type { ServerEvent } from '@openfleet/shared';
import { describe, expect, it } from 'vitest';
import { SystemActivity } from '../activity/systemActivity.js';
import type { ActivityDraft } from '../activity/activityRecorder.js';
import { openDatabase } from '../db/database.js';
import { EventBus } from '../events/eventBus.js';
import { FakeHarness } from '../harness/fakeHarness.js';
import { SessionService } from '../sessions/sessionService.js';
import { DiskGuard, GIB } from './diskGuard.js';
import { announceDiskLow } from './diskLowAnnouncer.js';

describe('SystemActivity.diskLow', () => {
  it('records one denied system row that carries the error code and no figure, path or name', () => {
    const rows: ActivityDraft[] = [];

    new SystemActivity({ record: (draft) => { rows.push(draft); return true; } }).diskLow();

    expect(rows).toEqual([{ actorKind: 'system', actorLabel: 'disk-guard', source: 'daemon', action: 'disk.low', outcome: 'denied', detail: 'disk_space_low' }]);
  });
});

describe('a refusal of the session service, wired the way the daemon wires the disk guard', () => {
  it('puts one diskLow frame on the bus and one disk.low row in the activity for ten refused creations', async () => {
    const bus = new EventBus();
    const frames: ServerEvent[] = [];
    bus.subscribe((event) => frames.push(event));
    const rows: ActivityDraft[] = [];
    const systemActivity = new SystemActivity({ record: (draft) => { rows.push(draft); return true; } });
    const diskGuard = new DiskGuard({
      probe: () => 12.34 * GIB, thresholds: { minFreeGiB: 20, rearmFreeGiB: 25 }, watchedPaths: ['/home'],
      onLow: (alert, refusal) => announceDiskLow({ bus, activity: systemActivity, alert, ...refusal }),
    });
    const service = new SessionService({ db: openDatabase(':memory:'), bus, harnesses: [new FakeHarness()], baseUrl: 'http://127.0.0.1:0', worktreesRoot: '/tmp/of-wt', diskGuard });

    for (let attempt = 0; attempt < 10; attempt++) {
      await expect(service.create({ directory: '/tmp', name: 'worker', emoji: '🤖', harness: 'fake' })).rejects.toMatchObject({ code: 'disk_space_low' });
    }

    expect(frames).toEqual([{ type: 'notification.trigger', category: 'diskLow', freeGiB: 12.3, minGiB: 20, alertId: expect.any(String) }]);
    expect(rows.map((row) => row.action)).toEqual(['disk.low']);
  });
});
