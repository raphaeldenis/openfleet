import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, delimiter, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { MANAGER_ROLE, type RemovedWorktree, type WorktreeList, type WorktreeRefusalReason } from '@openfleet/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LONG_WALL_CLOCK_WAIT_MS } from '../__testing__/wallClockWait.js';
import { startServer } from '../api/server.js';
import { openDatabase } from '../db/database.js';
import { EventBus } from '../events/eventBus.js';
import { ApprovalService } from '../governance/approvalService.js';
import { DiskGuard, GIB } from '../diskGuard/diskGuard.js';
import { terminateRunningGitGroups } from '../git/processGroupGit.js';
import { creatingProjectOf, writeProjectMarker } from '../git/worktreeProjectMarker.js';
import { createWorktree } from '../git/worktrees.js';
import { makeRepo } from '../git/testRepo.js';
import { FakeHarness } from '../harness/fakeHarness.js';
import { newId } from '../ids.js';
import { ManagerRepository } from '../managers/managerRepository.js';
import { ManagerService } from '../managers/managerService.js';
import { PulseScheduler } from '../managers/pulseScheduler.js';
import { DEFAULT_MODEL_TABLE } from '../models.js';
import { DocsFolderService } from '../notes/docsFolderService.js';
import { expandMentions } from '../notes/mentionExpander.js';
import { nodeDocsFolderFs } from '../notes/nodeDocsFolderFs.js';
import { NoteRepository } from '../notes/noteRepository.js';
import { NoteService } from '../notes/noteService.js';
import { childEnvironmentForGit } from '../process/childEnvironment.js';
import { ProjectRepository } from '../projects/projectRepository.js';
import { SessionService } from '../sessions/sessionService.js';
import { DataStoreRepository } from '../stores/dataStoreRepository.js';
import { DataStoreService } from '../stores/dataStoreService.js';
import { createTempDirTracker } from '../tempDirTracker.js';
import { WorktreeGcStateRepository, type WorktreeGcRecord } from '../worktrees/worktreeGcStateRepository.js';
import { WorktreeGrowthGuard, type WorktreeGrowthWarning } from '../worktrees/worktreeGrowthGuard.js';
import { WorkingStateService } from '../workingState/workingStateService.js';
import { WorktreeService } from '../worktrees/worktreeService.js';
import { createMcpHandler } from './mcpServer.js';
import { knowledgeSearchFor } from './knowledgeTools.testkit.js';
import { governanceQueueFor } from '../governance/governanceQueueFor.testkit.js';

const tempDirs = createTempDirTracker();

let server: Awaited<ReturnType<typeof startServer>>;
let sessions: SessionService;
let projects: ProjectRepository;
let harness: FakeHarness;
let worktreesRoot: string;
let repoPath: string;
let projectId: string;
let leadToken: string;
let gcState: WorktreeGcStateRepository;
const disk = { freeGiB: 100 };
let removableWorktreeCount: number;
let growthAnnouncements: WorktreeGrowthWarning[];

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, env: childEnvironmentForGit(process.env), encoding: 'utf8' });

async function connect(token: string) {
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}
type ToolResult = { content: { text: string }[]; isError?: boolean };
const textOf = (result: unknown): string => (result as ToolResult).content[0]!.text;
const DESTRUCTIVE_ADVICE = /delete|unlock|chmod|force|writable|git worktree remove/i;
const jsonOf = <T = Record<string, unknown>>(result: unknown): T => JSON.parse(textOf(result)) as T;
const isError = (result: unknown): boolean => (result as ToolResult).isError === true;

const tokenOfLaunch = (index: number): string => harness.launches[index]!.mcpToken;
async function startSession(options: { directory: string; role?: string; parentId?: string; projectId?: string }): Promise<{ id: string; token: string }> {
  const session = await sessions.create({ directory: options.directory, name: `S${harness.launches.length}`, harness: 'fake', emoji: '🤖', role: options.role, parentId: options.parentId, projectId: options.projectId });
  return { id: session.id, token: tokenOfLaunch(harness.launches.length - 1) };
}

function aHookScript(body: string, mode = 0o700): string {
  const path = join(tempDirs.make('of-mcp-hook-'), 'hook.sh');
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, mode);
  return path;
}
const configureHook = (script: string, timeoutSeconds?: number) => projects.update(projectId, { postCreateHookScript: script, ...(timeoutSeconds !== undefined && { postCreateHookTimeoutSeconds: timeoutSeconds }) });
const aWorktree = async (branchName: string): Promise<string> => realpathSync((await createWorktree({ repoPath, branchName, worktreesRoot })).path);
const aMarkedWorktree = async (branchName: string): Promise<string> => {
  const worktreePath = await aWorktree(branchName);
  await writeProjectMarker({ worktreePath, projectId });
  return worktreePath;
};

beforeEach(async () => {
  const db = openDatabase(':memory:');
  const bus = new EventBus();
  harness = new FakeHarness();
  worktreesRoot = realpathSync(tempDirs.make('of-mcp-wt-'));
  disk.freeGiB = 100;
  const diskGuard = new DiskGuard({ probe: () => disk.freeGiB * GIB, thresholds: { minFreeGiB: 20, rearmFreeGiB: 25 }, watchedPaths: [worktreesRoot], onLow: () => {} });
  removableWorktreeCount = 0;
  growthAnnouncements = [];
  const worktreeGrowth = new WorktreeGrowthGuard({
    state: { listOfRepository: () => Array.from({ length: removableWorktreeCount }, (_, index) => ({ decision: 'removable', worktreePath: `/worktree-${index}` }) as WorktreeGcRecord) },
    listedWorktreePathsOf: async () => Array.from({ length: removableWorktreeCount }, (_, index) => `/worktree-${index}`),
    projects: { get: (id) => projects.get(id) }, heal: async () => {}, repositoryRootOf: async (directory) => directory, limit: 2,
    announce: (warning) => growthAnnouncements.push(warning), creatingProjectOf: async () => projectId,
  });
  gcState = new WorktreeGcStateRepository(db);
  sessions = new SessionService({ db, bus, harnesses: [harness], baseUrl: 'http://127.0.0.1:0', worktreesRoot, submitKeystrokeDelayMs: 0, diskGuard, worktreeGrowth });
  const managerRepo = new ManagerRepository(db);
  const pulseScheduler = new PulseScheduler({ managers: managerRepo, sessions, bus });
  const managers = new ManagerService({ managers: managerRepo, sessions, bus, scheduler: pulseScheduler });
  const approvals = new ApprovalService({ db, bus });
  const storeRepo = new DataStoreRepository(db);
  const stores = new DataStoreService({ repo: storeRepo, db, clock: () => new Date().toISOString(), newId });
  projects = new ProjectRepository(db);
  const noteRepo = new NoteRepository(db);
  const notes = new NoteService({ repo: noteRepo, db, expandMentions, clock: () => new Date().toISOString(), newId });
  const docs = new DocsFolderService({ notes, noteRepo, projects, fs: nodeDocsFolderFs, clock: () => new Date().toISOString() });
  const modelTable = { ...DEFAULT_MODEL_TABLE };
  server = await startServer({
    host: '127.0.0.1', port: 0, adminToken: 'admin', sessions, approvals, managers, pulseScheduler, bus, modelTable, modelConfigPath: '/tmp/of-unused/config.json',
    mcp: createMcpHandler({ knowledgeSearch: knowledgeSearchFor(db), governanceQueue: governanceQueueFor(db),
      sessions, approvals, managers, pulseScheduler, modelTable, stores, storeRepo, notes, noteRepo, docs, projects, worktreesRoot, worktreeGcState: gcState,
      workingStates: new WorkingStateService({ db, clock: () => new Date().toISOString(), stateRoot: tempDirs.make('of-mcp-state-'), maxBytes: 6144 }),
    }),
  });
  projectId = newId();
  projects.insert({ id: projectId, name: 'Fleet', docsFolderPath: null, createdAt: 'now' });
  repoPath = realpathSync(makeRepo());
  leadToken = (await startSession({ directory: repoPath, projectId })).token;
});
afterEach(async () => {
  await sessions.closeAll();
  await server.close();
  tempDirs.removeAll();
});

