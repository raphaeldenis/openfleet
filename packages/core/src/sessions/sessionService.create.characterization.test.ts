import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_MISSION_BYTES, OpenFleetError, type ServerEvent, type SessionSpec } from '@openfleet/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startServer } from '../api/server.js';
import { openDatabase } from '../db/database.js';
import type { DiskGuard } from '../diskGuard/diskGuard.js';
import { EventBus } from '../events/eventBus.js';
import { ApprovalService } from '../governance/approvalService.js';
import { BinaryHealthCheck } from '../harness/binaryHealth.js';
import { FakeHarness } from '../harness/fakeHarness.js';
import type { HarnessHandle, HarnessLaunch } from '../harness/harness.js';
import { ManagerRepository } from '../managers/managerRepository.js';
import { ManagerService } from '../managers/managerService.js';
import { PulseScheduler } from '../managers/pulseScheduler.js';
import { DEFAULT_MODEL_TABLE } from '../models.js';
import { SessionService } from './sessionService.js';

const BASE_URL = 'http://daemon.test';

let root: string;
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'of-create-char-')));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const makeDirectory = (name: string) => {
  const directory = join(root, name);
  mkdirSync(directory);
  return directory;
};

class ConfigurableHarness extends FakeHarness {
  refusal: OpenFleetError | undefined;
  binary: string | undefined;
  launchFailure: Error | undefined;
  onStart: (launch: HarnessLaunch) => void = () => undefined;
  refusalOf(): OpenFleetError | undefined { return this.refusal; }
  binaryPath(): string | undefined { return this.binary; }
  override start(launch: HarnessLaunch): HarnessHandle {
    this.onStart(launch);
    if (this.launchFailure) throw this.launchFailure;
    return super.start(launch);
  }
}

function boot(overrides: Partial<ConstructorParameters<typeof SessionService>[0]> = {}) {
  const db = openDatabase(':memory:');
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.subscribe((event) => events.push(event));
  const harness = new ConfigurableHarness();
  const sessions = new SessionService({ db, bus, harnesses: [harness], baseUrl: BASE_URL, worktreesRoot: join(root, 'worktrees'), submitKeystrokeDelayMs: 0, ...overrides });
  return { db, bus, events, harness, sessions };
}

const specIn = (directory: string): SessionSpec => ({ directory, name: 'Builder', emoji: '🤖', harness: 'fake' });

describe('create: order of effects', () => {
  it('writes the row and its real path before the harness starts, and announces the session last', async () => {
    const { events, harness, sessions, bus } = boot();
    const target = makeDirectory('target');
    const link = join(root, 'link');
    symlinkSync(target, link);
    const rowExistedAtEachEvent: boolean[] = [];
    bus.subscribe(() => rowExistedAtEachEvent.push(sessions.list().length === 1));
    let seenAtStart: unknown;
    harness.onStart = (launch) => {
      const row = sessions.get(launch.sessionId);
      seenAtStart = { state: row?.state, directory: row?.directory, realPath: sessions.directoryRealpathOf(launch.sessionId), launchDirectory: launch.directory, events: events.length };
    };

    await sessions.create(specIn(link));

    expect(seenAtStart).toEqual({ state: 'starting', directory: link, realPath: target, launchDirectory: target, events: 0 });
    expect(events.map((event) => event.type)).toEqual(['session.created']);
    expect(rowExistedAtEachEvent).toEqual([true]);
  });
});

