import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ARBITER_ROLE, OpenFleetError } from '@openfleet/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../db/database.js';
import { EventBus } from '../events/eventBus.js';
import { makeRepo } from '../git/testRepo.js';
import { BinaryHealthCheck } from '../harness/binaryHealth.js';
import { FakeHarness } from '../harness/fakeHarness.js';
import { newId } from '../ids.js';
import { ProjectRepository } from '../projects/projectRepository.js';
import { createTempDirTracker } from '../tempDirTracker.js';
import { SessionService } from './sessionService.js';

const REFUSAL_CODE = 'invalid_body';
const REFUSAL_MESSAGE = 'this directory is not allowed for this harness.';
const START_SIGNAL_TIMEOUT_BEYOND_THESE_TESTS_MS = 600_000;
const LAUNCH_OUTPUT_TIMEOUT_MS = 30_000;

const tempDirs = createTempDirTracker();
const repositoriesToRemove: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  tempDirs.removeAll();
  repositoriesToRemove.splice(0).forEach((repository) => rmSync(repository, { recursive: true, force: true }));
});

const aRefusal = () => new OpenFleetError(REFUSAL_CODE, REFUSAL_MESSAGE);
const aSpecIn = (directory: string) => ({ name: 'worker', emoji: '🤖', directory, harness: 'fake' }) as const;
const aRepository = () => { const repository = makeRepo(); repositoriesToRemove.push(repository); return repository; };

/** Refuses every directory in `refused`, accepts the others, and records each directory it was asked about. */
class HarnessThatRefuses extends FakeHarness {
  readonly refusalRequests: { directory: string }[] = [];
  readonly refused = new Set<string>();
  binary: string | undefined;

  refusalOf(request: { directory: string }): OpenFleetError | undefined {
    this.refusalRequests.push({ directory: request.directory });
    return this.refused.has(request.directory) ? aRefusal() : undefined;
  }

  binaryPath(): string | undefined {
    return this.binary;
  }
}

function bootService({ harness, db = openDatabase(':memory:'), launchOutputTimeoutMs, binaryHealth }: { harness: FakeHarness; db?: ReturnType<typeof openDatabase>; launchOutputTimeoutMs?: number; binaryHealth?: BinaryHealthCheck }) {
  const worktreesRoot = join(tempDirs.make('of-refusal-wt-'), 'worktrees');
  const service = new SessionService({ db, bus: new EventBus(), harnesses: [harness], baseUrl: 'http://127.0.0.1:0', worktreesRoot, launchOutputTimeoutMs, binaryHealth, firstStartTimeoutMs: START_SIGNAL_TIMEOUT_BEYOND_THESE_TESTS_MS });
  return { service, db, worktreesRoot };
}

describe('the refusal of a harness before a session exists', () => {
  it('throws the refusal of the harness, inserts no session and launches nothing', async () => {
    const directory = tempDirs.make('of-refusal-dir-');
    const harness = new HarnessThatRefuses();
    harness.refused.add(realpathSync.native(directory));
    const { service } = bootService({ harness });

    const failure = await service.create(aSpecIn(directory)).catch((error: unknown) => error);

    expect((failure as OpenFleetError).code).toBe(REFUSAL_CODE);
    expect(service.list()).toEqual([]);
    expect(harness.launches).toEqual([]);
  });

  it('judges a session in a worktree on its source repository, before any branch, worktree or project hook exists', async () => {
    const harness = new HarnessThatRefuses();
    const { service, db, worktreesRoot } = bootService({ harness });
    const repoPath = aRepository();
    harness.refused.add(realpathSync.native(repoPath));
    const hookDirectory = tempDirs.make('of-refusal-hook-');
    const hookMarker = join(hookDirectory, 'hook-ran');
    const hookScript = join(hookDirectory, 'hook.sh');
    writeFileSync(hookScript, `#!/bin/sh\n/usr/bin/touch '${hookMarker}'\n`);
    chmodSync(hookScript, 0o755);
    const projectId = newId();
    const projects = new ProjectRepository(db);
    projects.insert({ id: projectId, name: 'Fleet', docsFolderPath: null, createdAt: 't0' });
    projects.update(projectId, { postCreateHookScript: hookScript });

    const failure = await service.createInWorktree({ ...aSpecIn(repoPath), repoPath, branchName: 'task/refused', projectId }).catch((error: unknown) => error);

    expect((failure as OpenFleetError).code).toBe(REFUSAL_CODE);
    expect(execFileSync('git', ['-C', repoPath, 'branch', '--list', 'task/refused'], { encoding: 'utf8' })).toBe('');
    expect(existsSync(worktreesRoot) ? readdirSync(worktreesRoot) : []).toEqual([]);
    expect(existsSync(hookMarker)).toBe(false);
    expect(service.list()).toEqual([]);
  });

  it('creates the worktree from the real path it judged, not from the link it was given', async () => {
    const harness = new HarnessThatRefuses();
    const { service } = bootService({ harness });
    const repoPath = aRepository();
    const link = join(tempDirs.make('of-refusal-link-'), 'alias');
    symlinkSync(repoPath, link);

    const session = await service.createInWorktree({ ...aSpecIn(link), repoPath: link, branchName: 'task/linked' });

    expect(harness.refusalRequests[0]).toEqual({ directory: realpathSync.native(repoPath) });
    expect(session.branch).toBe('task/linked');
  });

  it('starts the session in the path it judged when the link changes after the first check, during the binary probe', async () => {
    const realDirectory = realpathSync.native(tempDirs.make('of-refusal-real-'));
    const otherDirectory = realpathSync.native(tempDirs.make('of-refusal-other-'));
    const link = join(tempDirs.make('of-refusal-swap-'), 'alias');
    symlinkSync(realDirectory, link);
    const harness = new HarnessThatRefuses();
    harness.binary = '/pinned/bin/tool';
    harness.refused.add(otherDirectory);
    const swapTheLinkDuringTheProbe = async () => {
      unlinkSync(link);
      symlinkSync(otherDirectory, link);
      return { exitCode: 0, stdout: '1.0.0', stderr: '' };
    };
    const { service } = bootService({ harness, binaryHealth: new BinaryHealthCheck({ run: swapTheLinkDuringTheProbe }) });

    await service.create(aSpecIn(link));

    expect(harness.launches.map((launch) => launch.directory)).toEqual([realDirectory]);
    expect(harness.refusalRequests.every((request) => request.directory === realDirectory)).toBe(true);
  });

  it('refuses a session whose judged directory stops being accepted during the binary probe, and launches nothing', async () => {
    const directory = realpathSync.native(tempDirs.make('of-refusal-late-'));
    const harness = new HarnessThatRefuses();
    harness.binary = '/pinned/bin/tool';
    const refuseDuringTheProbe = async () => {
      harness.refused.add(directory);
      return { exitCode: 0, stdout: '1.0.0', stderr: '' };
    };
    const { service } = bootService({ harness, binaryHealth: new BinaryHealthCheck({ run: refuseDuringTheProbe }) });

    const failure = await service.create(aSpecIn(directory)).catch((error: unknown) => error);

    expect((failure as OpenFleetError).code).toBe(REFUSAL_CODE);
    expect(service.list()).toEqual([]);
    expect(harness.launches).toEqual([]);
  });
});

