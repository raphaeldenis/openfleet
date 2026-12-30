import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.js';
import { DiskGuard, GIB } from '../diskGuard/diskGuard.js';
import { EventBus } from '../events/eventBus.js';
import { ApprovalService } from '../governance/approvalService.js';
import { FakeHarness } from '../harness/fakeHarness.js';
import { ManagerRepository } from '../managers/managerRepository.js';
import { ManagerService } from '../managers/managerService.js';
import { PulseScheduler } from '../managers/pulseScheduler.js';
import { DEFAULT_MODEL_TABLE } from '../models.js';
import { SessionService } from '../sessions/sessionService.js';
import { startServer } from './server.js';

let server: Awaited<ReturnType<typeof startServer>>;
let disk: { freeGiB: number; isUnmeasurable?: boolean; probeCalls: number };
let diskGuard: DiskGuard;

const probe = () => {
  disk.probeCalls++;
  if (disk.isUnmeasurable) throw new Error('probe failed');
  return disk.freeGiB * GIB;
};

beforeEach(async () => {
  const db = openDatabase(':memory:');
  const bus = new EventBus();
  disk = { freeGiB: 12, probeCalls: 0 };
  diskGuard = new DiskGuard({ probe,thresholds: { minFreeGiB: 20, rearmFreeGiB: 25 }, watchedPaths: ['/home'], onLow: () => {} });
  const sessions = new SessionService({ db, bus, harnesses: [new FakeHarness()], baseUrl: 'http://127.0.0.1:0', worktreesRoot: '/tmp/of-wt', diskGuard });
  const approvals = new ApprovalService({ db, bus });
  const managerRepo = new ManagerRepository(db);
  const pulseScheduler = new PulseScheduler({ managers: managerRepo, sessions, bus });
  const managers = new ManagerService({ managers: managerRepo, sessions, bus, scheduler: pulseScheduler });
  server = await startServer({ host: '127.0.0.1', port: 0, adminToken: 'admin', sessions, approvals, managers, pulseScheduler, modelTable: DEFAULT_MODEL_TABLE, modelConfigPath: '/tmp/of-unused/config.json', bus, activeDiskAlert: () => diskGuard.activeAlert() });
});
afterEach(() => server.close());

/** The frames a new client receives up to the replay answering its own attach, which closes what the daemon sends on connect. */
async function framesOnConnect(): Promise<{ type: string }[]> {
  const response = await fetch(`${server.url}/api/ws-ticket`, { method: 'POST', headers: { authorization: 'Bearer admin' } });
  const { ticket } = (await response.json()) as { ticket: string };
  const socket = new WebSocket(`${server.url.replace('http', 'ws')}/ws?ticket=${ticket}`);
  const frames: { type: string }[] = [];
  await new Promise<void>((resolve) => {
    socket.addEventListener('open', () => socket.send(JSON.stringify({ type: 'attach', sessionId: 'none' })), { once: true });
    socket.addEventListener('message', (message) => {
      const frame = JSON.parse(String(message.data)) as { type: string };
      if (frame.type === 'session.replay') return resolve();
      frames.push(frame);
    });
  });
  socket.close();
  return frames;
}

const refuseOnce = () => expect(diskGuard.assertEnoughDiskSpace()).rejects.toThrow();

describe('the disk alert for a client that connects after it was raised', () => {
  it('follows the snapshot, with the free space of now and the same id for every connection', async () => {
    await refuseOnce();
    disk.freeGiB = 11.96;

    const [snapshot, alert] = await framesOnConnect();
    const [, alertAgain] = await framesOnConnect();

    expect(snapshot!.type).toBe('snapshot');
    expect(alert).toEqual({ type: 'notification.trigger', category: 'diskLow', freeGiB: 11.9, minGiB: 20, alertId: expect.any(String) });
    expect(alertAgain).toEqual(alert);
  });

  it('carries the last free space the guard measured when the disk cannot be measured on connect', async () => {
    await refuseOnce();
    disk.freeGiB = 7;
    await diskGuard.fullestFreeBytes();
    disk.isUnmeasurable = true;

    const [, alert] = await framesOnConnect();

    expect(alert).toMatchObject({ freeGiB: 7 });
  });

  it('carries the free space of the raise when nothing is measured after it', async () => {
    await refuseOnce();
    disk.isUnmeasurable = true;

    const [, alert] = await framesOnConnect();

    expect(alert).toMatchObject({ freeGiB: 12 });
  });

  it('measures the disk once for a connection', async () => {
    await refuseOnce();
    disk.probeCalls = 0;

    await framesOnConnect();

    expect(disk.probeCalls).toBe(1);
  });

  it('is not sent before any refusal', async () => {
    expect((await framesOnConnect()).map(({ type }) => type)).toEqual(['snapshot']);
  });

  it('is not sent once the free space is back over the threshold', async () => {
    await refuseOnce();
    disk.freeGiB = 20;

    expect((await framesOnConnect()).map(({ type }) => type)).toEqual(['snapshot']);
  });

  it('leaves the rearm level as it is: no second alert between the threshold and the rearm level', async () => {
    await refuseOnce();
    const [, first] = await framesOnConnect();
    disk.freeGiB = 22;
    await framesOnConnect();
    disk.freeGiB = 12;
    await refuseOnce();

    const [, second] = await framesOnConnect();

    expect(second).toEqual(first);
  });
});
