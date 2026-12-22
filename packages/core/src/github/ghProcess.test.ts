import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { settleWithinLongWait } from '../__testing__/wallClockWait.js';
import { createFakeGh, ghPullRequestJson } from './fakeGh.testkit.js';
import { createGhRunner } from './ghProcess.js';
import { createGhPullRequestPort } from './ghPullRequestPort.js';

const GH_SLEEPER_COMMAND = 'sleep 7301';
const DESCENDANT_SLEEPER_COMMAND = 'sleep 7302';
const POLL_EVERY_MS = 20;
const GRACE_AFTER_REJECTION_MS = 500;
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
const pidWrittenIn = (file: string): number | undefined => {
  if (!existsSync(file)) return undefined;
  const text = readFileSync(file, 'utf8').trim();
  return text === '' ? undefined : Number(text);
};

interface SleepingGh {
  executable: string;
  /** The pids the stand-in has written so far; a pid is undefined until the stand-in wrote it. */
  launched(): { ghPid?: number; descendantPid?: number };
  waitForLaunch(): Promise<{ ghPid: number; descendantPid: number }>;
}

const sleepingGhs: SleepingGh[] = [];

/** A gh stand-in in its own script: it starts a descendant sleeper, writes both pids, then becomes a recognisable sleeper that never answers. */
const createSleepingGh = (): SleepingGh => {
  const directory = mkdtempSync(join(tmpdir(), 'openfleet-sleeping-gh-'));
  const executable = join(directory, 'gh');
  const ghPidFile = join(directory, 'gh-pid');
  const descendantPidFile = join(directory, 'descendant-pid');
  writeFileSync(executable, `#!/bin/sh\n${DESCENDANT_SLEEPER_COMMAND} &\necho $! > '${descendantPidFile}'\necho $$ > '${ghPidFile}'\nexec ${GH_SLEEPER_COMMAND}\n`);
  chmodSync(executable, 0o755);
  const launched = () => ({ ghPid: pidWrittenIn(ghPidFile), descendantPid: pidWrittenIn(descendantPidFile) });
  const waitForLaunch = () => settleWithinLongWait({
    what: 'the sleeping gh writing its pids',
    work: (async () => {
      for (;;) {
        const { ghPid, descendantPid } = launched();
        if (ghPid !== undefined && descendantPid !== undefined) return { ghPid, descendantPid };
        await pause(POLL_EVERY_MS);
      }
    })(),
  });
  const sleepingGh = { executable, launched, waitForLaunch };
  sleepingGhs.push(sleepingGh);
  return sleepingGh;
};

const waitUntilGone = (pid: number): Promise<void> => settleWithinLongWait({
  what: `process ${pid} disappearing`,
  work: (async () => { while (isAlive(pid)) await pause(POLL_EVERY_MS); })(),
});

const killIfStillOurs = (pid: number | undefined, expectedCommand: string): void => {
  const isOurSleeper = pid !== undefined && isAlive(pid) && commandOf(pid) === expectedCommand;
  if (isOurSleeper) process.kill(pid, 'SIGKILL');
};

afterEach(() => {
  for (const { launched } of sleepingGhs.splice(0)) {
    const { ghPid, descendantPid } = launched();
    killIfStillOurs(ghPid, GH_SLEEPER_COMMAND);
    killIfStillOurs(descendantPid, DESCENDANT_SLEEPER_COMMAND);
  }
});

describe('the gh runner', () => {
  it('rejects with an AbortError and ends gh together with its descendant when the caller aborts after the spawn', async () => {
    const sleepingGh = createSleepingGh();
    const runGh = createGhRunner({ ghExecutable: sleepingGh.executable });
    const controller = new AbortController();

    const failure = runGh(['pr', 'view'], { signal: controller.signal }).catch((error: unknown) => error);
    const { ghPid, descendantPid } = await sleepingGh.waitForLaunch();
    controller.abort();
    const error = await settleWithinLongWait({ what: 'the aborted gh run', work: failure });

    expect((error as Error).name).toBe('AbortError');
    await waitUntilGone(ghPid);
    await waitUntilGone(descendantPid);
    expect([isAlive(ghPid), isAlive(descendantPid)]).toEqual([false, false]);
  });

  it('rejects with an AbortError and leaves no gh process alive when the signal is already aborted before the call', async () => {
    const sleepingGh = createSleepingGh();
    const runGh = createGhRunner({ ghExecutable: sleepingGh.executable });

    const failure = runGh(['pr', 'view'], { signal: AbortSignal.abort() }).catch((error: unknown) => error);
    const error = await settleWithinLongWait({ what: 'the pre-aborted gh run', work: failure });
    await pause(GRACE_AFTER_REJECTION_MS);

    const { ghPid, descendantPid } = sleepingGh.launched();
    const survivors = [ghPid, descendantPid].filter((pid): pid is number => pid !== undefined && isAlive(pid));
    expect([(error as Error).name, survivors]).toEqual(['AbortError', []]);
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
    const { ghPid } = await sleepingGh.waitForLaunch();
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