describe('the refusal of a harness when a closed or open session starts again', () => {
  async function closedSession(harness: HarnessThatRefuses) {
    const directory = realpathSync.native(tempDirs.make('of-refusal-closed-'));
    const booted = bootService({ harness });
    const session = await booted.service.create(aSpecIn(directory));
    harness.markPrompted(session.id);
    harness.handles[0]!.emitExit(0);
    return { ...booted, session, directory };
  }

  it('refuses to reopen a session whose directory the harness no longer accepts, keeps its earlier closure, and launches nothing', async () => {
    const harness = new HarnessThatRefuses();
    const { service, session, directory } = await closedSession(harness);
    const closureBefore = service.get(session.id)?.closeReason;
    harness.refused.add(directory);

    const failure = await Promise.resolve().then(() => service.reopen(session.id)).catch((error: unknown) => error);

    expect((failure as OpenFleetError).code).toBe(REFUSAL_CODE);
    expect(harness.launches).toHaveLength(1);
    expect(service.get(session.id)).toMatchObject({ state: 'closed', closeReason: closureBefore });
  });

  it('reopens a session whose directory the harness still accepts, in the path it judged', async () => {
    const harness = new HarnessThatRefuses();
    const { service, session, directory } = await closedSession(harness);

    const reopened = await service.reopen(session.id);

    expect(reopened.id).toBe(session.id);
    expect(harness.launches.map((launch) => launch.directory)).toEqual([directory, directory]);
  });

  it('closes an open session at boot with launch_failed instead of resuming it, and launches nothing', async () => {
    const directory = realpathSync.native(tempDirs.make('of-refusal-boot-'));
    const db = openDatabase(':memory:');
    const session = await bootService({ harness: new HarnessThatRefuses(), db }).service.create(aSpecIn(directory));
    const harnessAfterRemoval = new HarnessThatRefuses();
    harnessAfterRemoval.refused.add(directory);
    const { service: secondBoot } = bootService({ harness: harnessAfterRemoval, db });

    await secondBoot.resumeAll();

    expect(secondBoot.get(session.id)).toMatchObject({ state: 'closed', closeReason: 'launch_failed' });
    expect(harnessAfterRemoval.launches).toEqual([]);
  });

  it('does not relaunch a session whose permission mode changes when the harness no longer accepts its directory', async () => {
    vi.useFakeTimers();
    const harness = new HarnessThatRefuses();
    const directory = realpathSync.native(tempDirs.make('of-refusal-model-'));
    const { service } = bootService({ harness });
    const session = await service.create(aSpecIn(directory));
    harness.markPrompted(session.id);
    service.applyInput(session.id, { kind: 'hook', event: { hook_event_name: 'SessionStart', session_id: session.id, source: 'startup' } });
    harness.refused.add(directory);

    service.updatePermissionMode(session.id, 'plan');
    await vi.advanceTimersByTimeAsync(10_000);

    expect(harness.launches).toHaveLength(1);
    expect(service.get(session.id)).toMatchObject({ state: 'closed', closeReason: 'launch_failed' });
  });

  describe('a launch that stalls', () => {
    it('is not relaunched when the harness no longer accepts the directory: the session closes with launch_failed and the stalled process is killed', async () => {
      vi.useFakeTimers();
      const directory = realpathSync.native(tempDirs.make('of-refusal-stall-'));
      const harness = new HarnessThatRefuses();
      const { service } = bootService({ harness, launchOutputTimeoutMs: LAUNCH_OUTPUT_TIMEOUT_MS });
      const session = await service.create(aSpecIn(directory));
      harness.refused.add(directory);

      await vi.advanceTimersByTimeAsync(LAUNCH_OUTPUT_TIMEOUT_MS);

      expect(harness.launches).toHaveLength(1);
      expect(harness.handles[0]?.killed).toBe(true);
      expect(service.get(session.id)).toMatchObject({ state: 'closed', closeReason: 'launch_failed' });
    });

    it('still relaunches once when the harness accepts the directory', async () => {
      vi.useFakeTimers();
      const harness = new HarnessThatRefuses();
      const { service } = bootService({ harness, launchOutputTimeoutMs: LAUNCH_OUTPUT_TIMEOUT_MS });
      await service.create(aSpecIn(tempDirs.make('of-refusal-stall-ok-')));

      await vi.advanceTimersByTimeAsync(LAUNCH_OUTPUT_TIMEOUT_MS);

      expect(harness.launches).toHaveLength(2);
    });
  });
});

