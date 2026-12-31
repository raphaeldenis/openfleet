import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenFleetError, type Session } from '@openfleet/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startServer } from '../api/server.js';
import { openDatabase } from '../db/database.js';
import { EventBus } from '../events/eventBus.js';
import { ApprovalService } from '../governance/approvalService.js';
import { governanceQueueFor } from '../governance/governanceQueueFor.testkit.js';
import { BINARY_HEALTH_CACHE_MS, BinaryHealthCheck, type VersionProbeResult } from '../harness/binaryHealth.js';
import { FakeHarness } from '../harness/fakeHarness.js';
import { newId } from '../ids.js';
import type { BaseNotReadEnforcement } from '../managers/baseReadGuard.js';
import type { ManagerBase } from '../managers/managerBase.js';
import { ManagerRepository } from '../managers/managerRepository.js';
import { ManagerService } from '../managers/managerService.js';
import type { NoteNotReadEnforcement } from '../managers/noteReadGuard.js';
import { PulseScheduler } from '../managers/pulseScheduler.js';
import { DEFAULT_MODEL_TABLE } from '../models.js';
import { DocsFolderService } from '../notes/docsFolderService.js';
import { expandMentions } from '../notes/mentionExpander.js';
import { nodeDocsFolderFs } from '../notes/nodeDocsFolderFs.js';
import { NoteRepository } from '../notes/noteRepository.js';
import { NoteService } from '../notes/noteService.js';
import { ProjectRepository } from '../projects/projectRepository.js';
import { SessionService } from '../sessions/sessionService.js';
import { DataStoreRepository } from '../stores/dataStoreRepository.js';
import { DataStoreService } from '../stores/dataStoreService.js';
import { WorkingStateService } from '../workingState/workingStateService.js';
import { knowledgeSearchFor } from './knowledgeTools.testkit.js';
import { createMcpHandler } from './mcpServer.js';

const gitCheck: { beforeEachCall: () => void | Promise<void>; afterEachCall: () => void | Promise<void> } = { beforeEachCall: () => undefined, afterEachCall: () => undefined };
vi.mock('../git/worktrees.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../git/worktrees.js')>();
  return {
    ...original,
    sameGitRepository: async (...args: Parameters<typeof original.sameGitRepository>) => {
      await gitCheck.beforeEachCall();
      const isSameRepository = await original.sameGitRepository(...args);
      await gitCheck.afterEachCall();
      return isSameRepository;
    },
  };
});

const BASE = { version: 1, sha: 'invented-base-sha' };
const MANAGER_SPEC = { mission: 'Keep the invented backlog moving.', children_cap: 1 };

