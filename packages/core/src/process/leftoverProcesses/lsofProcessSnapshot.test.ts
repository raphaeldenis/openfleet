import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createLsofProcessSnapshot } from './lsofProcessSnapshot.js';

const capturedLsofOutput = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '__fixtures__', 'lsof-cwd-listing.txt'), 'utf8');

describe('the lsof process snapshot', () => {
  it('reads the pid, the command name and the working directory of each process of a real lsof output', async () => {
    const snapshot = createLsofProcessSnapshot({ runLsof: async () => capturedLsofOutput });

    const workingDirectories = await snapshot();

    expect(workingDirectories).toEqual([
      { pid: 56525, name: 'sleep', directory: '/private/tmp/of-lsof-fixture/worktrees/feat-x' },
      { pid: 56527, name: 'sleep', directory: '/private/tmp/of-lsof-fixture/worktrees/feat-x/sub' },
      { pid: 56529, name: 'node', directory: '/private/tmp/of-lsof-fixture/worktrees/feat-x' },
      { pid: 56531, name: 'sleep', directory: '/private/tmp/of-lsof-fixture/worktrees/feat-x0' },
      { pid: 56533, name: 'sleep', directory: '/private/tmp/of-lsof-fixture/elsewhere' },
    ]);
  });

  it('keeps a command name with spaces whole, skips blank lines and reads a pid that comes back', async () => {
    const output = ['p10', 'cGoogle Chrome Helper', 'fcwd', 'n/work/a b', '', 'p10', 'cGoogle Chrome Helper', 'fcwd', 'n/work/c', ''].join('\n');
    const snapshot = createLsofProcessSnapshot({ runLsof: async () => output });

    const workingDirectories = await snapshot();

    expect(workingDirectories).toEqual([{ pid: 10, name: 'Google Chrome Helper', directory: '/work/a b' }, { pid: 10, name: 'Google Chrome Helper', directory: '/work/c' }]);
  });

  it('ignores a directory line that no process line opened', async () => {
    const snapshot = createLsofProcessSnapshot({ runLsof: async () => 'n/orphan\np5\ncnode\nn/work\n' });

    expect(await snapshot()).toEqual([{ pid: 5, name: 'node', directory: '/work' }]);
  });

  it('is unavailable when lsof gives no answer', async () => {
    expect(await createLsofProcessSnapshot({ runLsof: async () => undefined })()).toBeUndefined();
  });

  it('is unavailable, without throwing, when running lsof rejects', async () => {
    const snapshot = createLsofProcessSnapshot({ runLsof: async () => { throw new Error('spawn lsof ENOENT'); } });

    expect(await snapshot()).toBeUndefined();
  });
});
