import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { E2E_FLAG_ENV, E2E_FLAG_ON } from '@openfleet/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from './config.js';
import { LONG_WALL_CLOCK_WAIT_MS } from './__testing__/wallClockWait.js';
import { startDaemon, type Daemon } from './daemon.js';
import { openDatabase } from './db/database.js';
import { FakeHarness } from './harness/fakeHarness.js';
import { CHILD_IDLE_SWEEP_INTERVAL_MS, CHILD_IDLE_WAKE_AFTER_MS } from './managers/idleChildWatcher.js';
import { ProjectRepository } from './projects/projectRepository.js';
import { createTempDirTracker } from './tempDirTracker.js';

// The shutdown never abandons a held stop, however slow the machine: this is the longest delay a timer takes.
const UNREACHED_CEILING_MS = 2 ** 31 - 1;
vi.mock('./process/boundedStops.js', async (importOriginal) => {
  const boundedStops = await importOriginal<typeof import('./process/boundedStops.js')>();
  const stopsWithin: typeof boundedStops.stopsWithin = (stops) => boundedStops.stopsWithin({ ...stops, ceilingMs: UNREACHED_CEILING_MS });
  return { ...boundedStops, stopsWithin };
});

const MINUTE_MS = 60_000;
const TIME_TO_ACT_MS = 300;
const PROJECT_ID = randomUUID();

const tempDirs = createTempDirTracker();
const openClients: Client[] = [];
const openDaemons: Daemon[] = [];

afterEach(async () => {
  await Promise.all(openClients.splice(0).map((client) => client.close()));
  for (const daemon of openDaemons.splice(0)) {
    await daemon.close();
    daemon.db.close();
  }
  vi.useRealTimers();
  tempDirs.removeAll();
});

interface Timer { callback: () => void; isCancelled: boolean }

/** A daemon with a manager and one child, whose timers only fire when the test fires them. */
const aDaemonWithAManagerAndItsChild = async () => {
  const config = loadConfig({ OPENFLEET_HOME: tempDirs.make('of-late-stops-'), OPENFLEET_PORT: '0', [E2E_FLAG_ENV]: E2E_FLAG_ON });
  const seedDb = openDatabase(config.dbPath);
  new ProjectRepository(seedDb).insert({ id: PROJECT_ID, name: 'Zorbulax', docsFolderPath: null, createdAt: 't0' });
  seedDb.close();
  const silenceTimers: Timer[] = [];
  const arbiterTimers: Timer[] = [];
  const scheduleOn = (timers: Timer[]) => (callback: () => void) => {
    const timer = { callback, isCancelled: false };
    timers.push(timer);
    return () => { timer.isCancelled = true; };
  };
  let nowMs = Date.now();
  const daemon = await startDaemon(config, {
    claudeConfigPath: join(config.home, 'harness-config.json'),
    diskGuardProbe: () => Number.MAX_SAFE_INTEGER,
    power: { api: { acquire: () => ({ release: () => {} }) } },
    childSilence: { schedule: scheduleOn(silenceTimers), clock: () => nowMs },
    arbiter: { schedule: scheduleOn(arbiterTimers) },
  });
  openDaemons.push(daemon);
  const fakeHarness = daemon.harnesses.find((harness) => harness instanceof FakeHarness) as FakeHarness;

  const api = (path: string, body: unknown) =>
    fetch(`${daemon.server.url}${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', authorization: `Bearer ${config.adminToken}` } });
  const tokensOf = (sessionId: string) => daemon.db.prepare('SELECT mcp_token, hook_token FROM sessions WHERE id = ?').get(sessionId) as { mcp_token: string; hook_token: string };
  const connect = async (sessionId: string) => {
    const client = new Client({ name: 'late-stops', version: '0.0.0' });
    openClients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(`${daemon.server.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${tokensOf(sessionId).mcp_token}` } } }));
    return client;
  };
  const callTool = async (client: Client, name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    return (result as { content: { text: string }[] }).content[0]!.text;
  };

  const created = await api('/api/sessions', { directory: config.home, harness: 'fake', emoji: '🧭', name: 'Lead quenthira', projectId: PROJECT_ID, manager: { pulseSeconds: 3600, childrenCap: 3, mission: 'Ship the fleet' } });
  const { id: managerId } = (await created.json()) as { id: string };
  const manager = await connect(managerId);
  await callTool(manager, 'get_manager_base', {});
  const directory = join(config.worktreesRoot, 'quenthira-child');
  mkdirSync(directory, { recursive: true });
  const { id: childId } = JSON.parse(await callTool(manager, 'create_session', { model: 'sonnet', directory, name: 'quenthira-child' })) as { id: string };

  return {
    daemon,
    api,
    manager,
    managerId,
    childId,
    connect,
    callTool,
    silenceTimers,
    arbiterTimers,
    advanceSilenceClock: (ms: number) => { nowMs += ms; },
    endTurn: (sessionId: string) => fetch(`${daemon.server.url}/hooks/${tokensOf(sessionId).hook_token}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session_id: sessionId, hook_event_name: 'Stop', stop_hook_active: true }) }),
    arbiterLaunches: () => fakeHarness.launches.filter((launch) => launch.readDirectories !== undefined),
    linesToManager: (part: string) => (daemon.db.prepare('SELECT body FROM message_queue WHERE session_id = ?').all(managerId) as { body: string }[]).map((row) => row.body).filter((body) => body.includes(part)),
  };
};

