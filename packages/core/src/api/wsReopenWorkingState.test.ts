import type { ServerEvent, WorkingStateSections } from '@openfleet/shared';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.js';
import { EventBus } from '../events/eventBus.js';
import { ApprovalService } from '../governance/approvalService.js';
import { FakeHarness } from '../harness/fakeHarness.js';
import { ManagerRepository } from '../managers/managerRepository.js';
import { ManagerService } from '../managers/managerService.js';
import { PulseScheduler } from '../managers/pulseScheduler.js';
import { DEFAULT_MODEL_TABLE } from '../models.js';
import { SessionService } from '../sessions/sessionService.js';
import { WorkingStateService } from '../workingState/workingStateService.js';
import { startServer } from './server.js';

const STATE: WorkingStateSections = { plan: ['ship'], todo: ['write tests'], remaining: [], questionsForHuman: [], internalQuestions: [], blockers: [] };
const FAIL_FAST_MS = 500;

let server: Awaited<ReturnType<typeof startServer>>;
let sessions: SessionService;
let workingStates: WorkingStateService;
let ws: WebSocket;
let received: ServerEvent[];

async function startFixture() {
  const db = openDatabase(':memory:');
  const bus = new EventBus();
  sessions = new SessionService({ db, bus, harnesses: [new FakeHarness()], baseUrl: 'http://127.0.0.1:0', worktreesRoot: '/tmp/of-wt' });
  const approvals = new ApprovalService({ db, bus, timeoutMs: 100 });
  const managerRepo = new ManagerRepository(db);
  const pulseScheduler = new PulseScheduler({ managers: managerRepo, sessions, bus });
  const managers = new ManagerService({ managers: managerRepo, sessions, bus, scheduler: pulseScheduler });
  const clock = () => new Date().toISOString();
  workingStates = new WorkingStateService({ db, clock, stateRoot: mkdtempSync(join(tmpdir(), 'of-ws-reopen-mirror-')), maxBytes: 8192 });
  server = await startServer({ host: '127.0.0.1', port: 0, adminToken: 'admin', sessions, approvals, managers, pulseScheduler, bus, modelTable: DEFAULT_MODEL_TABLE, modelConfigPath: '/tmp/of-unused/config.json', workingStates });
}

const api = (path: string) => fetch(`${server.url}${path}`, { method: 'POST', headers: { authorization: 'Bearer admin' } });
const spawn = (name: string, parentId?: string) => sessions.create({ directory: '/tmp', name, harness: 'fake', emoji: '🧒', parentId });

async function connectClient() {
  const { ticket } = (await (await api('/api/ws-ticket')).json()) as { ticket: string };
  ws = new WebSocket(`${server.url.replace('http', 'ws')}/ws?ticket=${ticket}`);
  received = [];
  const snapshot = new Promise<void>((resolve) => ws.addEventListener('message', () => resolve(), { once: true }));
  ws.addEventListener('message', (message) => received.push(JSON.parse(String(message.data))));
  await snapshot;
  received.shift();
}

// Events reach a client in order: once the marker rename has arrived, everything emitted before it has too.
async function reopenAndSettle(sessionId: string) {
  const marker = new Promise<void>((resolve, reject) => {
    setTimeout(() => reject(new Error(`the settle marker never reached the client after ${FAIL_FAST_MS} ms`)), FAIL_FAST_MS);
    ws.addEventListener('message', (message) => { if (JSON.parse(String(message.data)).type === 'session.updated') resolve(); });
  });
  const response = await api(`/api/sessions/${sessionId}/reopen`);
  expect(response.status).toBe(200);
  sessions.rename(sessionId, { name: 'marker' });
  await marker;
}

const workingStateSessionIds = () => received.flatMap((event) => (event.type === 'session.working_state' ? [event.state.sessionId] : []));

beforeEach(startFixture);
afterEach(() => {
  ws.close();
  return server.close();
});

describe('user can see the working state of a reopened session', () => {
  it('sends the stored state of a session reopened while the client is connected, after session.reopened', async () => {
    const session = await spawn('Solo');
    workingStates.update(session.id, STATE);
    await sessions.close(session.id);
    await connectClient();

    await reopenAndSettle(session.id);

    const reopenedAt = received.findIndex((event) => event.type === 'session.reopened');
    const stateAt = received.findIndex((event) => event.type === 'session.working_state');
    expect(workingStateSessionIds()).toEqual([session.id]);
    expect(stateAt).toBeGreaterThan(reopenedAt);
  });

  it('sends one state for a reopened child and one for its manager', async () => {
    const manager = await spawn('Boss');
    const child = await spawn('Builder', manager.id);
    workingStates.update(manager.id, STATE);
    workingStates.update(child.id, STATE);
    await sessions.close(child.id);
    await connectClient();

    await reopenAndSettle(child.id);

    expect(workingStateSessionIds().sort()).toEqual([manager.id, child.id].sort());
  });

  it('sends nothing for a reopened session with no stored state', async () => {
    const session = await spawn('Blank');
    await sessions.close(session.id);
    await connectClient();

    await reopenAndSettle(session.id);

    expect(received.map((event) => event.type)).toContain('session.reopened');
    expect(workingStateSessionIds()).toEqual([]);
  });
});