class ConfigurableHarness extends FakeHarness {
  refusal: OpenFleetError | undefined;
  binary: string | undefined;
  refusalOf(): OpenFleetError | undefined { return this.refusal; }
  binaryPath(): string | undefined { return this.binary; }
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  gitCheck.beforeEachCall = () => undefined;
  gitCheck.afterEachCall = () => undefined;
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function bootWorld({ noteNotReadEnforcement = 'refuse', baseNotReadEnforcement }: { noteNotReadEnforcement?: NoteNotReadEnforcement; baseNotReadEnforcement?: BaseNotReadEnforcement } = {}) {
  const denialJournal = { record: vi.fn() };
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'of-refusal-order-')));
  const worktreesRoot = join(root, 'worktrees');
  mkdirSync(worktreesRoot);
  const db = openDatabase(':memory:');
  const bus = new EventBus();
  const harness = new ConfigurableHarness();
  const otherHarness = Object.defineProperty(new ConfigurableHarness(), 'id', { value: 'gemini-cli' });
  const claudeHarness = Object.defineProperty(new ConfigurableHarness(), 'id', { value: 'claude-cli' });
  const clock = { now: 0 };
  const binary = { exitCode: 0 };
  const versionProbe: { run: () => Promise<VersionProbeResult> } = { run: async () => ({ exitCode: binary.exitCode, stdout: '1.0.0', stderr: 'broken' }) };
  const binaryHealth = new BinaryHealthCheck({ now: () => clock.now, run: () => versionProbe.run() });
  const sessions = new SessionService({ db, bus, harnesses: [harness, otherHarness, claudeHarness], baseUrl: 'http://127.0.0.1:0', worktreesRoot, submitKeystrokeDelayMs: 0, binaryHealth });
  const managerRepo = new ManagerRepository(db);
  const pulseScheduler = new PulseScheduler({ managers: managerRepo, sessions, bus });
  const managers = new ManagerService({ managers: managerRepo, sessions, bus, scheduler: pulseScheduler });
  const approvals = new ApprovalService({ db, bus });
  const modelTable = { ...DEFAULT_MODEL_TABLE };
  const storeRepo = new DataStoreRepository(db);
  const stores = new DataStoreService({ repo: storeRepo, db, clock: () => new Date().toISOString(), newId });
  const projects = new ProjectRepository(db);
  const noteRepo = new NoteRepository(db);
  const notes = new NoteService({ repo: noteRepo, db, expandMentions, clock: () => new Date().toISOString(), newId });
  const docs = new DocsFolderService({ notes, noteRepo, projects, fs: nodeDocsFolderFs, clock: () => new Date().toISOString() });
  const workingStates = new WorkingStateService({ db, clock: () => new Date().toISOString(), stateRoot: join(root, 'state'), maxBytes: 6144 });
  const mcp = createMcpHandler({ knowledgeSearch: knowledgeSearchFor(db), governanceQueue: governanceQueueFor(db), sessions, approvals, managers, pulseScheduler, modelTable, stores, storeRepo, notes, noteRepo, docs, projects, workingStates, worktreesRoot, managerBase: BASE as ManagerBase, noteNotReadEnforcement, baseNotReadEnforcement, denialJournal: denialJournal as never });
  const server = await startServer({ host: '127.0.0.1', port: 0, adminToken: 'admin', sessions, approvals, managers, pulseScheduler, bus, modelTable, modelConfigPath: join(root, 'config.json'), mcp });
  cleanups.push(async () => {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });

  const makeDirectory = (path: string) => {
    mkdirSync(path, { recursive: true });
    return path;
  };
  const worktree = (name: string) => makeDirectory(join(worktreesRoot, name));
  const createProject = () => {
    const id = newId();
    projects.insert({ id, name: 'Invented project', docsFolderPath: null, createdAt: new Date().toISOString() });
    return id;
  };
  const createSession = (name: string, fields: { parentId?: string; projectId?: string; harness?: 'fake' | 'gemini-cli' } = {}) =>
    sessions.create({ directory: worktree(`${name}-${newId()}`), name, emoji: '🤖', harness: 'fake', ...fields });
  const createManager = async ({ projectId, hasReadBase = true, hasUnreadMissionNote = false, harness: managerHarness = 'fake' }: { projectId?: string; hasReadBase?: boolean; hasUnreadMissionNote?: boolean; harness?: 'fake' | 'gemini-cli' | 'claude-cli' } = {}) => {
    const manager = await managers.createManagerSession({ directory: worktree(`manager-${newId()}`), name: 'Lead', emoji: '🧭', harness: managerHarness, projectId, manager: { mission: MANAGER_SPEC.mission, childrenCap: MANAGER_SPEC.children_cap } });
    if (hasReadBase) managerRepo.recordBaseRead(manager.id, { ...BASE, readAt: new Date().toISOString() });
    if (hasUnreadMissionNote) {
      const at = new Date().toISOString();
      const noteId = newId();
      noteRepo.insert({ id: noteId, projectId: createProject(), title: 'Mission', bodyMd: 'Invented mission.', folder: null, filePath: null, sourceHash: null, rev: 1, shared: false, createdAt: at, updatedAt: at });
      managerRepo.setMissionNote(manager.id, noteId);
    }
    return manager;
  };
  const clientOf = async (caller: Session) => {
    const launch = [...harness.launches, ...otherHarness.launches, ...claudeHarness.launches].find((candidate) => candidate.sessionId === caller.id)!;
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${launch.mcpToken}` } } }));
    return client;
  };
  const spawnAs = async (client: Client, args: Record<string, unknown> = {}) => {
    const result = (await client.callTool({ name: 'create_session', arguments: { name: 'Builder', directory: worktree(`requested-${newId()}`), model: 'sonnet', ...args } })) as { isError?: boolean; content: { text: string }[] };
    return { isError: result.isError === true, text: result.content[0]!.text };
  };
  const spawn = async (caller: Session, args: Record<string, unknown> = {}) => spawnAs(await clientOf(caller), args);
  const launchCount = () => harness.launches.length + otherHarness.launches.length + claudeHarness.launches.length;
  const liveChildrenOf = (caller: Session) => sessions.list().filter((session) => session.parentId === caller.id && session.state !== 'closed');

  return { denialJournal, root, worktreesRoot,sessions, harness, otherHarness, binary, versionProbe, clock,makeDirectory, worktree, createProject, createSession, createManager, clientOf, spawn, spawnAs, launchCount, liveChildrenOf };
}

type World = Awaited<ReturnType<typeof bootWorld>>;

/** Runs `action` once, at the first repository check the handler awaits. */
const duringTheChecks = (action: () => unknown) => {
  let hasRun = false;
  gitCheck.beforeEachCall = async () => {
    if (hasRun) return;
    hasRun = true;
    await action();
  };
};

const swapForLink = (world: World, directory: string) => {
  const elsewhere = world.worktree(`elsewhere-${newId()}`);
  rmSync(directory, { recursive: true, force: true });
  symlinkSync(elsewhere, directory);
};

const breakBinary = (world: World) => {
  world.harness.binary = '/fake/bin/agent';
  world.binary.exitCode = 1;
};

interface Pair {
  first: string;
  second: string;
  /** Arranges the world with or without the first cause, the second one always present, and calls create_session. */
  call: (world: World, causes: { hasFirst: boolean }) => Promise<{ isError: boolean; text: string }>;
}

const pairs: Pair[] = [
  {
    first: 'error invalid_body: role "arbiter" is spawned by the daemon only', second: 'bypassPermissions cannot be set through MCP',
    call: async (world, { hasFirst }) => world.spawn(await world.createSession('Root'), { ...(hasFirst && { role: 'arbiter' }), permission_mode: 'bypassPermissions' }),
  },
  {
    first: 'error invalid_body: role "manager" requires a manager spec', second: 'effort "extreme" is not valid',
    call: async (world, { hasFirst }) => world.spawn(await world.createSession('Root'), { ...(hasFirst && { role: 'manager' }), effort: 'extreme' }),
  },
  {
    first: 'error not_a_manager: only an existing manager may create another manager', second: 'only a manager or a root session may set permission_mode',
    call: async (world, { hasFirst }) => {
      const root = await world.createSession('Root');
      const plain = await world.createSession('Plain', { parentId: root.id });
      return world.spawn(plain, { ...(hasFirst && { manager: MANAGER_SPEC }), permission_mode: 'plan' });
    },
  },
  {
    first: 'error not_a_manager: only a manager or a root session may set permission_mode', second: 'bypassPermissions cannot be set through MCP',
    call: async (world, { hasFirst }) => {
      const root = await world.createSession('Root');
      const caller = hasFirst ? await world.createSession('Plain', { parentId: root.id }) : root;
      return world.spawn(caller, { permission_mode: 'bypassPermissions' });
    },
  },
  {
    first: 'error invalid_body: bypassPermissions cannot be set through MCP', second: 'effort "extreme" is not valid',
    call: async (world, { hasFirst }) => world.spawn(await world.createSession('Root'), { ...(hasFirst && { permission_mode: 'bypassPermissions' }), effort: 'extreme' }),
  },
  {
    first: 'error invalid_body: effort "extreme" is not valid', second: 'config_dir must be an absolute path',
    call: async (world, { hasFirst }) => world.spawn(await world.createSession('Root'), { ...(hasFirst && { effort: 'extreme' }), config_dir: 'relative/profile' }),
  },
  {
    first: 'error invalid_body: effort "extreme" is not valid', second: 'error invalid_body: a manager must name the model of its child',
    call: async (world, { hasFirst }) => world.spawn(await world.createManager(), { model: undefined, ...(hasFirst && { effort: 'extreme' }) }),
  },
  {
    first: 'error invalid_body: a manager must name the model of its child', second: 'error directory_missing',
    call: async (world, { hasFirst }) => world.spawn(await world.createManager(), { directory: join(world.worktreesRoot, 'missing'), ...(hasFirst && { model: undefined }) }),
  },
  {
    first: 'error invalid_body: harness gemini-cli does not support config_dir', second: 'config_dir must be an absolute path',
    call: async (world, { hasFirst }) => world.spawn(await world.createSession('Root', { harness: hasFirst ? 'gemini-cli' : 'fake' }), { config_dir: 'relative/profile' }),
  },
  {
    first: 'error invalid_body: config_dir must be an absolute path', second: 'error directory_missing',
    call: async (world, { hasFirst }) => world.spawn(await world.createSession('Root'), { ...(hasFirst && { config_dir: 'relative/profile' }), directory: join(world.worktreesRoot, 'missing') }),
  },
  {
    first: 'error directory_missing', second: 'this directory is not allowed',
    call: async (world, { hasFirst }) => {
      const root = await world.createSession('Root');
      world.harness.refusal = new OpenFleetError('invalid_body', 'this directory is not allowed.');
      return world.spawn(root, hasFirst ? { directory: join(world.worktreesRoot, 'missing') } : {});
    },
  },
  {
    first: 'this directory is not allowed', second: 'error harness_binary_broken',
    call: async (world, { hasFirst }) => {
      const root = await world.createSession('Root');
      if (hasFirst) world.harness.refusal = new OpenFleetError('invalid_body', 'this directory is not allowed.');
      breakBinary(world);
      return world.spawn(root);
    },
  },
  {
    first: 'error harness_binary_broken', second: 'error directory_in_use',
    call: async (world, { hasFirst }) => {
      const root = await world.createSession('Root');
      if (hasFirst) breakBinary(world);
      return world.spawn(root, { directory: root.directory });
    },
  },
  {
    first: 'error directory_in_use', second: 'error duplicate_child',
    call: async (world, { hasFirst }) => {
      const root = await world.createSession('Root');
      await world.createSession('Builder', { parentId: root.id });
      return world.spawn(root, hasFirst ? { directory: root.directory } : {});
    },
  },
  {
    first: 'error duplicate_child', second: 'error outside_own_repository',
    call: async (world, { hasFirst }) => {
      const root = await world.createSession('Root');
      await world.createSession('Builder', { parentId: root.id });
      return world.spawn(root, { name: hasFirst ? 'Builder' : 'Reviewer', directory: world.makeDirectory(join(world.root, 'outside')) });
    },
  },
  {
    first: 'error outside_own_repository', second: 'error directory_not_in_project',
    call: async (world, { hasFirst }) => {
      const root = await world.createSession('Root', { projectId: world.createProject() });
      return world.spawn(root, hasFirst ? { directory: world.makeDirectory(join(world.root, 'outside')) } : {});
    },
  },
  {
    first: 'error directory_not_in_project', second: 'error spawn_raced',
    call: async (world, { hasFirst }) => {
      const root = await world.createSession('Root', hasFirst ? { projectId: world.createProject() } : {});
      const directory = world.worktree('requested');
      duringTheChecks(() => swapForLink(world, directory));
      return world.spawn(root, { directory });
    },
  },
  {
    first: 'error spawn_raced', second: 'error session_closed',
    call: async (world, { hasFirst }) => {
      const root = await world.createSession('Root');
      const directory = world.worktree('requested');
      duringTheChecks(async () => {
        if (hasFirst) swapForLink(world, directory);
        await world.sessions.close(root.id);
      });
      return world.spawn(root, { directory });
    },
  },
  {
    first: 'error session_closed', second: 'error duplicate_child',
    call: async (world, { hasFirst }) => {
      const root = await world.createSession('Root');
      duringTheChecks(async () => {
        if (hasFirst) await world.sessions.close(root.id);
        await world.createSession('Builder', { parentId: root.id });
      });
      return world.spawn(root);
    },
  },
  {
    first: 'error duplicate_child', second: 'error children_cap: manager children cap reached (1/1)',
    call: async (world, { hasFirst }) => {
      const manager = await world.createManager();
      duringTheChecks(() => world.createSession(hasFirst ? 'Builder' : 'Reviewer', { parentId: manager.id }));
      return world.spawn(manager);
    },
  },
  {
    first: 'error children_cap: manager children cap reached (1/1)', second: 'error base_not_read',
    call: async (world, { hasFirst }) => {
      const manager = await world.createManager({ hasReadBase: false });
      if (hasFirst) await world.createSession('Reviewer', { parentId: manager.id });
      return world.spawn(manager);
    },
  },
  {
    first: 'error base_not_read', second: 'error note_not_read',
    call: async (world, { hasFirst }) => world.spawn(await world.createManager({ hasReadBase: !hasFirst, hasUnreadMissionNote: true })),
  },
];

describe('create_session: order of the refusals', () => {
  it.each(pairs)('answers "$first" ahead of "$second"', async ({ first, second, call }) => {
    const withBoth = await call(await bootWorld(), { hasFirst: true });
    gitCheck.beforeEachCall = () => undefined;
    vi.restoreAllMocks();
    const withSecondOnly = await call(await bootWorld(), { hasFirst: false });

    expect(withBoth.text).toContain(first);
    expect(withSecondOnly.text).toContain(second);
    expect([withBoth.isError, withSecondOnly.isError]).toEqual([true, true]);
  });

  it('spawns for a gemini-cli manager that names no model, its harness having no tier aliases', async () => {
    const world = await bootWorld();
    const manager = await world.createManager({ harness: 'gemini-cli' });

    const result = await world.spawn(manager, { model: undefined });

    expect(result.isError).toBe(false);
    expect(world.liveChildrenOf(manager)).toHaveLength(1);
  });

  it('refuses a claude-cli manager that names no model, leaving its single child slot free', async () => {
    const world = await bootWorld();
    const manager = await world.createManager({ harness: 'claude-cli' });
    const launchesBefore = world.launchCount();

    const refusal = await world.spawn(manager, { model: undefined });

    expect(refusal.text).toContain('error invalid_body: a manager must name the model of its child');
    expect(world.liveChildrenOf(manager)).toHaveLength(0);
    expect(world.launchCount()).toBe(launchesBefore);
    const retry = await world.spawn(manager);
    expect(retry.isError).toBe(false);
    expect(world.liveChildrenOf(manager)).toHaveLength(1);
  });

  it('launches nothing when the last refusal, note_not_read, is the only one', async () => {
    const world = await bootWorld();
    const manager = await world.createManager({ hasUnreadMissionNote: true });
    const launchesBefore = world.launchCount();

    const result = await world.spawn(manager);

    expect(result.text).toContain('error note_not_read');
    expect(world.launchCount()).toBe(launchesBefore);
  });
});

describe('create_session: two concurrent calls of the same caller', () => {
  /** Holds both handlers once their repository check has returned, so both go on in the same tick: runs `beforeRelease`, then releases them. */
  const holdBothAtTheChecks = (beforeRelease: () => void = () => undefined) => {
    let arrivals = 0;
    let release!: () => void;
    const bothArrived = new Promise<void>((resolve) => { release = resolve; });
    gitCheck.afterEachCall = async () => {
      arrivals += 1;
      if (arrivals === 2) {
        beforeRelease();
        release();
      }
      await bothArrived;
    };
  };

  const spawnTwice = async (world: World, caller: Session, names: [string, string], args: Record<string, unknown> = {}) => {
    const [firstClient, secondClient] = [await world.clientOf(caller), await world.clientOf(caller)];
    const results = await Promise.all([world.spawnAs(firstClient, { ...args, name: names[0] }), world.spawnAs(secondClient, { ...args, name: names[1] })]);
    return results.map((result) => (result.isError ? result.text.split(':')[0]! : 'created')).sort();
  };

  /** Expires the cached binary answer and holds every later probe until `answerOnceAsked` sees the expected number of them. */
  const expireIntoHeldProbes = (world: World) => {
    const held: (() => void)[] = [];
    let onProbeAsked: () => void = () => undefined;
    world.clock.now += BINARY_HEALTH_CACHE_MS;
    world.versionProbe.run = () => new Promise((resolve) => {
      held.push(() => resolve({ exitCode: 0, stdout: '1.0.0', stderr: '' }));
      onProbeAsked();
    });
    return {
      answerOnceAsked: async (probeCount: number, beforeAnswer: () => unknown = () => undefined) => {
        // An event, not a poll: the calls reach the probe only after MCP connects and git processes, which take seconds under load.
        await new Promise<void>((resolve) => {
          onProbeAsked = () => { if (held.length >= probeCount) resolve(); };
          onProbeAsked();
        });
        expect(held).toHaveLength(probeCount);
        await beforeAnswer();
        for (const answer of held) answer();
      },
    };
  };

  /** Two concurrent calls whose binary answer expires during the checks, so both wait on a probe right before the insert. */
  const spawnTwiceAcrossAProbe = async (world: World, caller: Session, names: [string, string], args: Record<string, unknown> = {}) => {
    const probesExpired = new Promise<ReturnType<typeof expireIntoHeldProbes>>((resolve) => {
      holdBothAtTheChecks(() => resolve(expireIntoHeldProbes(world)));
    });
    const outcomes = spawnTwice(world, caller, names, args);
    const probes = await probesExpired;
    await probes.answerOnceAsked(2);
    return outcomes;
  };

  it('refuses the second as a duplicate once it sees the row of the first', async () => {
    const world = await bootWorld();
    const root = await world.createSession('Root');
    holdBothAtTheChecks();

    const outcomes = await spawnTwice(world, root, ['Builder', 'Builder']);

    expect(outcomes).toEqual(['created', 'error duplicate_child']);
    expect(world.liveChildrenOf(root)).toHaveLength(1);
  });

  it('refuses the second on the children cap while the binary answer is still cached', async () => {
    const world = await bootWorld();
    const manager = await world.createManager();
    world.harness.binary = '/fake/bin/agent';
    holdBothAtTheChecks();

    const outcomes = await spawnTwice(world, manager, ['Builder', 'Reviewer']);

    expect(outcomes).toEqual(['created', 'error children_cap']);
    expect(world.liveChildrenOf(manager)).toHaveLength(1);
  });

  it('refuses the second on the children cap when the cached binary answer expires during the checks', async () => {
    const world = await bootWorld();
    const manager = await world.createManager();
    world.harness.binary = '/fake/bin/agent';

    const outcomes = await spawnTwiceAcrossAProbe(world, manager, ['Builder', 'Reviewer']);

    expect(outcomes).toEqual(['created', 'error children_cap']);
    expect(world.liveChildrenOf(manager)).toHaveLength(1);
  });

  const warnedOnly = { noteNotReadEnforcement: 'warn_only', baseNotReadEnforcement: 'warn_only' } as const;
  const unreadManager = { hasReadBase: false, hasUnreadMissionNote: true };
  const warningLinesAbout = (subject: string) => vi.mocked(console.warn).mock.calls.filter(([line]) => String(line).includes(subject));

  it('journals and logs the warnings of the winning call alone', async () => {
    const world = await bootWorld(warnedOnly);
    const manager = await world.createManager(unreadManager);
    world.harness.binary = '/fake/bin/agent';

    const outcomes = await spawnTwiceAcrossAProbe(world, manager, ['Builder', 'Reviewer']);

    expect(outcomes).toEqual(['created', 'error children_cap']);
    expect(world.denialJournal.record).toHaveBeenCalledTimes(1);
    expect(warningLinesAbout('mission note in full')).toHaveLength(1);
    expect(warningLinesAbout('current manager base')).toHaveLength(1);
  });

  it('records the warnings of a sub-manager that runs although its registration fails', async () => {
    const world = await bootWorld(warnedOnly);
    const manager = await world.createManager(unreadManager);
    vi.spyOn(ManagerRepository.prototype, 'insert').mockImplementation(() => { throw new Error('insert failed'); });

    const result = await world.spawn(manager, { manager: MANAGER_SPEC });

    expect(result.isError).toBe(true);
    expect(world.liveChildrenOf(manager)).toHaveLength(1);
    expect(world.denialJournal.record).toHaveBeenCalledTimes(1);
    expect(warningLinesAbout('mission note in full')).toHaveLength(1);
    expect(warningLinesAbout('current manager base')).toHaveLength(1);
  });

  it('refuses the second sub-manager on the children cap when the cached binary answer expires during the checks', async () => {
    const world = await bootWorld();
    const manager = await world.createManager();
    world.harness.binary = '/fake/bin/agent';

    const outcomes = await spawnTwiceAcrossAProbe(world, manager, ['Builder', 'Reviewer'], { manager: MANAGER_SPEC });

    expect(outcomes).toEqual(['created', 'error children_cap']);
    expect(world.liveChildrenOf(manager)).toHaveLength(1);
  });

  it('refuses the second as a duplicate when the cached binary answer expires during the checks', async () => {
    const world = await bootWorld();
    const root = await world.createSession('Root');
    world.harness.binary = '/fake/bin/agent';

    const outcomes = await spawnTwiceAcrossAProbe(world, root, ['Builder', 'Builder']);

    expect(outcomes).toEqual(['created', 'error duplicate_child']);
    expect(world.liveChildrenOf(root)).toHaveLength(1);
  });

  it('creates no child for a caller closed while the binary probe is pending', async () => {
    const world = await bootWorld();
    const root = await world.createSession('Root');
    world.harness.binary = '/fake/bin/agent';
    const probesExpired = new Promise<ReturnType<typeof expireIntoHeldProbes>>((resolve) => {
      duringTheChecks(() => resolve(expireIntoHeldProbes(world)));
    });
    const launchesBefore = world.launchCount();

    const spawned = world.spawn(root);
    const probes = await probesExpired;
    await probes.answerOnceAsked(1,() => world.sessions.close(root.id));
    const result = await spawned;

    expect(result.text).toContain('error session_closed');
    expect(world.liveChildrenOf(root)).toHaveLength(0);
    expect(world.launchCount()).toBe(launchesBefore);
  });
});
