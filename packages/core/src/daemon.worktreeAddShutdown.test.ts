import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LONG_WALL_CLOCK_WAIT_MS } from './__testing__/wallClockWait.js';
import { loadConfig, type Config } from './config.js';
import { startDaemon, type Daemon, type DaemonOptions } from './daemon.js';
import { makeRepo } from './git/testRepo.js';
import { SessionService } from './sessions/sessionService.js';
import { createTempDirTracker } from './tempDirTracker.js';

// The close never abandons a held stop, however slow the machine: this is the longest delay a timer takes.
const UNREACHED_CEILING_MS = 2 ** 31 - 1;
vi.mock('./process/boundedStops.js', async (importOriginal) => {
  const boundedStops = await importOriginal<typeof import('./process/boundedStops.js')>();
  const stopsWithin: typeof boundedStops.stopsWithin = (stops) => boundedStops.stopsWithin({ ...stops, ceilingMs: UNREACHED_CEILING_MS });
  return { ...boundedStops, stopsWithin };
});

const TEST_TIMEOUT_MS = 60_000;
// Far longer than any wait below, so a process that stops in time was signalled and did not finish on its own.
const HOOK_SLEEP_SECONDS = 300;
const tempDirs = createTempDirTracker();
const pidFiles: string[] = [];
const heldCloseReleases: Array<() => void> = [];
let daemon: Daemon | undefined;

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const processIdsIn = (pidFile: string): number[] => (existsSync(pidFile) ? readFileSync(pidFile, 'utf8').trim().split(' ').map(Number) : []);

afterEach(async () => {
  // A failed test leaves its close held: the close below would never end.
  heldCloseReleases.splice(0).forEach((release) => release());
  pidFiles.splice(0).flatMap(processIdsIn).filter(isAlive).forEach((pid) => process.kill(pid, 'SIGKILL'));
  await daemon?.close().catch(() => undefined);
  daemon = undefined;
  vi.restoreAllMocks();
  tempDirs.removeAll();
});

/** A repository whose post-checkout hook records its own process id, git's and its sleep's, then stays running until a SIGTERM, which it records too. */
function repoWithSlowPostCheckoutHook() {
  const repoPath = makeRepo();
  const signals = tempDirs.make('of-hook-signals-');
  const pidFile = join(signals, 'pids');
  const terminationFile = join(signals, 'terminated');
  pidFiles.push(pidFile);
  const hookPath = join(repoPath, '.git', 'hooks', 'post-checkout');
  // The trap records with a builtin: a command it started would be in the group and die of the close's second SIGTERM.
  writeFileSync(hookPath, `#!/bin/sh\ntrap ': > "${terminationFile}"; exit 1' TERM\nsleep ${HOOK_SLEEP_SECONDS} &\necho "$$ $PPID $!" > "${pidFile}.partial"\nmv "${pidFile}.partial" "${pidFile}"\nwait\n`);
  chmodSync(hookPath, 0o755);
  const runningProcessIds = async (): Promise<number[]> => {
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 20_000 });
    return processIdsIn(pidFile);
  };
  const wasHookTerminated = () => existsSync(terminationFile);
  return { repoPath, runningProcessIds, wasHookTerminated };
}

const bootDaemon = async (options: DaemonOptions = {}) => {
  const config = loadConfig({ OPENFLEET_HOME: tempDirs.make('of-add-shutdown-'), OPENFLEET_PORT: '0', OPENFLEET_E2E: '1' });
  daemon = await startDaemon(config, options);
  return { config, daemon };
};