describe('create: refused before the row is inserted', () => {
  const refusals: { cause: string; answer: string; arrange: () => Promise<{ booted: ReturnType<typeof boot>; spec: SessionSpec }> }[] = [
    {
      cause: 'the daemon is shutting down', answer: 'daemon is shutting down',
      arrange: async () => {
        const booted = boot();
        await booted.sessions.closeAll();
        return { booted, spec: specIn(makeDirectory('work')) };
      },
    },
    {
      cause: 'the disk is low', answer: 'disk_space_low',
      arrange: async () => {
        const diskGuard = { assertEnoughDiskSpace: () => { throw new OpenFleetError('disk_space_low', 'the disk is low.'); } } as unknown as DiskGuard;
        return { booted: boot({ diskGuard }), spec: specIn(makeDirectory('work')) };
      },
    },
    {
      cause: 'the harness is unknown', answer: 'unknown harness',
      arrange: async () => ({ booted: boot(), spec: { ...specIn(makeDirectory('work')), harness: 'gemini-cli' } }),
    },
    {
      cause: 'the harness refuses the directory', answer: 'invalid_body',
      arrange: async () => {
        const booted = boot();
        booted.harness.refusal = new OpenFleetError('invalid_body', 'directory not allowed.');
        return { booted, spec: specIn(makeDirectory('work')) };
      },
    },
    {
      cause: 'the binary is broken', answer: 'harness_binary_broken',
      arrange: async () => {
        const booted = boot({ binaryHealth: new BinaryHealthCheck({ run: async () => ({ exitCode: 1, stdout: '', stderr: 'broken' }) }) });
        booted.harness.binary = '/fake/bin/agent';
        return { booted, spec: specIn(makeDirectory('work')) };
      },
    },
    {
      cause: 'the project is missing', answer: 'project not found',
      arrange: async () => ({ booted: boot(), spec: { ...specIn(makeDirectory('work')), projectId: '00000000-0000-4000-8000-000000000000' } }),
    },
    {
      cause: 'the brief is above the maximum', answer: 'invalid_body',
      arrange: async () => ({ booted: boot(), spec: { ...specIn(makeDirectory('work')), seededPrompt: 'x'.repeat(MAX_MISSION_BYTES + 1) } }),
    },
  ];

  it.each(refusals)('leaves no row, no event and no launch when $cause', async ({ answer, arrange }) => {
    const { booted, spec } = await arrange();
    booted.events.length = 0;

    const failure = await booted.sessions.create(spec).then(() => undefined, (error: unknown) => error as Error & { code?: string });

    expect(`${failure?.code ?? ''} ${failure?.message ?? ''}`).toContain(answer);
    expect(booted.sessions.list()).toEqual([]);
    expect(booted.events).toEqual([]);
    expect(booted.harness.launches).toEqual([]);
  });

  const guardVerdicts = [
    { verdict: 'a refusal', assertCanInsert: () => ({ refused: true }) },
    { verdict: 'null', assertCanInsert: () => null },
    { verdict: 'false', assertCanInsert: () => false },
    { verdict: 'a resolving promise', assertCanInsert: async () => undefined },
    { verdict: 'a rejecting promise', assertCanInsert: () => Promise.reject(new Error('invented refusal')) },
  ];

  it.each(guardVerdicts)('leaves no row, no event and no launch when assertCanInsert returns $verdict', async ({ assertCanInsert }) => {
    const { events, harness, sessions } = boot();

    const creation = sessions.create(specIn(makeDirectory('work')), { assertCanInsert });

    await expect(creation).rejects.toThrow('refused it right before the insert');
    expect(sessions.list()).toEqual([]);
    expect(events).toEqual([]);
    expect(harness.launches).toEqual([]);
  });
});

describe('create: the harness fails to start', () => {
  it('closes the row with launch_failed, rethrows the error and announces no creation', async () => {
    const { events, harness, sessions } = boot();
    const startFailure = new Error('synthetic start failure');
    harness.launchFailure = startFailure;

    await expect(sessions.create(specIn(makeDirectory('work')))).rejects.toBe(startFailure);

    expect(sessions.list().map(({ state, closeReason }) => ({ state, closeReason }))).toEqual([{ state: 'closed', closeReason: 'launch_failed' }]);
    expect(events.map((event) => event.type)).toContain('session.closed');
    expect(events.map((event) => event.type)).not.toContain('session.created');
  });
});

