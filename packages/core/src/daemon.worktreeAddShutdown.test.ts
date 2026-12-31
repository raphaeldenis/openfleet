import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, type Config } from './config.js';
import { startDaemon, type Daemon } from './daemon.js';
import { makeRepo } from './git/testRepo.js';
import type { GhPullRequestPort } from './github/ghPullRequestPort.js';
import { createTempDirTracker } from './tempDirTracker.js';

const TEST_TIMEOUT_MS = 60_000;
const tempDirs = createTempDirTracker();
const startedProcessIds: number[] = [];
let daemon: Daemon | undefined;

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

afterEach(async () => {
  startedProcessIds.splice(0).filter(isAlive).forEach((pid) => process.kill(pid, 'SIGKILL'));
  await daemon?.close().catch(() => undefined);
  daemon = undefined;
  tempDirs.removeAll();
});

/** A repository whose post-checkout hook records its own process id and git's, then stays running. */
function repoWithSlowPostCheckoutHook() {
  const repoPath = makeRepo();
  const pidFile = join(tempDirs.make('of-hook-pids-'), 'pids');
  const hookPath = join(repoPath, '.git', 'hooks', 'post-checkout');
  writeFileSync(hookPath, `#!/bin/sh\necho "$$ $PPID" > "${pidFile}.partial"\nmv "${pidFile}.partial" "${pidFile}"\nexec sleep 30\n`);
  chmodSync(hookPath, 0o755);
  const hookAndGitProcessIds = async (): Promise<number[]> => {
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 20_000 });
    const processIds = readFileSync(pidFile, 'utf8').trim().split(' ').map(Number);
    startedProcessIds.push(...processIds);
    return processIds;
  };
  return { repoPath, hookAndGitProcessIds };
}

const requestWorktreeSession = (config: Config, repoPath: string): void => {
  const body = { name: 'Nori', emoji: 'N', directory: repoPath, repoPath, branchName: 'task/slow-hook', model: 'opus', harness: 'fake', permissionMode: 'plan' };
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${config.adminToken}` };
  // The daemon drops the connection when it closes, so this request has no answer to read.
  void fetch(`${daemon!.server.url}/api/sessions`, { method: 'POST', headers, body: JSON.stringify(body) }).catch(() => undefined);
};

const neverAnswers: GhPullRequestPort = { snapshotOf: () => new Promise(() => {}) };

/** A poll that never answers holds the close until the ceiling of its awaited stops. */
function keepTheCloseWaitingOnTheCiWatch(): void {
  daemon!.db.prepare(`INSERT INTO sessions (id, name, directory, model, harness, state, state_since, hook_token, mcp_token, permission_mode, branch, created_at, resolved_model, resolved_for_model)
    VALUES ('lead', 'Lead', '/tmp/wt', 'opus', 'fake', 'idle', 't0', 'h-lead', 'm-lead', 'plan', 'main', 't0', 'claude-opus-5-5', 'opus')`).run();
  daemon!.db.prepare("INSERT INTO managers (session_id, pulse_seconds, children_cap, mission_text, created_at) VALUES ('lead', 1800, 3, 'Ship it', 't0')").run();
  daemon!.ciWatch.watch({ managerId: 'lead', repo: 'acme/widgets', number: 7 });
  void daemon!.ciWatch.pollOnce();
}

describe('the daemon close while git worktree add is in its post-checkout hook', () => {
  it('stops the hook and git', async () => {
    const config = loadConfig({ OPENFLEET_HOME: tempDirs.make('of-add-shutdown-'), OPENFLEET_PORT: '0', OPENFLEET_E2E: '1' });
    daemon = await startDaemon(config);
    const { repoPath, hookAndGitProcessIds } = repoWithSlowPostCheckoutHook();
    requestWorktreeSession(config, repoPath);
    const processIds = await hookAndGitProcessIds();

    await daemon.close();
    daemon = undefined;

    await vi.waitFor(() => expect(processIds.filter(isAlive)).toEqual([]), { timeout: 5_000 });
  }, TEST_TIMEOUT_MS);

  it('stops the hook and git before the other stops are over', async () => {
    const config = loadConfig({ OPENFLEET_HOME: tempDirs.make('of-add-early-stop-'), OPENFLEET_PORT: '0', OPENFLEET_E2E: '1' });
    daemon = await startDaemon(config, { gh: neverAnswers });
    keepTheCloseWaitingOnTheCiWatch();
    const { repoPath, hookAndGitProcessIds } = repoWithSlowPostCheckoutHook();
    requestWorktreeSession(config, repoPath);
    const processIds = await hookAndGitProcessIds();
    let isClosed = false;

    const closing = daemon.close().then(() => { isClosed = true; });
    await vi.waitFor(() => expect(processIds.filter(isAlive)).toEqual([]), { timeout: 5_000, interval: 20 });
    const wasStillClosing = !isClosed;
    await closing;
    daemon = undefined;

    expect(wasStillClosing).toBe(true);
  }, TEST_TIMEOUT_MS);

  it('stops a worktree add that starts while the close is waiting for another stop', async () => {
    const config = loadConfig({ OPENFLEET_HOME: tempDirs.make('of-add-during-close-'), OPENFLEET_PORT: '0', OPENFLEET_E2E: '1' });
    daemon = await startDaemon(config, { gh: neverAnswers });
    keepTheCloseWaitingOnTheCiWatch();
    const { repoPath, hookAndGitProcessIds } = repoWithSlowPostCheckoutHook();

    const closing = daemon.close();
    requestWorktreeSession(config, repoPath);
    const processIds = await hookAndGitProcessIds();
    await closing;
    daemon = undefined;

    await vi.waitFor(() => expect(processIds.filter(isAlive)).toEqual([]), { timeout: 5_000 });
  }, TEST_TIMEOUT_MS);
});
