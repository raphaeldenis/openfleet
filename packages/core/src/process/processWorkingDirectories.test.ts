import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createTempDirTracker } from '../tempDirTracker.js';
import { createProcessWorkingDirectoriesProbe } from './processWorkingDirectories.js';

const tempDirs = createTempDirTracker();
afterEach(() => tempDirs.removeAll());

/** An executable that stands in for lsof: prints the given text, then exits with the given code. */
function aFakeLsof({ stdout, exitCode }: { stdout: string; exitCode: number }): string {
  const executable = join(tempDirs.make('of-fake-lsof-'), 'lsof');
  writeFileSync(executable, `#!/bin/sh\nprintf '%s' '${stdout}'\nexit ${exitCode}\n`);
  chmodSync(executable, 0o755);
  return executable;
}

describe('the process working directories probe', () => {
  it('lists the working directory of every process when lsof succeeds', async () => {
    const probe = createProcessWorkingDirectoriesProbe({ executable: aFakeLsof({ stdout: 'p1\nn/work/a\np2\nn/work/b\n', exitCode: 0 }) });

    expect(await probe()).toEqual(['/work/a', '/work/b']);
  });

  it('is unavailable when lsof exits 1, whatever partial output it printed: a partial list proves nothing', async () => {
    const probe = createProcessWorkingDirectoriesProbe({ executable: aFakeLsof({ stdout: 'p1\nn/work/a\n', exitCode: 1 }) });

    expect(await probe()).toBeUndefined();
  });

  it('is unavailable when lsof exits 1 with no output', async () => {
    const probe = createProcessWorkingDirectoriesProbe({ executable: aFakeLsof({ stdout: '', exitCode: 1 }) });

    expect(await probe()).toBeUndefined();
  });

  it('is unavailable when lsof is not installed', async () => {
    const probe = createProcessWorkingDirectoriesProbe({ executable: '/nonexistent/lsof' });

    expect(await probe()).toBeUndefined();
  });
});
