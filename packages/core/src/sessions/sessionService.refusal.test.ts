import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenFleetError } from '@openfleet/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../db/database.js';
import { EventBus } from '../events/eventBus.js';
import { makeRepo } from '../git/testRepo.js';
import { FakeHarness } from '../harness/fakeHarness.js';
import { newId } from '../ids.js';
import { ProjectRepository } from '../projects/projectRepository.js';
import { SessionService } from './sessionService.js';

const PROVISIONAL_REFUSAL_CODE = 'invalid_body';
const REFUSAL_MESSAGE = 'this directory is not allowed for this harness.';
const START_SIGNAL_TIMEOUT_BEYOND_THESE_TESTS_MS = 600_000;
const LAUNCH_OUTPUT_TIMEOUT_MS = 30_000;
const spec = { name: 'worker', emoji: '🤖', directory: '/tmp', harness: 'fake' } as const;

const aRefusal = () => new OpenFleetError(PROVISIONAL_REFUSAL_CODE, REFUSAL_MESSAGE);

class HarnessThatRefuses extends FakeHarness {
  readonly refusalRequests: { directory: string }[] = [];

  constructor(public refusal: OpenFleetError | undefined) {
    super();
  }

  async refusalOf(requested: { directory: string }): Promise<OpenFleetError | undefined> {
    this.refusalRequests.push(requested);
    return this.refusal;
  }
}

function bootService({ harness, db = openDatabase(':memory:'), launchOutputTimeoutMs }: { harness: FakeHarness; db?: ReturnType<typeof openDatabase>; launchOutputTimeoutMs?: number }) {
  const worktreesRoot = join(mkdtempSync(join(tmpdir(), 'of-refusal-wt-')), 'worktrees');
  const service = new SessionService({ db, bus: new EventBus(), harnesses: [harness], baseUrl: 'http://127.0.0.1:0', worktreesRoot, launchOutputTimeoutMs, firstStartTimeoutMs: START_SIGNAL_TIMEOUT_BEYOND_THESE_TESTS_MS });
  return { service, db, worktreesRoot };
}

describe('the refusal of a harness before a session exists', () => {
  it('throws the refusal of the harness, inserts no session and launches nothing', async () => {
    const harness = new HarnessThatRefuses(aRefusal());
    const { service } = bootService({ harness });

    const failure = await service.create(spec).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(OpenFleetError);
    expect((failure as OpenFleetError).code).toBe(PROVISIONAL_REFUSAL_CODE);
    expect((failure as OpenFleetError).message).toBe(REFUSAL_MESSAGE);
    expect(service.list()).toEqual([]);
    expect(harness.launches).toEqual([]);
  });

  it('judges a session in a worktree on its source repository, before any branch, worktree or project hook exists', async () => {
    const harness = new HarnessThatRefuses(aRefusal());
    const { service, db, worktreesRoot } = bootService({ harness });
    const repoPath = makeRepo();
    const hookDirectory = mkdtempSync(join(tmpdir(), 'of-refusal-hook-'));
    const hookMarker = join(hookDirectory, 'hook-ran');
    const hookScript = join(hookDirectory, 'hook.sh');
    writeFileSync(hookScript, `#!/bin/sh\n/usr/bin/touch '${hookMarker}'\n`);
    chmodSync(hookScript, 0o755);
    const projectId = newId();
    const projects = new ProjectRepository(db);
    projects.insert({ id: projectId, name: 'Fleet', docsFolderPath: null, createdAt: 't0' });
    projects.update(projectId, { postCreateHookScript: hookScript });

    const failure = await service.createInWorktree({ ...spec, directory: repoPath, repoPath, branchName: 'task/refused', projectId }).catch((error: unknown) => error);

    expect((failure as OpenFleetError).code).toBe(PROVISIONAL_REFUSAL_CODE);
    expect(harness.refusalRequests[0]?.directory).toBe(realpathSync.native(repoPath));
    expect(execFileSync('git', ['-C', repoPath, 'branch', '--list', 'task/refused'], { encoding: 'utf8' })).toBe('');
    expect(existsSync(worktreesRoot) ? readdirSync(worktreesRoot) : []).toEqual([]);
    expect(existsSync(hookMarker)).toBe(false);
    expect(service.list()).toEqual([]);
  });

  it('starts the harness in the directory it judged, not in a path resolved again later', async () => {
    const harness = new HarnessThatRefuses(undefined);
    const { service } = bootService({ harness });
    const realDirectory = realpathSync.native(mkdtempSync(join(tmpdir(), 'of-refusal-real-')));
    const linkToDirectory = join(mkdtempSync(join(tmpdir(), 'of-refusal-link-')), 'link');
    symlinkSync(realDirectory, linkToDirectory);

    await service.create({ ...spec, directory: linkToDirectory });

    expect(harness.refusalRequests).toEqual([{ directory: realDirectory }]);
    expect(harness.launches[0]?.directory).toBe(realDirectory);
  });
});

