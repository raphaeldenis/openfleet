import { describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.js';
import { EventBus } from '../events/eventBus.js';
import { FakeHarness } from '../harness/fakeHarness.js';
import { recentLogLines } from '../logger.js';
import { SessionService } from '../sessions/sessionService.js';
import { DiskGuard, GIB } from './diskGuard.js';
import { announceDiskLow } from './diskLowAnnouncer.js';

function bootUnderTheThreshold() {
  const bus = new EventBus();
  const diskGuard = new DiskGuard({
    probe: () => 12 * GIB, thresholds: { minFreeGiB: 20, rearmFreeGiB: 25 }, watchedPaths: ['/home'],
    onLow: (alert, refusal) => announceDiskLow({ bus, activity: { diskLow: () => {} }, alert, ...refusal }),
  });
  return new SessionService({ db: openDatabase(':memory:'), bus, harnesses: [new FakeHarness()], baseUrl: 'http://127.0.0.1:0', worktreesRoot: '/tmp/of-wt', diskGuard });
}

const diskLinesSince = (lineCount: number) => recentLogLines().slice(lineCount).filter((line) => line.includes('Disk space low'));

describe('the log of a boot under the disk threshold', () => {
  it('writes one line, which says both the refusal and what stays', async () => {
    const service = bootUnderTheThreshold();
    const lineCount = recentLogLines().length;

    await service.resumeAll();

    expect(diskLinesSince(lineCount)).toHaveLength(1);
    expect(diskLinesSince(lineCount)[0]).toContain('resume: no session is relaunched');
  });

  it('still writes the alert line when the refused caller logs nothing itself', async () => {
    const service = bootUnderTheThreshold();
    const lineCount = recentLogLines().length;

    await expect(service.assertEnoughDiskSpace()).rejects.toThrow();

    expect(diskLinesSince(lineCount)).toHaveLength(1);
  });
});
