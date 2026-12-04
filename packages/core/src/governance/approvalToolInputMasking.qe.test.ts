import { E2E_FLAG_ENV, E2E_FLAG_ON, type Approval } from '@openfleet/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, type Config } from '../config.js';
import { startDaemon, type Daemon } from '../daemon.js';
import { FakeHarness } from '../harness/fakeHarness.js';
import { createTempDirTracker } from '../tempDirTracker.js';

const RAW_VALUE = 'hunter2plain';
const COMMAND_WITH_SECRET = `API_KEY=${RAW_VALUE} node build.js --token ${RAW_VALUE}`;
const COMMAND_MASKED = 'API_KEY=*** node build.js --token ***';

const tempDirs = createTempDirTracker();
let daemon: Daemon;
let config: Config;

const adminApi = (path: string, init: RequestInit = {}) => fetch(`${daemon.server.url}${path}`, { ...init, headers: { 'content-type': 'application/json', authorization: `Bearer ${config.adminToken}` } });
const fakeHarness = () => daemon.harnesses.find((harness) => harness.id === 'fake') as FakeHarness;
const pendingApprovals = async () => (await (await adminApi('/api/approvals')).json()) as Approval[];

async function eventually<T>(read: () => Promise<T>, isReady: (value: T) => boolean): Promise<T> {
  let value = await read();
  for (let attempt = 0; attempt < 100 && !isReady(value); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    value = await read();
  }
  return value;
}

const framesOfType = (frames: unknown[], type: string) => frames.filter((frame) => (frame as { type?: string }).type === type);

async function connectedClient(): Promise<{ frames: unknown[]; close: () => void }> {
  const ticket = ((await (await adminApi('/api/ws-ticket', { method: 'POST' })).json()) as { ticket: string }).ticket;
  const frames: unknown[] = [];
  const socket = new WebSocket(`${daemon.server.url.replace('http', 'ws')}/ws?ticket=${ticket}`);
  socket.addEventListener('message', (message) => frames.push(JSON.parse(String(message.data))));
  await eventually(async () => frames, (received) => received.length > 0);
  return { frames, close: () => socket.close() };
}

async function cliWaitingAtPermissionGateOn(command: string) {
  await adminApi('/api/sessions', { method: 'POST', body: JSON.stringify({ directory: '/tmp', name: 'Gimli', harness: 'fake', emoji: '⚔️' }) });
  const handle = fakeHarness().handles[0]!;
  handle.hookUrl = `${daemon.server.url}${new URL(handle.hookUrl!).pathname}`;
  await fetch(handle.hookUrl!, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session_id: 'c', hook_event_name: 'SessionStart' }) });
  const decision = handle.requestPermission({ sessionId: 'c', toolName: 'Bash', toolInput: { command } });
  await eventually(pendingApprovals, (approvals) => approvals.length > 0);
  return { decision };
}

beforeEach(async () => {
  config = loadConfig({ OPENFLEET_HOME: tempDirs.make('of-qe-mask-'), OPENFLEET_PORT: '0', [E2E_FLAG_ENV]: E2E_FLAG_ON });
  daemon = await startDaemon(config);
});
afterEach(async () => { await daemon.close(); tempDirs.removeAll(); });