describe('the project marker of the worktrees the daemon creates', () => {
  it('names the project of the caller of create_worktree', async () => {
    const created = await (await connect(leadToken)).callTool({ name: 'create_worktree', arguments: { repo_path: repoPath, branch_name: 'task/marked' } });

    expect(await creatingProjectOf({ worktreePath: jsonOf<{ path: string }>(created).path })).toBe(projectId);
  });

  it('names the project of a session created in a new worktree', async () => {
    const session = await sessions.createInWorktree({ repoPath, branchName: 'task/session-marked', directory: repoPath, name: 'Marked', harness: 'fake', emoji: '🤖', projectId });

    expect(await creatingProjectOf({ worktreePath: session.directory })).toBe(projectId);
  });
});

describe('remove_worktree, when the folder goes away just before the removal', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('tells the agent to leave it to a human, not what a human is told to check', async () => {
    const linked = await aMarkedWorktree('task/gone-before-git');
    const removeFromRepository = WorktreeService.prototype.removeFromRepository;
    vi.spyOn(WorktreeService.prototype, 'removeFromRepository').mockImplementation(function (this: WorktreeService, repo, path, guards) {
      return removeFromRepository.call(this, repo, path, { ...guards, afterChecks: () => renameSync(path, `${path}-away`) });
    });

    const result = await (await connect(leadToken)).callTool({ name: 'remove_worktree', arguments: { repo_path: repoPath, path: linked } });

    expect(textOf(result)).toContain('the worktree folder is not there now: nothing was removed. (reason: missing) Do not commit, remove or change anything there. Leave it and tell a human.');
    expect(textOf(result)).not.toContain('mounted');
  });
});

describe('remove_worktree, while the worktrees root cannot be reached', () => {
  it('tells the agent the state is unknown and to leave it to a human', async () => {
    const linked = await aMarkedWorktree('task/root-away');
    const client = await connect(leadToken);
    renameSync(worktreesRoot, `${worktreesRoot}-away`);

    let result: unknown;
    try {
      result = await client.callTool({ name: 'remove_worktree', arguments: { repo_path: repoPath, path: linked } });
    } finally {
      renameSync(`${worktreesRoot}-away`, worktreesRoot);
    }

    expect(textOf(result)).toBe('error constraint_violation: OpenFleet cannot reach its worktrees folder for now (permissions, an unmounted volume, or a renamed, missing or empty folder), so the state of this worktree is unknown. Nothing was removed. (reason: removal_refused) Do not remove or prune anything: leave it and tell a human. (retry: never)');
    expect(existsSync(linked)).toBe(true);
    expect(git(repoPath, 'worktree', 'list', '--porcelain')).toContain(linked);
  });
});

describe('the recorded state of a path OpenFleet removes or creates a worktree at', () => {
  const recordRefusedRemovalAt = (worktreePath: string): void =>
    gcState.save({ worktreePath, repoPath, branch: 'task/recorded', githubRepository: '', decision: 'to_triage', reason: 'removal_refused', decidedAt: 'now' });

  it('is forgotten once remove_worktree removes the worktree', async () => {
    const linked = await aMarkedWorktree('task/recorded');
    recordRefusedRemovalAt(linked);

    await (await connect(leadToken)).callTool({ name: 'remove_worktree', arguments: { repo_path: repoPath, path: linked } });

    expect(existsSync(linked)).toBe(false);
    expect(gcState.get(linked)).toBeUndefined();
  });

  it('is forgotten once create_worktree creates a worktree there', async () => {
    const path = join(worktreesRoot, 'task-recorded');
    recordRefusedRemovalAt(path);

    await (await connect(leadToken)).callTool({ name: 'create_worktree', arguments: { repo_path: repoPath, branch_name: 'task/recorded' } });

    expect(gcState.get(path)).toBeUndefined();
  });

  it('is forgotten once a session is created in a new worktree there', async () => {
    const path = join(worktreesRoot, 'task-recorded');
    recordRefusedRemovalAt(path);

    await sessions.createInWorktree({ repoPath, branchName: 'task/recorded', directory: repoPath, name: 'Recorded', harness: 'fake', emoji: '🤖', projectId });

    expect(gcState.get(path)).toBeUndefined();
  });
});

