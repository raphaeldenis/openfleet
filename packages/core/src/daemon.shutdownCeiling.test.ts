import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from './config.js';
import { startDaemon, type Daemon } from './daemon.js';
import type { GhPullRequestPort } from './github/ghPullRequestPort.js';
import { recentLogLines } from './logger.js';
import { AWAITED_STOPS_CEILING_MS } from './process/boundedStops.js';
import { SessionService } from './sessions/sessionService.js';
import { createTempDirTracker } from './tempDirTracker.js';

const tempDirs = createTempDirTracker();
let daemon: Daemon | undefined;

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await daemon?.close().catch(() => undefined);
  daemon = undefined;
  tempDirs.removeAll();
});

const neverAnswers: GhPullRequestPort = { snapshotOf: () => new Promise(() => {}) };

const insertManager = (id: string) => {
  daemon!.db.prepare(`INSERT INTO sessions (id, name, directory, model, harness, state, state_since, hook_token, mcp_token, permission_mode, branch, created_at, resolved_model, resolved_for_model)
    VALUES (?, 'Lead', '/tmp/wt', 'opus', 'fake', 'idle', 't0', ?, ?, 'plan', 'main', 't0', 'claude-opus-5-5', 'opus')`).run(id, `h-${id}`, `m-${id}`);
  daemon!.db.prepare("INSERT INTO managers (session_id, pulse_seconds, children_cap, mission_text, created_at) VALUES (?, 1800, 3, 'Ship it', 't0')").run(id);
};

async function bootDaemonWhoseCiWatchNeverEnds(): Promise<void> {
  const config = loadConfig({ OPENFLEET_HOME: tempDirs.make('of-shutdown-ceiling-'), OPENFLEET_PORT: '0' });
  daemon = await startDaemon(config, { gh: neverAnswers });
  insertManager('lead');
  daemon.ciWatch.watch({ managerId: 'lead', repo: 'acme/widgets', number: 7 });
  void daemon.ciWatch.pollOnce();
}

describe('the daemon close when the CI watch never ends its stop', () => {
  it('closes the sessions at the ceiling of the awaited stops, not before', async () => {
    await bootDaemonWhoseCiWatchNeverEnds();
    const closeAll = vi.spyOn(SessionService.prototype, 'closeAll');
    vi.useFakeTimers();

    const closing = daemon!.close();
    await vi.advanceTimersByTimeAsync(AWAITED_STOPS_CEILING_MS - 1);
    expect(closeAll).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(closeAll).toHaveBeenCalledOnce();
    vi.useRealTimers();
    await closing;
    daemon = undefined;
  });

  it('warns with the name of the abandoned stop and of no other', async () => {
    await bootDaemonWhoseCiWatchNeverEnds();
    vi.useFakeTimers();
    const logLinesBefore = recentLogLines().length;

    const closing = daemon!.close();
    await vi.advanceTimersByTimeAsync(AWAITED_STOPS_CEILING_MS);
    vi.useRealTimers();
    await closing;
    daemon = undefined;

    const warning = recentLogLines().slice(logLinesBefore).find((line) => line.includes('still running after'));
    expect(warning).toContain('shutdown: ciWatch still running after');
    expect(warning).not.toMatch(/playbookRunner|worktreeGc|integrationPoller/);
  });
});