describe('QE — the raw tool input of a permission request reaches no client, on a booted daemon', () => {
  it('lists the approval over REST with the command readable and its secrets masked', async () => {
    await cliWaitingAtPermissionGateOn(COMMAND_WITH_SECRET);

    const approvals = await pendingApprovals();

    expect(approvals[0]).toMatchObject({ toolName: 'Bash', status: 'pending', toolInput: { command: COMMAND_MASKED } });
    expect(JSON.stringify(approvals)).not.toContain(RAW_VALUE);
  });

  it('sends the approval masked to a client already connected, and in the snapshot of one connecting later', async () => {
    const liveClient = await connectedClient();
    await cliWaitingAtPermissionGateOn(COMMAND_WITH_SECRET);
    const lateClient = await connectedClient();
    await eventually(async () => liveClient.frames, (frames) => framesOfType(frames, 'approval.created').length > 0);
    const [created] = framesOfType(liveClient.frames, 'approval.created');
    const snapshotApprovals = framesOfType(lateClient.frames, 'snapshot').flatMap((snapshot) => (snapshot as { approvals: Approval[] }).approvals);
    const everythingSent = JSON.stringify([liveClient.frames, lateClient.frames]);
    liveClient.close();
    lateClient.close();

    expect((created as { approval: Approval }).approval.toolInput).toEqual({ command: COMMAND_MASKED });
    expect(snapshotApprovals.map((approval) => approval.toolInput)).toEqual([{ command: COMMAND_MASKED }]);
    expect(everythingSent).not.toContain(RAW_VALUE);
  });

  it('sends the decided approval masked, with its decision, to a connected client', async () => {
    const liveClient = await connectedClient();
    await cliWaitingAtPermissionGateOn(COMMAND_WITH_SECRET);
    const [approval] = await pendingApprovals();

    await adminApi(`/api/approvals/${approval!.id}/decide`, { method: 'POST', body: JSON.stringify({ behavior: 'deny' }) });
    await eventually(async () => liveClient.frames, (frames) => framesOfType(frames, 'approval.resolved').length > 0);
    const [resolved] = framesOfType(liveClient.frames, 'approval.resolved');
    const everythingSent = JSON.stringify(liveClient.frames);
    liveClient.close();

    expect((resolved as { approval: Approval }).approval).toMatchObject({ id: approval!.id, status: 'denied', toolInput: { command: COMMAND_MASKED } });
    expect(everythingSent).not.toContain(RAW_VALUE);
  });

  describe('an approval stored raw before the masking existed', () => {
    async function sessionWithAHistoricalRawApproval(): Promise<{ sessionId: string; approvalId: string }> {
      const created = await adminApi('/api/sessions', { method: 'POST', body: JSON.stringify({ directory: '/tmp', name: 'Gimli', harness: 'fake', emoji: '⚔️' }) });
      const sessionId = ((await created.json()) as { id: string }).id;
      daemon.db.prepare(`INSERT INTO approvals (id, session_id, tool_name, tool_input_json, status, created_at) VALUES ('historical', ?, 'Bash', ?, 'pending', '2026-01-01T00:00:00.000Z')`)
        .run(sessionId, JSON.stringify({ command: COMMAND_WITH_SECRET }));
      return { sessionId, approvalId: 'historical' };
    }

    it('is listed masked over REST and in the snapshot of a connecting client', async () => {
      await sessionWithAHistoricalRawApproval();

      const listed = await pendingApprovals();
      const client = await connectedClient();
      const snapshotApprovals = framesOfType(client.frames, 'snapshot').flatMap((snapshot) => (snapshot as { approvals: Approval[] }).approvals);
      const everythingSent = JSON.stringify([listed, client.frames]);
      client.close();

      expect(listed.map((approval) => approval.toolInput)).toEqual([{ command: COMMAND_MASKED }]);
      expect(snapshotApprovals.map((approval) => approval.toolInput)).toEqual([{ command: COMMAND_MASKED }]);
      expect(everythingSent).not.toContain(RAW_VALUE);
    });

    it('is expired with a masked input in the event a connected client receives', async () => {
      const { sessionId, approvalId } = await sessionWithAHistoricalRawApproval();
      const liveClient = await connectedClient();

      await adminApi(`/api/sessions/${sessionId}/close`, { method: 'POST', body: JSON.stringify({}) });
      await eventually(async () => liveClient.frames, (frames) => framesOfType(frames, 'approval.resolved').length > 0);
      const [resolved] = framesOfType(liveClient.frames, 'approval.resolved');
      const everythingSent = JSON.stringify(liveClient.frames);
      liveClient.close();

      expect((resolved as { approval: Approval }).approval).toMatchObject({ id: approvalId, status: 'expired', toolInput: { command: COMMAND_MASKED } });
      expect(everythingSent).not.toContain(RAW_VALUE);
    });
  });

  it('answers the decision masked and still settles the waiting CLI', async () => {
    const { decision } = await cliWaitingAtPermissionGateOn(COMMAND_WITH_SECRET);
    const [approval] = await pendingApprovals();

    const response = await adminApi(`/api/approvals/${approval!.id}/decide`, { method: 'POST', body: JSON.stringify({ behavior: 'allow' }) });
    const answeredApproval = (await response.json()) as Approval;
    const answer = (await (await decision).json()) as { hookSpecificOutput: { decision: { behavior: string } } };

    expect(response.status).toBe(200);
    expect(answeredApproval).toMatchObject({ id: approval!.id, status: 'allowed', toolInput: { command: COMMAND_MASKED } });
    expect(JSON.stringify(answeredApproval)).not.toContain(RAW_VALUE);
    expect(answer.hookSpecificOutput.decision.behavior).toBe('allow');
  });
});