describe('create_worktree and the project post-create hook', () => {
  const createWorktreeTool = async (branchName: string, token = leadToken) =>
    (await connect(token)).callTool({ name: 'create_worktree', arguments: { repo_path: repoPath, branch_name: branchName } });

  it('answers path and branch alone, without a warnings field, when no hook is configured', async () => {
    const result = await createWorktreeTool('task/plain');

    expect(isError(result)).toBe(false);
    expect(jsonOf(result)).toEqual({ path: join(worktreesRoot, 'task-plain'), branch: 'task/plain' });
  });

  it('gives the new worktree the git hooks directory of the repository', async () => {
    git(repoPath, 'config', 'core.hooksPath', '.husky/_');
    mkdirSync(join(repoPath, '.husky', '_'), { recursive: true });
    writeFileSync(join(repoPath, '.husky', '_', 'pre-push'), '#!/bin/sh\n');

    const result = await createWorktreeTool('task/hooks');

    expect(jsonOf(result)).toEqual({ path: join(worktreesRoot, 'task-hooks'), branch: 'task/hooks' });
    expect(existsSync(join(worktreesRoot, 'task-hooks', '.husky', '_', 'pre-push'))).toBe(true);
  });

  it('still creates the worktree and reports hooks_path_missing when the repository has no hooks directory to give', async () => {
    git(repoPath, 'config', 'core.hooksPath', '.husky/_');

    const result = await createWorktreeTool('task/no-hooks');

    expect(isError(result)).toBe(false);
    expect(jsonOf<{ warnings: unknown[] }>(result).warnings).toEqual([{ type: 'hooks_path_missing', hooksPath: '.husky/_' }]);
    expect(existsSync(join(worktreesRoot, 'task-no-hooks', '.git'))).toBe(true);
  });

  it('runs the project hook inside the new worktree and answers no warning when it succeeds', async () => {
    const marker = join(tempDirs.make('of-mcp-out-'), 'cwd.txt');
    configureHook(aHookScript(`pwd -P > "${marker}"\nenv | grep '^OPENFLEET_' >> "${marker}"`));

    const result = await createWorktreeTool('task/hooked');

    expect(jsonOf(result)).toEqual({ path: join(worktreesRoot, 'task-hooked'), branch: 'task/hooked' });
    const [workingDirectory, ...variables] = readFileSync(marker, 'utf8').trim().split('\n');
    expect(workingDirectory).toBe(realpathSync(join(worktreesRoot, 'task-hooked')));
    expect(variables).toContain('OPENFLEET_BRANCH=task/hooked');
    expect(variables).toContain(`OPENFLEET_PROJECT_ID=${projectId}`);
  });

  it('still creates the worktree and reports a warning when the hook exits non-zero', async () => {
    configureHook(aHookScript('echo "npm install failed" >&2\nexit 3'));

    const result = await createWorktreeTool('task/failing');

    expect(isError(result)).toBe(false);
    const created = jsonOf<{ path: string; branch: string; warnings: { type: string; reason: string; exitCode: number; outputTail: string }[] }>(result);
    expect(created).toMatchObject({ path: join(worktreesRoot, 'task-failing'), branch: 'task/failing' });
    expect(created.warnings).toEqual([{ type: 'post_create_hook_failed', reason: 'exit_nonzero', exitCode: 3, outputTail: expect.stringContaining('npm install failed') }]);
    expect(existsSync(join(created.path, '.git'))).toBe(true);
  });

  it('still creates the worktree and reports a timeout when the hook runs past its timeout', async () => {
    configureHook(aHookScript('sleep 30'), 1);

    const result = await createWorktreeTool('task/slow');

    expect(isError(result)).toBe(false);
    expect(jsonOf<{ warnings: { reason: string }[] }>(result).warnings).toMatchObject([{ reason: 'timeout' }]);
    expect(existsSync(join(worktreesRoot, 'task-slow', '.git'))).toBe(true);
  }, 20_000);

  it('still creates the worktree and reports not_found when the configured script has gone', async () => {
    const script = aHookScript('exit 0');
    configureHook(script);
    rmSync(script);

    const result = await createWorktreeTool('task/gone');

    expect(isError(result)).toBe(false);
    expect(jsonOf<{ warnings: { reason: string }[] }>(result).warnings).toMatchObject([{ reason: 'not_found' }]);
    expect(existsSync(join(worktreesRoot, 'task-gone', '.git'))).toBe(true);
  });

  it('still creates the worktree and reports not_executable when the script lost its execute bit', async () => {
    const script = aHookScript('exit 0');
    configureHook(script);
    chmodSync(script, 0o600);

    const result = await createWorktreeTool('task/noexec');

    expect(isError(result)).toBe(false);
    expect(jsonOf<{ warnings: { reason: string }[] }>(result).warnings).toMatchObject([{ reason: 'not_executable' }]);
    expect(existsSync(join(worktreesRoot, 'task-noexec', '.git'))).toBe(true);
  });

  it('does not run the hook of a project the caller does not belong to', async () => {
    const marker = join(tempDirs.make('of-mcp-out-'), 'ran.txt');
    configureHook(aHookScript(`touch "${marker}"`));
    const outsider = await startSession({ directory: repoPath });

    await createWorktreeTool('task/outsider', outsider.token);

    expect(existsSync(marker)).toBe(false);
  });

  describe('with base_ref', () => {
    const createFromBaseRef = async (branchName: string, baseRef: string) =>
      (await connect(leadToken)).callTool({ name: 'create_worktree', arguments: { repo_path: repoPath, branch_name: branchName, base_ref: baseRef } });
    const anIntegrationBranchAhead = (): string => {
      git(repoPath, 'branch', 'integration');
      git(repoPath, 'checkout', 'integration');
      git(repoPath, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '-m', 'integration work');
      git(repoPath, 'checkout', 'main');
      return git(repoPath, 'rev-parse', 'integration').trim();
    };

    it('starts the worktree at the commit of the given branch', async () => {
      const integrationSha = anIntegrationBranchAhead();

      const result = await createFromBaseRef('task/based', 'integration');

      expect(isError(result)).toBe(false);
      expect(git(jsonOf<{ path: string }>(result).path, 'rev-parse', 'HEAD').trim()).toBe(integrationSha);
    });

    it.each(['no-such-ref', '', '-x', 'main\nintegration'])('refuses the base_ref %j with invalid_body, no path in the message, and creates nothing', async (baseRef) => {
      const result = await createFromBaseRef('task/refused', baseRef);

      expect(isError(result)).toBe(true);
      expect(textOf(result)).toContain('error invalid_body');
      expect(textOf(result)).toContain('base_ref');
      expect(textOf(result)).not.toContain(repoPath);
      expect(existsSync(join(worktreesRoot, 'task-refused'))).toBe(false);
    });
  });

  it('does not run the hook when the worktree could not be created', async () => {
    const marker = join(tempDirs.make('of-mcp-out-'), 'ran.txt');
    configureHook(aHookScript(`touch "${marker}"`));
    await createWorktreeTool('task/twice');
    rmSync(marker, { force: true });

    const second = await createWorktreeTool('task/twice');

    expect(isError(second)).toBe(true);
    expect(textOf(second)).toContain('worktree_exists');
    expect(existsSync(marker)).toBe(false);
  });
});