describe('the refusal of a harness when a closed or open session starts again', () => {
  async function closedSession(harness: HarnessThatRefuses) {
    const booted = bootService({ harness });
    const session = await booted.service.create(spec);
    harness.markPrompted(session.id);
    harness.handles[0]!.emitExit(0);
    return { ...booted, session };
  }

  it('refuses to reopen a session whose directory the harness no longer accepts, and launches nothing', async () => {
    const harness = new HarnessThatRefuses(undefined);
    const { service, session } = await closedSession(harness);
    harness.refusal = aRefusal();

    const failure = await service.reopenChecked(session.id).catch((error: unknown) => error);

    expect((failure as OpenFleetError).code).toBe(PROVISIONAL_REFUSAL_CODE);
    expect(harness.launches).toHaveLength(1);
    expect(service.get(session.id)?.state).toBe('closed');
  });

  it('reopens a session whose directory the harness still accepts', async () => {
    const harness = new HarnessThatRefuses(undefined);
    const { service, session } = await closedSession(harness);

    const reopened = await service.reopenChecked(session.id);

    expect(reopened.id).toBe(session.id);
    expect(harness.launches).toHaveLength(2);
  });

  it('closes an open session at boot with launch_failed instead of resuming it, and launches nothing', async () => {
    const db = openDatabase(':memory:');
    const session = await bootService({ harness: new HarnessThatRefuses(undefined), db }).service.create(spec);
    const harnessAfterRemoval = new HarnessThatRefuses(aRefusal());
    const { service: secondBoot } = bootService({ harness: harnessAfterRemoval, db });

    await secondBoot.resumeAll();

    expect(secondBoot.get(session.id)).toMatchObject({ state: 'closed', closeReason: 'launch_failed' });
    expect(harnessAfterRemoval.launches).toEqual([]);
  });

  describe('a launch that stalls', () => {
    afterEach(() => vi.useRealTimers());

    it('is not relaunched when the harness no longer accepts the directory: the session closes with launch_failed and the stalled process is killed', async () => {
      vi.useFakeTimers();
      const harness = new HarnessThatRefuses(undefined);
      const { service } = bootService({ harness, launchOutputTimeoutMs: LAUNCH_OUTPUT_TIMEOUT_MS });
      const session = await service.create(spec);
      harness.refusal = aRefusal();

      await vi.advanceTimersByTimeAsync(LAUNCH_OUTPUT_TIMEOUT_MS);

      expect(harness.launches).toHaveLength(1);
      expect(harness.handles[0]?.killed).toBe(true);
      expect(service.get(session.id)).toMatchObject({ state: 'closed', closeReason: 'launch_failed' });
    });

    it('still relaunches once when the harness accepts the directory', async () => {
      vi.useFakeTimers();
      const harness = new HarnessThatRefuses(undefined);
      const { service } = bootService({ harness, launchOutputTimeoutMs: LAUNCH_OUTPUT_TIMEOUT_MS });
      await service.create(spec);

      await vi.advanceTimersByTimeAsync(LAUNCH_OUTPUT_TIMEOUT_MS);

      expect(harness.launches).toHaveLength(2);
    });

    it('survives a refusal that rejects: no unhandled rejection and the session closes with launch_failed', async () => {
      vi.useFakeTimers();
      const harness = new HarnessThatRefuses(undefined);
      const { service } = bootService({ harness, launchOutputTimeoutMs: LAUNCH_OUTPUT_TIMEOUT_MS });
      const session = await service.create(spec);
      harness.refusalOf = async () => { throw new Error('the read blew up'); };
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);

      await vi.advanceTimersByTimeAsync(LAUNCH_OUTPUT_TIMEOUT_MS);
      process.off('unhandledRejection', unhandled);

      expect(unhandled).not.toHaveBeenCalled();
      expect(service.get(session.id)).toMatchObject({ state: 'closed', closeReason: 'launch_failed' });
    });
  });
});
