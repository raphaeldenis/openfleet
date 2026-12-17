import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createLsofLeftoverProcessLister } from './lsofLeftoverProcessLister.js';

const capturedLsofOutput = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '__fixtures__', 'lsof-cwd-listing.txt'), 'utf8');
const WORKTREE = '/private/tmp/of-lsof-fixture/worktrees/feat-x';
const UNRELATED_DAEMON_PID = 1;

function listerOver(runLsof: () => Promise<string | undefined>, daemonPid = UNRELATED_DAEMON_PID) {
  return createLsofLeftoverProcessLister({ runLsof, daemonPid });
}

describe('the lsof leftover process lister', () => {
  it('names the processes whose working directory is the worktree or inside it', async () => {
    const list = listerOver(async () => capturedLsofOutput);

    const leftovers = await list({ worktreePath: WORKTREE });

    expect(leftovers).toEqual([{ pid: 56525, name: 'sleep' }, { pid: 56527, name: 'sleep' }, { pid: 56529, name: 'node' }]);
  });

  it('does not take a sibling worktree whose name starts the same for part of this one', async () => {
    const list = listerOver(async () => capturedLsofOutput);

    const leftovers = await list({ worktreePath: '/private/tmp/of-lsof-fixture/worktrees/feat-x0' });

    expect(leftovers).toEqual([{ pid: 56531, name: 'sleep' }]);
  });

  it('finds nothing when the worktree is clean', async () => {
    const list = listerOver(async () => capturedLsofOutput);

    expect(await list({ worktreePath: '/private/tmp/of-lsof-fixture/worktrees/clean' })).toEqual([]);
  });

  it('leaves the daemon itself out', async () => {
    const list = listerOver(async () => capturedLsofOutput, 56529);

    const leftovers = await list({ worktreePath: WORKTREE });

    expect(leftovers).toEqual([{ pid: 56525, name: 'sleep' }, { pid: 56527, name: 'sleep' }]);
  });

  it('is unavailable when lsof gives no answer', async () => {
    const list = listerOver(async () => undefined);

    expect(await list({ worktreePath: WORKTREE })).toBeUndefined();
  });

  it('is unavailable, without throwing, when running lsof rejects', async () => {
    const list = listerOver(async () => { throw new Error('spawn lsof ENOENT'); });

    expect(await list({ worktreePath: WORKTREE })).toBeUndefined();
  });
});