describe('the growth guard on create_worktree', () => {
  const createWorktreeTool = async (branchName: string) =>
    (await connect(leadToken)).callTool({ name: 'create_worktree', arguments: { repo_path: repoPath, branch_name: branchName } });

  it('answers path and branch alone below the limit', async () => {
    removableWorktreeCount = 1;

    expect(jsonOf(await createWorktreeTool('task/below'))).toEqual({ path: join(worktreesRoot, 'task-below'), branch: 'task/below' });
  });

  it('creates the worktree at the limit when the project removal is off, with a growthWarning of count, limit and repository name', async () => {
    removableWorktreeCount = 2;

    const result = await createWorktreeTool('task/at-limit');

    expect(isError(result)).toBe(false);
    expect(jsonOf(result)).toEqual({ path: join(worktreesRoot, 'task-at-limit'), branch: 'task/at-limit', growthWarning: { removableCount: 2, limit: 2, repo: basename(repoPath) } });
    expect(growthAnnouncements).toHaveLength(1);
  });

  it('refuses with worktree_growth_limit at the limit when the project removal is on, before any directory or branch', async () => {
    removableWorktreeCount = 2;
    projects.update(projectId, { worktreeAutoRemoval: true });

    const result = await createWorktreeTool('task/refused');

    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('worktree_growth_limit');
    expect(existsSync(join(worktreesRoot, 'task-refused'))).toBe(false);
    expect(git(repoPath, 'branch', '--list', 'task/refused')).toBe('');
  });
});

describe('a create_worktree stopped before it ends', () => {
  const AGENT_ADVICE = 'Do not commit, remove or change anything there. Leave it and tell a human. Retry once with a new branch name (if the branch existed, use it as base_ref). If that stops too, stop and tell a human.';
  const postCheckoutHook = () => join(repoPath, '.git', 'hooks', 'post-checkout');

  /** Calls create_worktree and stops git while its post-checkout hook runs, as a stopping daemon does. */
  async function interruptedCreation(branchName: string, { baseRef }: { baseRef?: string } = { baseRef: 'main' }) {
    const hookStarted = join(tempDirs.make('of-mcp-out-'), 'started');
    writeFileSync(postCheckoutHook(), `#!/bin/sh\ntouch "${hookStarted}"\nexec sleep 60\n`);
    chmodSync(postCheckoutHook(), 0o755);
    const client = await connect(leadToken);

    const creation = client.callTool({ name: 'create_worktree', arguments: { repo_path: repoPath, branch_name: branchName, ...(baseRef && { base_ref: baseRef }) } });
    await vi.waitFor(() => expect(existsSync(hookStarted)).toBe(true), { timeout: LONG_WALL_CLOCK_WAIT_MS });
    terminateRunningGitGroups();

    return { client, result: await creation };
  }

  it('tells the agent to leave what is left to a human, whom remove_worktree cannot replace', async () => {
    const { client, result } = await interruptedCreation('task/stopped');
    const leftover = join(worktreesRoot, 'task-stopped');

    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('git_unavailable');
    expect(textOf(result)).toContain(AGENT_ADVICE);
    expect(textOf(result)).not.toMatch(DESTRUCTIVE_ADVICE);
    const removal = await client.callTool({ name: 'remove_worktree', arguments: { path: leftover } });
    expect(textOf(removal)).toContain('project_unverified');
    expect(existsSync(join(leftover, '.git'))).toBe(true);
  }, LONG_WALL_CLOCK_WAIT_MS + 15_000);

  it('can be retried on a new branch from the existing one, while what is left stays', async () => {
    git(repoPath, 'checkout', '-b', 'task/existing');
    git(repoPath, 'commit', '--allow-empty', '-m', 'existing work');
    git(repoPath, 'checkout', 'main');
    const { client } = await interruptedCreation('task/existing', {});
    writeFileSync(postCheckoutHook(), '#!/bin/sh\n');

    const retry = await client.callTool({ name: 'create_worktree', arguments: { repo_path: repoPath, branch_name: 'task/retry', base_ref: 'task/existing' } });

    expect(isError(retry)).toBe(false);
    expect(git(jsonOf<{ path: string }>(retry).path, 'rev-parse', 'HEAD')).toBe(git(repoPath, 'rev-parse', 'task/existing'));
    expect(existsSync(join(worktreesRoot, 'task-existing', '.git'))).toBe(true);
  }, LONG_WALL_CLOCK_WAIT_MS + 15_000);

  it('serves the whole advice for a very long folder name, cutting the message before it', async () => {
    const { result } = await interruptedCreation(`task/${'a'.repeat(150)}`);

    expect(textOf(result)).toContain(`… ${AGENT_ADVICE} (retry: never)`);
  }, LONG_WALL_CLOCK_WAIT_MS + 15_000);

  it('leaves another git_unavailable its own advice', async () => {
    // Git still answers where the repository is, and fails when it looks a branch up.
    writeFileSync(join(repoPath, '.git', 'packed-refs'), 'not a packed-refs file\n');

    const result = await (await connect(leadToken)).callTool({ name: 'create_worktree', arguments: { repo_path: repoPath, branch_name: 'task/unread' } });

    expect(textOf(result)).toContain('git failed while reading the repository.');
    expect(textOf(result)).toContain('Check that git is installed and runs on this repository');
    expect(textOf(result)).not.toContain('Leave it and tell a human');
  });
});

describe('the disk guard on the worktree tools', () => {
  it('refuses create_worktree under the threshold with disk_space_low and creates nothing', async () => {
    disk.freeGiB = 19.9;

    const result = await (await connect(leadToken)).callTool({ name: 'create_worktree', arguments: { repo_path: repoPath, branch_name: 'task/no-room' } });

    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('disk_space_low');
    expect(existsSync(join(worktreesRoot, 'task-no-room'))).toBe(false);
  });

  it('refuses create_session under the threshold with disk_space_low and spawns nothing', async () => {
    disk.freeGiB = 5;
    const launchesBefore = harness.launches.length;

    const result = await (await connect(leadToken)).callTool({ name: 'create_session', arguments: { directory: await aWorktree('task/child-dir'), name: 'child' } });

    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('disk_space_low');
    expect(harness.launches).toHaveLength(launchesBefore);
  });

  it('still removes a worktree under the threshold: freeing space always works', async () => {
    const linked = await aMarkedWorktree('task/to-free');
    disk.freeGiB = 1;

    const result = await (await connect(leadToken)).callTool({ name: 'remove_worktree', arguments: { repo_path: repoPath, path: linked } });

    expect(isError(result)).toBe(false);
    expect(existsSync(linked)).toBe(false);
  });
});