describe('the repository an arbiter reads', () => {
  const arbiterIn = ({ workspace, repository }: { workspace: string; repository: string }) => ({ ...aSpecIn(workspace), role: ARBITER_ROLE, readDirectories: [repository] });

  it('judges the repository it reads, never its temporary workspace, when it is created', async () => {
    const harness = new HarnessThatRefuses();
    const { service } = bootService({ harness });
    const workspace = realpathSync.native(tempDirs.make('of-arbiter-workspace-'));
    const repository = realpathSync.native(tempDirs.make('of-arbiter-repository-'));

    await service.create(arbiterIn({ workspace, repository }));

    expect(harness.refusalRequests.every((request) => request.directory === repository)).toBe(true);
    expect(harness.launches[0]?.directory).toBe(workspace);
  });

  it('judges the stored repository again after a daemon restart and resumes the arbiter in its workspace', async () => {
    const workspace = realpathSync.native(tempDirs.make('of-arbiter-workspace-'));
    const repository = realpathSync.native(tempDirs.make('of-arbiter-repository-'));
    const db = openDatabase(':memory:');
    const arbiter = await bootService({ harness: new HarnessThatRefuses(), db }).service.create(arbiterIn({ workspace, repository }));
    const harnessAfterRestart = new HarnessThatRefuses();
    harnessAfterRestart.refused.add(workspace);
    const { service: secondBoot } = bootService({ harness: harnessAfterRestart, db });

    await secondBoot.resumeAll();

    expect(harnessAfterRestart.refusalRequests).toEqual([{ directory: repository }]);
    expect(harnessAfterRestart.launches.map((launch) => launch.directory)).toEqual([workspace]);
    expect(harnessAfterRestart.launches.map((launch) => launch.readDirectories)).toEqual([[repository]]);
    expect(secondBoot.get(arbiter.id)?.state).not.toBe('closed');
  });

  it('hands the repository it reads to the harness again when its launch stalls and is retried', async () => {
    vi.useFakeTimers();
    const workspace = realpathSync.native(tempDirs.make('of-arbiter-workspace-'));
    const repository = realpathSync.native(tempDirs.make('of-arbiter-repository-'));
    const harness = new HarnessThatRefuses();
    const { service } = bootService({ harness, launchOutputTimeoutMs: LAUNCH_OUTPUT_TIMEOUT_MS });
    await service.create(arbiterIn({ workspace, repository }));

    await vi.advanceTimersByTimeAsync(LAUNCH_OUTPUT_TIMEOUT_MS);

    expect(harness.launches.map((launch) => launch.readDirectories)).toEqual([[repository], [repository]]);
  });

  it('closes the resumed arbiter when its repository left the list', async () => {
    const workspace = realpathSync.native(tempDirs.make('of-arbiter-workspace-'));
    const repository = realpathSync.native(tempDirs.make('of-arbiter-repository-'));
    const db = openDatabase(':memory:');
    const arbiter = await bootService({ harness: new HarnessThatRefuses(), db }).service.create(arbiterIn({ workspace, repository }));
    const harnessAfterRemoval = new HarnessThatRefuses();
    harnessAfterRemoval.refused.add(repository);
    const { service: secondBoot } = bootService({ harness: harnessAfterRemoval, db });

    await secondBoot.resumeAll();

    expect(secondBoot.get(arbiter.id)).toMatchObject({ state: 'closed', closeReason: 'launch_failed' });
    expect(harnessAfterRemoval.launches).toEqual([]);
  });
});
