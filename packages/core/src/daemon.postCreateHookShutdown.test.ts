import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LONG_WALL_CLOCK_WAIT_MS } from './__testing__/wallClockWait.js';
import { loadConfig, type Config } from './config.js';
import { startDaemon, type Daemon } from './daemon.js';
import { makeRepo } from './git/testRepo.js';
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
const SCRIPT_SLEEP_SECONDS = 300;
// The default time limit of a script would stop it within the wait below.
const SCRIPT_TIME_LIMIT_SECONDS = 600;
const SIGNAL_DELIVERY_MS = 500;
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

const bootDaemon = async () => {
  const config = loadConfig({ OPENFLEET_HOME: tempDirs.make('of-hook-shutdown-'), OPENFLEET_PORT: '0', OPENFLEET_E2E: '1' });
  daemon = await startDaemon(config);
  return { config, daemon };
};
type Booted = Awaited<ReturnType<typeof bootDaemon>>;

const callApi = ({ config, daemon: running }: { config: Config; daemon: Daemon }, method: 'POST' | 'PATCH', route: string, body: unknown): Promise<Response> => {
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${config.adminToken}` };
  return fetch(`${running.server.url}${route}`, { method, headers, body: JSON.stringify(body) });
};

function executableScript(body: string): string {
  const scriptPath = join(tempDirs.make('of-hook-script-'), 'post-create.sh');
  writeFileSync(scriptPath, `#!/bin/sh\n${body}`, { mode: 0o700 });
  return scriptPath;
}

/** A script that records its own process id and its sleep's, then stays running until a SIGTERM, which it records too. */
function slowPostCreateScript() {
  const signals = tempDirs.make('of-hook-signals-');
  const pidFile = join(signals, 'pids');
  const terminationFile = join(signals, 'terminated');
  pidFiles.push(pidFile);
  // The trap records with a builtin: a command it started would be in the group and die of the close's second SIGTERM.
  const scriptPath = executableScript(`trap ': > "${terminationFile}"; exit 1' TERM\nsleep ${SCRIPT_SLEEP_SECONDS} &\necho "$$ $!" > "${pidFile}.partial"\nmv "${pidFile}.partial" "${pidFile}"\nwait\n`);
  const runningProcessIds = async (): Promise<number[]> => {
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 20_000 });
    return processIdsIn(pidFile);
  };
  const wasScriptTerminated = () => existsSync(terminationFile);
  return { scriptPath, runningProcessIds, wasScriptTerminated };
}

/** A script that leaves a process running in the background and exits 0. */
function finishedScriptLeavingAProcess() {
  const pidFile = join(tempDirs.make('of-hook-signals-'), 'pids');
  pidFiles.push(pidFile);
  const scriptPath = executableScript(`sleep ${SCRIPT_SLEEP_SECONDS} > /dev/null 2>&1 &\necho "$!" > "${pidFile}"\n`);
  return { scriptPath, leftProcessIds: () => processIdsIn(pidFile) };
}

/** Holds the close in its awaited stops, as a slow poll of an integration does, until the returned function is called. */
function holdTheCloseInItsAwaitedStops(): () => void {
  let release = () => {};
  const slowStop = new Promise<void>((resolve) => { release = resolve; });
  vi.spyOn(daemon!.integrationPoller, 'stop').mockReturnValue(slowStop);
  heldCloseReleases.push(release);
  return release;
}

/** A project that runs the script, and the repository its sessions ask a worktree of. */
async function projectWithPostCreateScript(booted: Booted, scriptPath: string) {
  const created = await callApi(booted, 'POST', '/api/projects', { name: 'Marmelade' });
  expect(created.status).toBe(201);
  const { id } = (await created.json()) as { id: string };
  const updated = await callApi(booted, 'PATCH', `/api/projects/${id}`, { postCreateHookScript: scriptPath, postCreateHookTimeoutSeconds: SCRIPT_TIME_LIMIT_SECONDS });
  expect(updated.status).toBe(200);
  return { projectId: id, repoPath: makeRepo() };
}
type WorktreeTarget = Awaited<ReturnType<typeof projectWithPostCreateScript>>;

const requestWorktreeSession = (booted: Booted, { projectId, repoPath }: WorktreeTarget): Promise<Response> => {
  const body = { name: 'Nori', emoji: 'N', projectId, directory: repoPath, repoPath, branchName: 'task/slow-script', model: 'opus', harness: 'fake', permissionMode: 'plan' };
  return callApi(booted, 'POST', '/api/sessions', body);
};

// The daemon drops the connection when it closes, so a request cut short has no answer to read.
const requestAndForget = (booted: Booted, target: WorktreeTarget): void => void requestWorktreeSession(booted, target).catch(() => undefined);

const expectAllStopped = (processIds: number[]) => vi.waitFor(() => expect(processIds.filter(isAlive)).toEqual([]), { timeout: LONG_WALL_CLOCK_WAIT_MS, interval: 20 });

describe('the daemon close while a post-create script is running', () => {
  it('stops the script and the processes it started', async () => {
    const booted = await bootDaemon();
    const { scriptPath, runningProcessIds, wasScriptTerminated } = slowPostCreateScript();
    requestAndForget(booted, await projectWithPostCreateScript(booted, scriptPath));
    const processIds = await runningProcessIds();

    await booted.daemon.close();
    daemon = undefined;

    await expectAllStopped(processIds);
    expect(wasScriptTerminated()).toBe(true);
  }, TEST_TIMEOUT_MS);

  it('stops the script before the other stops are over', async () => {
    const booted = await bootDaemon();
    const releaseTheClose = holdTheCloseInItsAwaitedStops();
    const { scriptPath, runningProcessIds } = slowPostCreateScript();
    requestAndForget(booted, await projectWithPostCreateScript(booted, scriptPath));
    const processIds = await runningProcessIds();

    const closing = booted.daemon.close();
    daemon = undefined;

    await expectAllStopped(processIds);
    releaseTheClose();
    await closing;
  }, TEST_TIMEOUT_MS);

  it('stops a script that starts while the close is waiting for another stop', async () => {
    const booted = await bootDaemon();
    const releaseTheClose = holdTheCloseInItsAwaitedStops();
    const { scriptPath, runningProcessIds } = slowPostCreateScript();
    const target = await projectWithPostCreateScript(booted, scriptPath);

    const closing = booted.daemon.close();
    daemon = undefined;
    requestAndForget(booted, target);
    const processIds = await runningProcessIds();
    releaseTheClose();
    await closing;

    await expectAllStopped(processIds);
  }, TEST_TIMEOUT_MS);

  it('leaves running what a finished script left behind', async () => {
    const booted = await bootDaemon();
    const { scriptPath, leftProcessIds } = finishedScriptLeavingAProcess();
    const answer = await requestWorktreeSession(booted, await projectWithPostCreateScript(booted, scriptPath));
    expect(answer.status).toBe(201);

    await booted.daemon.close();
    daemon = undefined;
    // A signalled process needs a moment to die.
    await new Promise((resolve) => setTimeout(resolve, SIGNAL_DELIVERY_MS));

    expect(leftProcessIds().filter(isAlive)).toHaveLength(1);
  }, TEST_TIMEOUT_MS);
});