describe('what a refused create_worktree tells its caller', () => {
  const refusals = [
    {
      code: 'disk_space_low',
      arrange: () => { disk.freeGiB = 5; },
      line: 'error disk_space_low: Disk space low: 5 GiB free, the threshold is 20 GiB. tell your manager, or whoever looks after this machine, that the disk is almost full, and retry once it is fixed (retry: later)',
    },
    {
      code: 'worktree_growth_limit',
      arrange: () => {
        removableWorktreeCount = 2;
        projects.update(projectId, { worktreeAutoRemoval: true });
      },
      line: () => `error worktree_growth_limit: Too many merged worktrees wait for removal in ${basename(repoPath)}: 2 removable, the limit is 2. tell your manager, or whoever looks after this machine, that merged worktrees wait for removal, and retry once it is fixed (retry: later)`,
    },
  ];

  it.each(refusals)('sends a $code refusal up to a manager or whoever looks after the machine',async ({ arrange, line }) => {
    arrange();

    const result = await (await connect(leadToken)).callTool({ name: 'create_worktree', arguments: { repo_path: repoPath, branch_name: 'task/zorbulax-refused' } });

    expect(textOf(result)).toBe(typeof line === 'function' ? line() : line);
    expect(textOf(result)).not.toMatch(DESTRUCTIVE_ADVICE);
  });
});

describe('list_worktrees', () => {
  it('lists the worktrees of the caller repository by default', async () => {
    const linked = await aWorktree('task/listed');
    const client = await connect(leadToken);

    const result = await client.callTool({ name: 'list_worktrees', arguments: {} });

    const list = jsonOf<WorktreeList>(result);
    expect(list.items.map((entry) => entry.path)).toEqual([repoPath, linked]);
    expect(list.items[1]).toMatchObject({ branch: 'task/listed', removable: true });
  });

  it('adds the pull request state, the decision and its reason to each worktree, null before the first pass', async () => {
    const decided = await aWorktree('task/decided');
    const undecided = await aWorktree('task/undecided');
    gcState.save({
      worktreePath: decided, repoPath, branch: 'task/decided', githubRepository: 'acme/widgets', decision: 'to_triage', reason: 'closed-unmerged', decidedAt: 'now',
      pullRequest: { number: 7, url: 'https://github.com/acme/widgets/pull/7', state: 'CLOSED', headSha: 'a'.repeat(40), seenAt: 'now' },
    });
    const client = await connect(leadToken);

    const list = jsonOf<WorktreeList>(await client.callTool({ name: 'list_worktrees', arguments: {} }));

    expect(list.items.find((entry) => entry.path === decided)).toMatchObject({ prState: 'CLOSED', decision: 'to_triage', reason: 'closed-unmerged' });
    expect(list.items.find((entry) => entry.path === undecided)).toMatchObject({ prState: null, decision: null, reason: null });
  });

  it('filters with query on repository, branch or path', async () => {
    await aWorktree('feature/alpha');
    await aWorktree('bugfix/beta');
    const client = await connect(leadToken);

    const result = await client.callTool({ name: 'list_worktrees', arguments: { query: 'ALPHA' } });

    expect(jsonOf<WorktreeList>(result).items.map((entry) => entry.branch)).toEqual(['feature/alpha']);
  });

  it('refuses the repository of someone else with outside_own_repository', async () => {
    const otherRepo = realpathSync(makeRepo());
    const client = await connect(leadToken);

    const result = await client.callTool({ name: 'list_worktrees', arguments: { repo_path: otherRepo } });

    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('error outside_own_repository');
  });
});

