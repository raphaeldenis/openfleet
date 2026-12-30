import { describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.js';
import { EventBus } from '../events/eventBus.js';
import { FakeHarness } from '../harness/fakeHarness.js';
import { createPtyUsageWarning } from '../process/ptyUsageWarning.js';
import { SessionService } from './sessionService.js';

const spec = { get name() { return `worker ${crypto.randomUUID()}`; }, emoji: '🤖', directory: '/tmp', harness: 'fake' as const };

function bootDaemonWithPtyUsage(usages: Array<{ inUse: number; limit: number }>) {
  const warnings: string[] = [];
  const remainingUsages = [...usages];
  const ptyUsageWarning = createPtyUsageWarning({ probe: () => remainingUsages.shift(), warn: (line) => warnings.push(line) });
  const service = new SessionService({ db: openDatabase(':memory:'), bus: new EventBus(), harnesses: [new FakeHarness()], baseUrl: 'http://127.0.0.1:0', worktreesRoot: '/tmp/of-wt', ptyUsageWarning });
  return { service, warnings };
}

describe('creating a session while ptys run low', () => {
  it('creates the session as usual and warns once with the usage and the limit', async () => {
    const { service, warnings } = bootDaemonWithPtyUsage([{ inUse: 450, limit: 511 }, { inUse: 460, limit: 511 }]);

    await service.create(spec);
    await service.create(spec);

    expect(service.list()).toHaveLength(2);
    expect(warnings).toEqual(['pty usage is high: 450 of 511 in use (80 % warning threshold)']);
  });

  it('creates the session without a word while ptys are plentiful', async () => {
    const { service, warnings } = bootDaemonWithPtyUsage([{ inUse: 12, limit: 511 }]);

    await service.create(spec);

    expect(service.list()).toHaveLength(1);
    expect(warnings).toEqual([]);
  });
});
