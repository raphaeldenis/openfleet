import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createTempDirTracker } from '../../tempDirTracker.js';
import { LONG_WALL_CLOCK_WAIT_MS } from '../../__testing__/wallClockWait.js';
import { createSystemLsofRunner } from './lsofProcessSnapshot.js';

const tempDirs = createTempDirTracker();
afterEach(() => tempDirs.removeAll());

const PROBE_TIMEOUT_MS = 100;
const DEADLINE_MARGIN_MS = 200;
const SLOW_PROBE_SECONDS = 5;
const FILESYSTEM_ROOT = '/';

/** An executable that stands in for lsof: the shell script it runs is the given text. */
function aFakeLsof(script: string): string {
  const executable = join(tempDirs.make('of-fake-lsof-'), 'lsof');
  writeFileSync(executable, `#!/bin/sh\n${script}\n`);
  chmodSync(executable, 0o755);
  return executable;
}

describe('the system lsof runner', () => {
  it('returns what lsof printed', async () => {
    const runLsof = createSystemLsofRunner({ executable: aFakeLsof("printf 'p1\\ncsh\\nn/work\\n'") });

    expect(await runLsof()).toBe('p1\ncsh\nn/work\n');
  });

  it('is unavailable when lsof fails or is not installed', async () => {
    expect(await createSystemLsofRunner({ executable: aFakeLsof('exit 1') })()).toBeUndefined();
    expect(await createSystemLsofRunner({ executable: '/nonexistent/lsof' })()).toBeUndefined();
  });

  it('stops a probe that ignores SIGTERM at the timeout: it is killed for good, not asked to stop', async () => {
    const runLsof = createSystemLsofRunner({ executable: aFakeLsof(`trap '' TERM\nexec sleep ${SLOW_PROBE_SECONDS}`), timeoutMs: PROBE_TIMEOUT_MS, extraDeadlineMs: LONG_WALL_CLOCK_WAIT_MS });

    const startedAt = Date.now();
    const output = await runLsof();

    expect(output).toBeUndefined();
    expect(Date.now() - startedAt).toBeLessThan(SLOW_PROBE_SECONDS * 1000);
  });

  it('gives up at its own deadline when a grandchild of the probe keeps the output open', async () => {
    const runLsof = createSystemLsofRunner({ executable: aFakeLsof(`sleep ${SLOW_PROBE_SECONDS} &\nwait`), timeoutMs: PROBE_TIMEOUT_MS, extraDeadlineMs: DEADLINE_MARGIN_MS });

    const startedAt = Date.now();
    const output = await runLsof();

    expect(output).toBeUndefined();
    expect(Date.now() - startedAt).toBeLessThan(SLOW_PROBE_SECONDS * 1000);
  });

  it('runs from a neutral directory, so the probe itself is never counted in the folder it looks at', async () => {
    const runLsof = createSystemLsofRunner({ executable: aFakeLsof('pwd -P') });

    expect((await runLsof())?.trim()).toBe(FILESYSTEM_ROOT);
  });
});