const requestWorktreeSession = ({ config, daemon: running }: { config: Config; daemon: Daemon }, repoPath: string): void => {
  const body = { name: 'Nori', emoji: 'N', directory: repoPath, repoPath, branchName: 'task/slow-hook', model: 'opus', harness: 'fake', permissionMode: 'plan' };
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${config.adminToken}` };
  // The daemon drops the connection when it closes, so this request has no answer to read.
  void fetch(`${running.server.url}/api/sessions`, { method: 'POST', headers, body: JSON.stringify(body) }).catch(() => undefined);
};

/** Holds the close in its awaited stops, as a slow poll of an integration does, until the returned function is called. */
function holdTheCloseInItsAwaitedStops(): () => void {
  let release = () => {};
  const slowStop = new Promise<void>((resolve) => { release = resolve; });
  vi.spyOn(daemon!.integrationPoller, 'stop').mockReturnValue(slowStop);
  heldCloseReleases.push(release);
  return release;
}

// The order in which the post-checkout hook records the process ids.
const RECORDED_PROCESS_NAMES = ['hook $$', 'git $PPID', 'sleep $!'];

/** Reads the program by its name alone: a command line or a path can carry private data into a test log. */
const describeProcess = (pid: number): string => {
  try {
    const columns = execFileSync('ps', ['-o', 'ppid=,pgid=,stat=,comm=', '-p', String(pid)], { encoding: 'utf8' });
    const [ppid, pgid, state, ...programPath] = columns.trim().split(/\s+/);
    return `ppid ${ppid}, pgid ${pgid}, state ${state}, program ${basename(programPath.join(' '))}`;
  } catch {
    return 'ps has no answer for it';
  }
};

const describeSurvivors = (processIds: number[], wasHookTerminated: () => boolean): string => {
  const survivorLines = processIds.flatMap((pid, rank) => (isAlive(pid) ? [`${RECORDED_PROCESS_NAMES[rank]} is alive: pid ${pid}, ${describeProcess(pid)}`] : []));
  // A process that exits after the last poll has no survivor line: the recorded ids still give its role.
  const recordedIdsLine = `recorded process ids: ${RECORDED_PROCESS_NAMES.map((name, rank) => `${name} = ${processIds[rank]}`).join(', ')}`;
  const markerLine = `hook termination marker: ${wasHookTerminated() ? 'written' : 'missing'}`;
  const loadLine = `load average: ${loadavg().map((load) => load.toFixed(1)).join(' ')}`;
  return [...survivorLines, recordedIdsLine, markerLine, loadLine].join('\n');
};

const expectAllStopped = (processIds: number[], wasHookTerminated: () => boolean) =>
  vi.waitFor(() => expect(processIds.filter(isAlive)).toEqual([]), { timeout: LONG_WALL_CLOCK_WAIT_MS, interval: 20 }).catch((error: Error) => {
    error.message = `${error.message}\n${describeSurvivors(processIds, wasHookTerminated)}`;
    throw error;
  });

describe('the daemon close while git worktree add is in its post-checkout hook', () => {
  it('sends SIGTERM to the hook and stops git', async () => {
    const { config, daemon: running } = await bootDaemon();
    const { repoPath, runningProcessIds, wasHookTerminated } = repoWithSlowPostCheckoutHook();
    requestWorktreeSession({ config, daemon: running }, repoPath);
    const processIds = await runningProcessIds();

    await running.close();
    daemon = undefined;

    await expectAllStopped(processIds, wasHookTerminated);
    expect(wasHookTerminated()).toBe(true);
  }, TEST_TIMEOUT_MS);

  it('stops the hook and git before the other stops are over', async () => {
    const { config, daemon: running } = await bootDaemon();
    const releaseTheClose = holdTheCloseInItsAwaitedStops();
    const { repoPath, runningProcessIds, wasHookTerminated } = repoWithSlowPostCheckoutHook();
    requestWorktreeSession({ config, daemon: running }, repoPath);
    const processIds = await runningProcessIds();

    const closing = running.close();
    daemon = undefined;

    await expectAllStopped(processIds, wasHookTerminated);
    releaseTheClose();
    await closing;
  }, TEST_TIMEOUT_MS);

  it('stops a worktree add that starts while the close is waiting for another stop', async () => {
    const { config, daemon: running } = await bootDaemon();
    const releaseTheClose = holdTheCloseInItsAwaitedStops();
    const { repoPath, runningProcessIds, wasHookTerminated } = repoWithSlowPostCheckoutHook();

    const closing = running.close();
    daemon = undefined;
    requestWorktreeSession({ config, daemon: running }, repoPath);
    const processIds = await runningProcessIds();
    releaseTheClose();
    await closing;

    await expectAllStopped(processIds, wasHookTerminated);
  }, TEST_TIMEOUT_MS);

  const powerThatFailsToClose: DaemonOptions = { power: { api: { acquire: () => ({ release: () => {} }), close: () => Promise.reject(new Error('power close failed')) } } };
  it.each([
    { failingStep: 'closing the sessions', options: {}, breakTheStep: () => { vi.spyOn(SessionService.prototype, 'closeAll').mockRejectedValue(new Error('closeAll failed')); } },
    { failingStep: 'closing the power assertion', options: powerThatFailsToClose, breakTheStep: () => {} },
  ])('stops a worktree add started during a close where $failingStep fails', async ({ options, breakTheStep }) => {
    const { config, daemon: running } = await bootDaemon(options);
    const releaseTheClose = holdTheCloseInItsAwaitedStops();
    breakTheStep();
    const { repoPath, runningProcessIds, wasHookTerminated } = repoWithSlowPostCheckoutHook();

    const closing = running.close().then(() => 'closed', () => 'failed');
    requestWorktreeSession({ config, daemon: running }, repoPath);
    const processIds = await runningProcessIds();
    releaseTheClose();

    expect(await closing).toBe('failed');
    await expectAllStopped(processIds, wasHookTerminated);
    await running.server.close();
    daemon = undefined;
  }, TEST_TIMEOUT_MS);
});
