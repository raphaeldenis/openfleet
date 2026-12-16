import { OpenFleetError, type ServerEvent } from '@openfleet/shared';
import { describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../db/database.js';
import { describeError } from '../errors/describeError.js';
import { EventBus } from '../events/eventBus.js';
import { FakeHarness } from '../harness/fakeHarness.js';
import { classifyPtySpawnFailure } from '../harness/ptySpawnFailure.js';
import { SessionService } from './sessionService.js';

const spec = { name: 'worker', emoji: '🤖', directory: '/tmp', harness: 'fake' } as const;
const everyPtyInUse = () => ({ inUse: 511, limit: 511 });
const fewPtysInUse = () => ({ inUse: 12, limit: 511 });
const ONE_SECOND_MS = 1000;

function bootDaemon() {
  const harness = new FakeHarness();
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.subscribe((event) => events.push(event));
  const service = new SessionService({ db: openDatabase(':memory:'), bus, harnesses: [harness], baseUrl: 'http://127.0.0.1:0', worktreesRoot: '/tmp/of-wt', describeError });
  return { harness, service, events };
}

const harnessFailingToSpawnWith = (harness: FakeHarness, { error, usage }: { error: Error; usage: () => { inUse: number; limit: number } }) =>
  vi.spyOn(harness, 'start').mockImplementation(() => { throw classifyPtySpawnFailure(error, usage); });

const enxio = () => Object.assign(new Error('posix_spawnp failed.'), { code: 'ENXIO' });

describe('creating a session when the machine has no pty left', () => {
  it('answers pty_exhausted within a second, closes the row launch_failed with the cause, and never announces a created session', async () => {
    const { harness, service, events } = bootDaemon();
    harnessFailingToSpawnWith(harness, { error: enxio(), usage: everyPtyInUse });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const startedAt = Date.now();

    const failure = await service.create(spec).catch((error: unknown) => error) as OpenFleetError;

    expect(Date.now() - startedAt).toBeLessThan(ONE_SECOND_MS);
    expect(failure.code).toBe('pty_exhausted');
    const [closedRow] = service.list();
    expect(closedRow).toMatchObject({ state: 'closed', closeReason: 'launch_failed' });
    expect(closedRow?.readiness).not.toBe('ready');
    expect(events.filter((event) => event.type === 'session.created')).toEqual([]);
    expect(events.filter((event) => event.type === 'error')).toMatchObject([{ error: { error: 'pty_exhausted', message: expect.stringContaining('511 of 511 in use') } }]);
  });

  it('keeps an ordinary spawn failure as launch_failed, with its own message', async () => {
    const { harness, service, events } = bootDaemon();
    harnessFailingToSpawnWith(harness, { error: new Error('posix_spawnp failed.'), usage: fewPtysInUse });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const failure = await service.create(spec).catch((error: unknown) => error) as Error;

    expect(failure).not.toBeInstanceOf(OpenFleetError);
    expect(failure.message).toBe('posix_spawnp failed.');
    expect(service.list()[0]).toMatchObject({ state: 'closed', closeReason: 'launch_failed' });
    expect(events.filter((event) => event.type === 'error')).toMatchObject([{ error: { error: 'launch_failed' } }]);
  });
});