/** Starts the shutdown and holds it in its bounded stops while `act` runs, as a slow poll of an integration does. */
const actWhileTheDaemonShutsDown = async (daemon: Daemon, act: () => unknown) => {
  let finishSlowStop = () => {};
  const slowStop = new Promise<void>((resolve) => { finishSlowStop = resolve; });
  vi.spyOn(daemon.integrationPoller, 'stop').mockReturnValue(slowStop);
  const shutdown = daemon.close();
  openDaemons.splice(openDaemons.indexOf(daemon), 1);
  try {
    await act();
  } finally {
    finishSlowStop();
    await shutdown;
    daemon.db.close();
  }
};
const timeToAct = () => new Promise((resolve) => setTimeout(resolve, TIME_TO_ACT_MS));
const fire = (timers: Timer[]) => { for (const timer of timers.filter((candidate) => !candidate.isCancelled)) timer.callback(); };

const aDaemonWithAnArbiter = async () => {
  const fleet = await aDaemonWithAManagerAndItsChild();
  await fleet.callTool(fleet.manager, 'bootstrap_project_profile', {});
  const note = await createPlanNote(fleet);
  const submitted = await fleet.callTool(fleet.manager, 'submit_plan_questions', { ticket: 'CCM-123', plan_note_id: note, questions: [{ id: 'q1', text: 'how to name the helper', class: 'technical' }] });
  const { batch_id: batchId } = JSON.parse(submitted) as { batch_id: string };
  await vi.waitFor(() => expect(fleet.arbiterTimers).toHaveLength(1), { timeout: LONG_WALL_CLOCK_WAIT_MS });
  const { id: arbiterId } = fleet.daemon.db.prepare("SELECT id FROM sessions WHERE role = 'arbiter'").get() as { id: string };
  return { ...fleet, batchId, arbiter: await fleet.connect(arbiterId) };
};

const createPlanNote = async (fleet: Awaited<ReturnType<typeof aDaemonWithAManagerAndItsChild>>): Promise<string> => {
  const response = await fleet.api('/api/notes', { projectId: PROJECT_ID, title: 'Plan', bodyMd: '# Plan\n\n## Plan\n\nthe plan' });
  const created = (await response.json()) as { id?: string; data?: { id: string } };
  return created.id ?? created.data!.id;
};

describe('what may still act while the daemon waits for its bounded stops', () => {
  it('does not wake a manager about a silent child', async () => {
    const { daemon, manager, childId, callTool, silenceTimers, advanceSilenceClock, linesToManager } = await aDaemonWithAManagerAndItsChild();
    await callTool(manager, 'send_session_message', { target_uuid: childId, body: 'status?' });
    advanceSilenceClock(30 * MINUTE_MS);
    let wakes: string[] = [];

    await actWhileTheDaemonShutsDown(daemon, () => {
      fire(silenceTimers);
      wakes = linesToManager('silence_check');
    });

    expect(wakes).toEqual([]);
  });

  it('does not replace an arbiter whose time runs out', async () => {
    const { daemon, arbiterTimers, arbiterLaunches } = await aDaemonWithAnArbiter();

    await actWhileTheDaemonShutsDown(daemon, async () => {
      fire(arbiterTimers);
      await timeToAct();
    });

    expect(arbiterLaunches()).toHaveLength(1);
  });

  it('still records the opinion an arbiter reports', async () => {
    const { daemon, arbiter, batchId, callTool } = await aDaemonWithAnArbiter();
    let answer = '';

    await actWhileTheDaemonShutsDown(daemon, async () => {
      answer = await callTool(arbiter, 'report_arbiter_opinion', {
        batch_id: batchId,
        decisions: [{ question_id: 'q1', verdict: 'decided', decision: 'use the plain name', rationale: 'it reads best' }],
        criteria: { opinion: 'not_asked', reasons: [] },
      });
    });

    expect(answer).toContain('"recorded":true');
  });

  it('does not wake a manager about an idle child', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const { daemon, managerId, childId, connect, callTool, endTurn, linesToManager } = await aDaemonWithAManagerAndItsChild();
    await callTool(await connect(childId), 'message_parent', { body: 'done' });
    await endTurn(childId);
    await endTurn(managerId);
    vi.setSystemTime(Date.now() + CHILD_IDLE_WAKE_AFTER_MS + MINUTE_MS);
    let wakes: string[] = [];

    await actWhileTheDaemonShutsDown(daemon, () => {
      vi.advanceTimersByTime(CHILD_IDLE_SWEEP_INTERVAL_MS);
      wakes = linesToManager('has been idle');
    });

    expect(wakes).toEqual([]);
  });
});