describe('readDirectories', () => {
  const storedColumnOf = (db: ReturnType<typeof openDatabase>, sessionId: string) =>
    (db.prepare('SELECT read_directories FROM sessions WHERE id = ?').get(sessionId) as { read_directories: string | null }).read_directories;

  it('is refused in the body of POST /api/sessions and creates nothing', async () => {
    const { db, bus, sessions } = boot();
    const managerRepo = new ManagerRepository(db);
    const pulseScheduler = new PulseScheduler({ managers: managerRepo, sessions, bus });
    const managers = new ManagerService({ managers: managerRepo, sessions, bus, scheduler: pulseScheduler });
    const server = await startServer({ host: '127.0.0.1', port: 0, adminToken: 'admin', sessions, approvals: new ApprovalService({ db, bus }), managers, pulseScheduler, bus, modelTable: { ...DEFAULT_MODEL_TABLE }, modelConfigPath: join(root, 'config.json') });

    const response = await fetch(`${server.url}/api/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer admin' },
      body: JSON.stringify({ directory: makeDirectory('work'), name: 'Builder', harness: 'fake', readDirectories: [root] }),
    });
    const body = await response.json();
    await server.close();

    expect(response.status).toBe(400);
    expect(body).toMatchObject({ error: 'invalid_body', message: 'readDirectories is set by the daemon only.' });
    expect(sessions.list()).toEqual([]);
  });

  it('is stored as JSON for an arbiter spawn and handed to the harness', async () => {
    const { db, harness, sessions } = boot();
    const repository = makeDirectory('repository');

    const session = await sessions.create({ ...specIn(makeDirectory('work')), role: 'arbiter', readDirectories: [repository] });

    expect(storedColumnOf(db, session.id)).toBe(JSON.stringify([repository]));
    expect(harness.launches[0]!.readDirectories).toEqual([repository]);
  });

  it('is stored as null for an empty list, which create still hands to the harness as is', async () => {
    const { db, harness, sessions } = boot();

    const session = await sessions.create({ ...specIn(makeDirectory('work')), readDirectories: [] });

    expect(storedColumnOf(db, session.id)).toBeNull();
    expect(harness.launches[0]!.readDirectories).toEqual([]);
  });

  it('is filtered to the directories still readable when the session resumes', async () => {
    const { harness, sessions } = boot();
    const kept = makeDirectory('kept');
    const removed = makeDirectory('removed');
    const session = await sessions.create({ ...specIn(makeDirectory('work')), readDirectories: [kept, removed] });
    await sessions.close(session.id);
    rmSync(removed, { recursive: true });

    await sessions.reopen(session.id);

    expect(harness.launches[1]!.readDirectories).toEqual([kept]);
  });

  it('is left out of the resume when no stored directory is readable any more', async () => {
    const { harness, sessions } = boot();
    const removed = makeDirectory('removed');
    const session = await sessions.create({ ...specIn(makeDirectory('work')), readDirectories: [removed] });
    await sessions.close(session.id);
    rmSync(removed, { recursive: true });

    await sessions.reopen(session.id);

    expect(harness.launches[1]).not.toHaveProperty('readDirectories');
  });
});

describe('harness.start arguments across the launch paths', () => {
  const commonFieldsOf = ({ sessionId, directory, effort, model, displayName, hookUrl, mcpUrl }: HarnessLaunch) =>
    ({ sessionId, directory, effort, model, displayName, hookUrl: hookUrl.replace(/\/hooks\/.+$/, '/hooks/<token>'), mcpUrl });

  it('are the same for create, the relaunch of a silent launch and a resume', async () => {
    vi.useFakeTimers();
    const launchOutputTimeoutMs = 30_000;
    const { harness, sessions } = boot({ launchOutputTimeoutMs, firstStartTimeoutMs: 600_000 });
    const target = makeDirectory('target');
    const link = join(root, 'link');
    symlinkSync(target, link);

    const session = await sessions.create({ ...specIn(link), model: 'test-model', effort: 'high' });
    await vi.advanceTimersByTimeAsync(launchOutputTimeoutMs);
    await sessions.close(session.id);
    await sessions.reopen(session.id);

    const expected = { sessionId: session.id, directory: target, effort: 'high', model: 'test-model', displayName: '🤖 Builder', hookUrl: `${BASE_URL}/hooks/<token>`, mcpUrl: `${BASE_URL}/mcp` };
    expect(harness.launches.map(commonFieldsOf)).toEqual([expected, expected, expected]);
    expect(harness.launches.map((launch) => launch.cliSessionId !== undefined)).toEqual([false, false, true]);
  });
});