describe('remove_worktree', () => {
  const removeTool = async (token: string, path: string, repo = repoPath) =>
    (await connect(token)).callTool({ name: 'remove_worktree', arguments: { repo_path: repo, path } });

  const refusalHintOf = (result: unknown): string => /\(reason: project_unverified\) (.*) \(retry: /.exec(textOf(result))?.[1] ?? '';

  it.each([
    ['carries no project marker', async (_linked: string) => {}],
    ['is marked for another project', async (linked: string) => writeProjectMarker({ worktreePath: linked, projectId: newId() })],
  ])('refuses a worktree that %s with project_unverified, and keeps it', async (_case, mark) => {
    const linked = await aWorktree('task/unverified');
    await mark(linked);

    const result = await removeTool(leadToken, linked);

    expect(textOf(result)).toContain('error constraint_violation');
    expect(textOf(result)).not.toContain(linked);
    expect(existsSync(linked)).toBe(true);
    const hint = refusalHintOf(result);
    expect(hint).not.toBe('');
    expect(hint.length).toBeLessThan(200);
    expect(hint).not.toMatch(/delet|remov|forc|\brm\b|prune/i);
  });

  it('refuses a caller without a project with project_unverified, and keeps the worktree', async () => {
    const outsider = await startSession({ directory: repoPath });
    const linked = await aMarkedWorktree('task/no-project-caller');

    const result = await removeTool(outsider.token, linked);

    expect(textOf(result)).toContain('(reason: project_unverified)');
    expect(existsSync(linked)).toBe(true);
  });

  it('refuses a caller without a project a worktree that carries no project marker, with project_unverified', async () => {
    const outsider = await startSession({ directory: repoPath });
    const linked = await aWorktree('task/no-project-anywhere');

    const result = await removeTool(outsider.token, linked);

    expect(textOf(result)).toContain('(reason: project_unverified)');
    expect(existsSync(linked)).toBe(true);
  });

  it.each([
    ['dirty', (linked: string) => writeFileSync(join(linked, 'wip.txt'), 'x')],
    ['detached', (linked: string) => git(linked, 'checkout', '--detach')],
    ['locked', (linked: string) => git(repoPath, 'worktree', 'lock', linked)],
    ['without its .git file', (linked: string) => rmSync(join(linked, '.git'))],
    ['gone from disk', (linked: string) => rmSync(linked, { recursive: true })],
  ])('answers project_unverified, and nothing about its state, for a worktree of another project that is %s', async (_state, changeState) => {
    const linked = await aWorktree('task/of-another-project');
    await writeProjectMarker({ worktreePath: linked, projectId: newId() });
    await aWorktree('task/neighbour');
    changeState(linked);

    const result = await removeTool(leadToken, linked);

    expect(textOf(result)).toMatch(/^error constraint_violation: the daemon cannot confirm that your project created this worktree\. \(reason: project_unverified\) /);
    expect(textOf(result)).not.toMatch(/dirty|uncommitted|detached|locked|missing|\.git/);
  });

  it('does not name the live session of a worktree of another project', async () => {
    const linked = await aWorktree('task/busy-elsewhere');
    await writeProjectMarker({ worktreePath: linked, projectId: newId() });
    await startSession({ directory: linked });

    const result = await removeTool(leadToken, linked);

    expect(textOf(result)).toContain('(reason: project_unverified)');
    expect(textOf(result)).not.toContain('directory_in_use');
    expect(existsSync(linked)).toBe(true);
  });

  it('removes a worktree its own create_worktree made', async () => {
    const client = await connect(leadToken);
    const created = jsonOf<{ path: string }>(await client.callTool({ name: 'create_worktree', arguments: { repo_path: repoPath, branch_name: 'task/own' } }));

    const result = await removeTool(leadToken, created.path);

    expect(isError(result)).toBe(false);
    expect(existsSync(created.path)).toBe(false);
  });

  it('lets a root session remove a clean worktree, keeps the branch and answers what went', async () => {
    const linked = await aMarkedWorktree('task/clean');

    const result = await removeTool(leadToken, linked);

    expect(isError(result)).toBe(false);
    expect(jsonOf<RemovedWorktree>(result)).toEqual({ removed: linked, branch: 'task/clean', ignoredFileCount: 0 });
    expect(existsSync(linked)).toBe(false);
    expect(git(repoPath, 'branch', '--list', 'task/clean')).toContain('task/clean');
  });

  it('lets a manager remove a clean worktree of its own repository', async () => {
    const lead = await startSession({ directory: repoPath });
    const manager = await startSession({ directory: repoPath, role: MANAGER_ROLE, parentId: (await sessions.list().find((s) => s.name === 'S0'))!.id, projectId });
    const linked = await aMarkedWorktree('task/by-manager');

    const result = await removeTool(manager.token, linked);

    expect(isError(result)).toBe(false);
    expect(existsSync(linked)).toBe(false);
    expect(lead.id).toBeTruthy();
  });

  it('refuses a plain child session with not_a_manager and removes nothing', async () => {
    const lead = sessions.list().find((s) => s.name === 'S0')!;
    const child = await startSession({ directory: repoPath, parentId: lead.id });
    const linked = await aWorktree('task/by-child');

    const result = await removeTool(child.token, linked);

    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('error not_a_manager');
    expect(existsSync(linked)).toBe(true);
  });

  it('refuses the repository of someone else with outside_own_repository and removes nothing', async () => {
    const otherRepo = realpathSync(makeRepo());
    const foreign = realpathSync((await createWorktree({ repoPath: otherRepo, branchName: 'task/foreign', worktreesRoot })).path);

    const result = await removeTool(leadToken, foreign, otherRepo);

    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('error outside_own_repository');
    expect(existsSync(foreign)).toBe(true);
  });

  it('refuses a worktree used by a live session with directory_in_use', async () => {
    const linked = await aMarkedWorktree('task/busy');
    await startSession({ directory: linked });

    const result = await removeTool(leadToken, linked);

    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('error directory_in_use');
    expect(existsSync(linked)).toBe(true);
  });

  it('refuses a worktree that lost its .git file under a live session with project_unverified, not as missing', async () => {
    const linked = await aMarkedWorktree('task/busy-broken');
    await startSession({ directory: linked });
    rmSync(join(linked, '.git'));

    const result = await removeTool(leadToken, linked);

    expect(textOf(result)).toContain('(reason: project_unverified)');
    expect(textOf(result)).not.toContain('delete the directory');
  });

  it.each([
    ['dirty', (_linked: string) => undefined],
    ['detached', (linked: string) => git(linked, 'checkout', '--detach')],
    ['locked', (linked: string) => git(repoPath, 'worktree', 'lock', linked)],
  ])('refuses a %s worktree with constraint_violation naming the reason, and keeps it', async (reason, makeUnsafe) => {
    const linked = await aMarkedWorktree(`task/${reason}`);
    if (reason === 'dirty') writeFileSync(join(linked, 'wip.txt'), 'x');
    makeUnsafe(linked);

    const result = await removeTool(leadToken, linked);

    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('error constraint_violation');
    expect(textOf(result)).toContain(`reason: ${reason}`);
    expect(textOf(result)).not.toContain(linked);
    expect(existsSync(linked)).toBe(true);
  });

  it('refuses the main worktree', async () => {
    const result = await removeTool(leadToken, repoPath);

    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('reason: main');
    expect(existsSync(join(repoPath, '.git'))).toBe(true);
  });

  it('says plainly in the tool description that ignored files are deleted with the worktree', async () => {
    const client = await connect(leadToken);

    const { tools } = await client.listTools();
    const description = tools.find((tool) => tool.name === 'remove_worktree')?.description ?? '';

    expect(description).toMatch(/ignored files/i);
    expect(description).toContain('node_modules');
    expect(description).toContain('.env');
    expect(description).toMatch(/never deletes the branch/i);
  });
});

describe('what a refused remove_worktree tells an agent', () => {
  const LEAVE_IT = 'Do not commit, remove or change anything there. Leave it and tell a human.';
  const refusalTextFor = async (path: string) => textOf(await (await connect(leadToken)).callTool({ name: 'remove_worktree', arguments: { repo_path: repoPath, path } }));

  const readOnlyFolders: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const folder of readOnlyFolders.splice(0)) if (existsSync(folder)) chmodSync(folder, 0o755);
  });

  const LOCKED_ON_PURPOSE = 'It is locked so that it is kept: do not commit, remove or change anything there. Leave it and tell a human.';
  const UNVERIFIED_MESSAGE = 'the daemon cannot confirm that your project created this worktree.';
  const UNVERIFIED_HINT = 'Leave it in place and tell the human which worktree it is.';
  type RemovalRefusalReason = WorktreeRefusalReason | 'project_unverified';
  /** A missing worktree has no marker of its own to read, so it answers `project_unverified` instead of `missing`. */
  type AgentReadableReason = Exclude<RemovalRefusalReason, 'missing'>;

  const errorLine = (message: string, reason: RemovalRefusalReason, advice: string, code = 'constraint_violation') =>
    `error ${code}: ${message} (reason: ${reason}) ${advice} (retry: never)`;
  const adviceOf = (text: string): string => text.slice(text.indexOf('(reason: ')).replace(/^\(reason: \w+\) /, '');
  const stubGitWhoseRemovalRuns = (command: string) => {
    const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const binDirectory = tempDirs.make('of-mcp-failing-removal-');
    const script = ['#!/bin/sh', 'if [ "$1 $2" = "worktree remove" ]; then', `  ${command}`, 'fi', `exec "${realGit}" "$@"`, ''].join('\n');
    writeFileSync(join(binDirectory, 'git'), script, { mode: 0o755 });
    vi.stubEnv('PATH', `${binDirectory}${delimiter}${process.env['PATH']}`);
  };

  const aWorktreeOutsideTheRoot = (): string => {
    const path = join(realpathSync(tempDirs.make('of-mcp-elsewhere-')), 'zorbulax');
    git(repoPath, 'worktree', 'add', '-b', 'task/zorbulax-outside', path);
    return path;
  };
  const addSubmoduleTo = async (branchName: string): Promise<string> => {
    git(repoPath, '-c', 'protocol.file.allow=always', 'submodule', 'add', makeRepo(), 'zorbulax-module');
    git(repoPath, 'commit', '-m', 'add a submodule');
    const linked = await aMarkedWorktree(branchName);
    git(linked, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init');
    return linked;
  };
  const afterChange = async (branchName: string, change: (linked: string) => unknown): Promise<string> => {
    const linked = await aMarkedWorktree(branchName);
    await change(linked);
    return linked;
  };

  const refusals: Record<AgentReadableReason, { arrange: () => Promise<string>; line: string }> = {
    main: {
      arrange: async () => repoPath,
      line: errorLine('the main worktree cannot be removed.', 'main', 'This is the main checkout of the repository: leave it.'),
    },
    outside_root: {
      arrange: async () => aWorktreeOutsideTheRoot(),
      line: errorLine('only worktrees that OpenFleet created can be removed.', 'outside_root', LEAVE_IT),
    },
    project_unverified: {
      arrange: () => aWorktree('task/zorbulax-unmarked'),
      line: errorLine(UNVERIFIED_MESSAGE, 'project_unverified', UNVERIFIED_HINT),
    },
    locked: {
      arrange: () => afterChange('task/zorbulax-locked', (linked) => git(repoPath, 'worktree', 'lock', linked)),
      line: errorLine('the worktree is locked.', 'locked', LOCKED_ON_PURPOSE),
    },
    detached: {
      arrange: () => afterChange('task/zorbulax-detached', (linked) => git(linked, 'checkout', '--detach')),
      line: errorLine('the worktree has a detached HEAD: its commits would be lost.', 'detached', LEAVE_IT),
    },
    in_use: {
      arrange: () => afterChange('task/zorbulax-busy', (linked) => startSession({ directory: linked })),
      line: errorLine('a live session works in this worktree.', 'in_use', 'A live session works there. Close it only if it is your own child; otherwise leave it and tell a human.', 'directory_in_use'),
    },
    status_failed: {
      arrange: () => afterChange('task/zorbulax-unreadable', (linked) => writeFileSync(join(repoPath, '.git', 'worktrees', basename(linked), 'index'), 'zorbulax')),
      line: errorLine('the worktree state cannot be read.', 'status_failed', 'Check it with git status; if its state still cannot be read, leave it and tell a human.'),
    },
    dirty: {
      arrange: () => afterChange('task/zorbulax-dirty', (linked) => writeFileSync(join(linked, 'wip.txt'), 'x')),
      line: errorLine('the worktree has uncommitted or untracked files.', 'dirty', LEAVE_IT),
    },
    submodules: {
      arrange: () => addSubmoduleTo('task/zorbulax-submodules'),
      line: errorLine('the worktree has initialized submodules.', 'submodules', LEAVE_IT),
    },
    removal_refused: {
      arrange: () => afterChange('task/zorbulax-refused', () => stubGitWhoseRemovalRuns('exit 1')),
      line: errorLine('git refused to remove the worktree.', 'removal_refused', 'Check it with git status; if it is still refused, leave it and tell a human.'),
    },
  };

  const agentReadableReasons = Object.keys(refusals) as AgentReadableReason[];

  it.each(agentReadableReasons)('answers the whole %s refusal line', async (reason) => {
    const path = await refusals[reason].arrange();

    const text = await refusalTextFor(path);

    expect(text).toBe(refusals[reason].line);
  });

  it('answers project_unverified, not missing, for a worktree of its own project that is gone from disk', async () => {
    await aWorktree('task/neighbour');
    const linked = await afterChange('task/zorbulax-missing', (path) => rmSync(path, { recursive: true }));

    const text = await refusalTextFor(linked);

    expect(text).toBe(errorLine(UNVERIFIED_MESSAGE, 'project_unverified', UNVERIFIED_HINT));
  });

  it.each(agentReadableReasons)('advises nothing destructive for %s', async (reason) => {
    const path = await refusals[reason].arrange();

    const text = await refusalTextFor(path);

    expect(text).toContain(`(reason: ${reason})`);
    expect(adviceOf(text)).not.toMatch(DESTRUCTIVE_ADVICE);
  });

  it('leaves a worktree to a human when git is stopped part way through the removal', async () => {
    const linked = await aMarkedWorktree('task/zorbulax-stopped');
    stubGitWhoseRemovalRuns('kill -TERM $$');

    const text = await refusalTextFor(linked);

    expect(text).toBe(errorLine('do not commit what is left: git was stopped while removing the worktree, which may be half removed, and the missing files would be committed as deletions.', 'removal_refused', LEAVE_IT));
    expect(adviceOf(text)).not.toMatch(DESTRUCTIVE_ADVICE);
  });

  it('leaves a worktree to a human when git removes only part of it', async () => {
    const linked = await aMarkedWorktree('task/zorbulax-partial');
    writeFileSync(join(repoPath, '.git', 'info', 'exclude'), 'cache/\n');
    const cache = join(linked, 'cache');
    mkdirSync(cache);
    writeFileSync(join(cache, 'entry.bin'), 'x');
    chmodSync(cache, 0o555);
    readOnlyFolders.push(cache);

    const text = await refusalTextFor(linked);

    expect(text).toBe(errorLine('do not commit what is left: git removed only part of the worktree, files remain, and git no longer lists it as a worktree.', 'removal_refused', LEAVE_IT));
    expect(adviceOf(text)).not.toMatch(DESTRUCTIVE_ADVICE);
  });
});

