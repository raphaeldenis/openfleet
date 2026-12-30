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
let disk: { freeGiB: number };
let diskGuard: DiskGuard;

beforeEach(async () => {
  const db = openDatabase(':memory:');
  const bus = new EventBus();
  disk = { freeGiB: 12 };
  diskGuard = new DiskGuard({ probe: () => disk.freeGiB * GIB, thresholds: { minFreeGiB: 20, rearmFreeGiB: 25 }, watchedPaths: ['/home'], onLow: () => {} });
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

const refuseOnce = () => expect(() => diskGuard.assertEnoughDiskSpace()).toThrow();

describe('the disk alert for a client that connects after it was raised', () => {
  it('follows the snapshot, with the figures of the alert and the same id for every connection', async () => {
    refuseOnce();
    disk.freeGiB = 11;

    const [snapshot, alert] = await framesOnConnect();
    const [, alertAgain] = await framesOnConnect();

    expect(snapshot!.type).toBe('snapshot');
    expect(alert).toEqual({ type: 'notification.trigger', category: 'diskLow', freeGiB: 12, minGiB: 20, alertId: expect.any(String) });
    expect(alertAgain).toEqual(alert);
  });

  it('is not sent before any refusal', async () => {
    expect((await framesOnConnect()).map(({ type }) => type)).toEqual(['snapshot']);
  });

  it('is not sent once the free space is back over the threshold', async () => {
    refuseOnce();
    disk.freeGiB = 20;

    expect((await framesOnConnect()).map(({ type }) => type)).toEqual(['snapshot']);
  });

  it('leaves the rearm level as it is: no second alert between the threshold and the rearm level', async () => {
    refuseOnce();
    const [, first] = await framesOnConnect();
    disk.freeGiB = 22;
    await framesOnConnect();
    disk.freeGiB = 12;
    refuseOnce();

    const [, second] = await framesOnConnect();

    expect(second).toEqual(first);
  });
});
