import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { settleWithinLongWait } from '../__testing__/wallClockWait.js';
import { createFakeGh, ghPullRequestJson } from './fakeGh.testkit.js';
import { createGhRunner } from './ghProcess.js';
import { createGhPullRequestPort } from './ghPullRequestPort.js';

const SLEEPER_COMMAND = 'sleep 7301';
const POLL_EVERY_MS = 20;
const pullRequest = { repo: 'acme/widgets', number: 7 };

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const commandOf = (pid: number): string => {
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', 'command=']).toString().trim();
  } catch {
    return '';
  }
};

const launchedPids: number[] = [];

/** A gh stand-in that writes its pid, then becomes a recognisable sleeper that never answers. */
const createSleepingGh = () => {
  const directory = mkdtempSync(join(tmpdir(), 'openfleet-sleeping-gh-'));
  const executable = join(directory, 'gh');
  const pidFile = join(directory, 'pid');
  writeFileSync(executable, `#!/bin/sh\necho $$ > '${pidFile}'\nexec ${SLEEPER_COMMAND}\n`);
  chmodSync(executable, 0o755);
  const waitForPid = (): Promise<number> => settleWithinLongWait({
    what: 'the sleeping gh writing its pid',
    work: (async () => {
      while (!existsSync(pidFile) || readFileSync(pidFile, 'utf8').trim() === '') await pause(POLL_EVERY_MS);
      const pid = Number(readFileSync(pidFile, 'utf8').trim());
      launchedPids.push(pid);
      return pid;
    })(),
  });
  return { executable, waitForPid };
};

const waitUntilGone = (pid: number): Promise<void> => settleWithinLongWait({
  what: `process ${pid} disappearing`,
  work: (async () => { while (isAlive(pid)) await pause(POLL_EVERY_MS); })(),
});

afterEach(() => {
  for (const pid of launchedPids.splice(0)) {
    const isOurSleeper = isAlive(pid) && commandOf(pid) === SLEEPER_COMMAND;
    if (isOurSleeper) process.kill(pid, 'SIGKILL');
  }
});

describe('the gh runner', () => {
  it('rejects with an AbortError and ends the process group of gh when the caller aborts after the spawn', async () => {
    const sleepingGh = createSleepingGh();
    const runGh = createGhRunner({ ghExecutable: sleepingGh.executable });
    const controller = new AbortController();

    const running = runGh(['pr', 'view'], { signal: controller.signal });
    const failure = running.catch((error: unknown) => error);
    const ghPid = await sleepingGh.waitForPid();
    controller.abort();
    const error = await settleWithinLongWait({ what: 'the aborted gh run', work: failure });

    expect((error as Error).name).toBe('AbortError');
    await waitUntilGone(ghPid);
    expect(isAlive(ghPid)).toBe(false);
  });

  it('rejects with an AbortError when the signal is already aborted before the call', async () => {
    const sleepingGh = createSleepingGh();
    const runGh = createGhRunner({ ghExecutable: sleepingGh.executable });

    const failure = runGh(['pr', 'view'], { signal: AbortSignal.abort() }).catch((error: unknown) => error);
    const error = await settleWithinLongWait({ what: 'the pre-aborted gh run', work: failure });

    expect((error as Error).name).toBe('AbortError');
  });

  it('answers as before when called without a signal', async () => {
    const fakeGh = createFakeGh({ stdout: 'hello' });
    const runGh = createGhRunner({ ghExecutable: fakeGh.executable });

    const stdout = await runGh(['pr', 'view']);

    expect(stdout).toBe('hello');
  });

  it('answers as before when the signal is never aborted', async () => {
    const fakeGh = createFakeGh({ stdout: 'hello' });
    const runGh = createGhRunner({ ghExecutable: fakeGh.executable });

    const stdout = await runGh(['pr', 'view'], { signal: new AbortController().signal });

    expect(stdout).toBe('hello');
  });
});

describe('the gh pull request port', () => {
  it('rejects snapshotOf with an AbortError when the caller aborts the signal it passed', async () => {
    const sleepingGh = createSleepingGh();
    const port = createGhPullRequestPort({ ghExecutable: sleepingGh.executable });
    const controller = new AbortController();

    const failure = port.snapshotOf(pullRequest, { signal: controller.signal }).catch((error: unknown) => error);
    const ghPid = await sleepingGh.waitForPid();
    controller.abort();
    const error = await settleWithinLongWait({ what: 'the aborted snapshot', work: failure });

    expect((error as Error).name).toBe('AbortError');
    await waitUntilGone(ghPid);
  });

  it('answers a snapshot as before when called without options', async () => {
    const fakeGh = createFakeGh({ stdout: ghPullRequestJson({ headRefOid: 'a'.repeat(40) }) });
    const port = createGhPullRequestPort({ ghExecutable: fakeGh.executable });

    const snapshot = await port.snapshotOf(pullRequest);

    expect(snapshot).toEqual({ state: 'OPEN', headSha: 'a'.repeat(40), checkOutcomes: [] });
  });
});