describe('when git is missing for the daemon', () => {
  const GIT_UNAVAILABLE = 'error git_unavailable';
  const hideGit = () => vi.stubEnv('PATH', tempDirs.make('of-mcp-no-git-'));
  const callAsLead = async (name: string, args: Record<string, unknown>) => (await connect(leadToken)).callTool({ name, arguments: args });
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([
    ['create_worktree', () => ({ repo_path: repoPath, branch_name: 'task/no-git' })],
    ['list_worktrees', () => ({})],
    ['remove_worktree', () => ({ path: join(worktreesRoot, 'any') })],
  ])('%s answers git_unavailable', async (name, args) => {
    hideGit();

    const result = await callAsLead(name, args());

    expect(textOf(result)).toContain(GIT_UNAVAILABLE);
  });

  it('create_session outside the worktrees root answers git_unavailable', async () => {
    const directory = join(repoPath, 'packages');
    mkdirSync(directory);
    hideGit();

    const result = await callAsLead('create_session', { directory, name: 'Zorbulax' });

    expect(textOf(result)).toContain(GIT_UNAVAILABLE);
  });

  it('create_session in a worktree that only git can tie to the project answers git_unavailable', async () => {
    const directory = await aWorktree('task/quenthira');
    hideGit();

    const result = await callAsLead('create_session', { directory, name: 'Zorbulax' });

    expect(textOf(result)).toContain(GIT_UNAVAILABLE);
  });

  it('create_session in the worktrees root still spawns for a caller without a project', async () => {
    const directory = await aWorktree('task/quenthira');
    const { token } = await startSession({ directory: repoPath });
    hideGit();

    const result = await (await connect(token)).callTool({ name: 'create_session', arguments: { directory, name: 'Zorbulax' } });

    expect(isError(result)).toBe(false);
  });
});

describe('when git is found but fails', () => {
  const GIT_FAILED = 'error git_unavailable: git failed';
  const callAs = async (token: string, name: string, args: Record<string, unknown>) => (await connect(token)).callTool({ name, arguments: args });
  const putGitOnPath = (script: string) => {
    const binDirectory = tempDirs.make('of-mcp-broken-git-');
    writeFileSync(join(binDirectory, 'git'), `#!/bin/sh\n${script}\n`);
    chmodSync(join(binDirectory, 'git'), 0o700);
    vi.stubEnv('PATH', `${binDirectory}:${process.env.PATH}`);
  };
  const breakGit = () => putGitOnPath('echo "xcrun: error: invalid active developer path (/nonexistent)" >&2\nexit 1');
  const corruptConfigOf = (repository: string) => writeFileSync(join(repository, '.git', 'config'), '[core\n');
  const aProjectWithSessionsIn = async (directories: string[]): Promise<string> => {
    const otherProjectId = newId();
    projects.insert({ id: otherProjectId, name: 'Quenthira', docsFolderPath: null, createdAt: 'now' });
    let lastToken = '';
    for (const directory of directories) lastToken = (await startSession({ directory, projectId: otherProjectId })).token;
    return lastToken;
  };
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([
    ['create_worktree', () => ({ repo_path: repoPath, branch_name: 'task/broken-git' })],
    ['list_worktrees', () => ({})],
    ['remove_worktree', () => ({ path: join(worktreesRoot, 'any') })],
  ])('%s says that git failed, without a path', async (name, args) => {
    breakGit();

    const result = await callAs(leadToken, name, args());

    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain(GIT_FAILED);
    expect(textOf(result)).not.toContain('/');
  });

  it('create_session outside the worktrees root says that git failed and spawns nothing', async () => {
    const directory = join(repoPath, 'packages');
    mkdirSync(directory);
    const launchesBefore = harness.launches.length;
    breakGit();

    const result = await callAs(leadToken, 'create_session', { directory, name: 'Zorbulax' });

    expect(textOf(result)).toContain(GIT_FAILED);
    expect(harness.launches).toHaveLength(launchesBefore);
  });

  it('create_session in a worktree that only git can tie to the project says that git failed and spawns nothing', async () => {
    const directory = await aWorktree('task/quenthira');
    const launchesBefore = harness.launches.length;
    breakGit();

    const result = await callAs(leadToken, 'create_session', { directory, name: 'Zorbulax' });

    expect(textOf(result)).toContain(GIT_FAILED);
    expect(harness.launches).toHaveLength(launchesBefore);
  });

  it('says that git failed on a repo_path whose config is corrupt', async () => {
    const otherRepo = realpathSync(makeRepo());
    corruptConfigOf(otherRepo);

    const result = await callAs(leadToken, 'list_worktrees', { repo_path: otherRepo });

    expect(textOf(result)).toContain(GIT_FAILED);
    expect(textOf(result)).not.toContain('/');
  });

  it('keeps outside_own_repository for a directory outside any repository, whatever the language of git', async () => {
    const outside = tempDirs.make('of-mcp-outside-');
    putGitOnPath(`if [ "$LC_ALL" != C ]; then echo "fatal : ni ceci ni un dépôt git" >&2; exit 128; fi\nPATH='${process.env.PATH}' exec git "$@"`);
    vi.stubEnv('LC_ALL', 'fr_FR.UTF-8');

    const result = await callAs(leadToken, 'list_worktrees', { repo_path: outside });

    expect(textOf(result)).toContain('error outside_own_repository');
  });

  it.each([
    ['outside any repository', () => {}],
    ['of an unrelated repository', (directory: string) => { git(directory, 'init', '--quiet'); }],
  ])('keeps directory_not_in_project for a directory %s when a neighbour repository is broken', async (_case, prepare) => {
    const brokenRepo = realpathSync(makeRepo());
    const token = await aProjectWithSessionsIn([brokenRepo, repoPath]);
    const directory = join(worktreesRoot, 'stranger');
    mkdirSync(directory, { recursive: true });
    prepare(directory);
    corruptConfigOf(brokenRepo);
    const launchesBefore = harness.launches.length;

    const result = await callAs(token, 'create_session', { directory, name: 'Zorbulax' });

    expect(textOf(result)).toContain('error directory_not_in_project');
    expect(harness.launches).toHaveLength(launchesBefore);
  });

  it('says that git failed on a directory whose own repository is broken', async () => {
    const token = await aProjectWithSessionsIn([repoPath]);
    const directory = join(worktreesRoot, 'broken-repository');
    mkdirSync(directory, { recursive: true });
    git(directory, 'init', '--quiet');
    corruptConfigOf(directory);

    const result = await callAs(token, 'create_session', { directory, name: 'Zorbulax' });

    expect(textOf(result)).toContain(GIT_FAILED);
  });

  it('spawns when another session directory of the project has a broken repository listed before the matching one', async () => {
    const brokenRepo = realpathSync(makeRepo());
    const token = await aProjectWithSessionsIn([brokenRepo, repoPath]);
    const directory = await aWorktree('task/quenthira');
    corruptConfigOf(brokenRepo);

    const result = await callAs(token, 'create_session', { directory, name: 'Zorbulax' });

    expect(isError(result)).toBe(false);
  });
});

describe('the repository check on a directory that does not exist', () => {
  it('reads a missing repo_path as outside_own_repository', async () => {
    const client = await connect(leadToken);

    const result = await client.callTool({ name: 'create_worktree', arguments: { repo_path: join(repoPath, 'no-such'), branch_name: 'task/x' } });

    expect(textOf(result)).toContain('error outside_own_repository');
  });

  it('spawns when the project lists a removed session directory before the matching repository', async () => {
    const otherProjectId = newId();
    projects.insert({ id: otherProjectId, name: 'Quenthira', docsFolderPath: null, createdAt: 'now' });
    const removedDirectory = tempDirs.make('of-mcp-removed-');
    await startSession({ directory: removedDirectory, projectId: otherProjectId });
    rmSync(removedDirectory, { recursive: true });
    const { token } = await startSession({ directory: repoPath, projectId: otherProjectId });
    const directory = await aWorktree('task/quenthira');

    const result = await (await connect(token)).callTool({ name: 'create_session', arguments: { directory, name: 'Zorbulax' } });

    expect(textOf(result)).not.toContain('error ');
    expect(isError(result)).toBe(false);
  });
});
