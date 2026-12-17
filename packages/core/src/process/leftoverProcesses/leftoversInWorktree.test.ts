import { describe, expect, it } from 'vitest';
import type { ProcessWorkingDirectory } from './leftoverProcess.js';
import { leftoversInWorktree } from './leftoversInWorktree.js';

const WORKTREE = '/private/tmp/of-worktrees/feat-x';
const DAEMON_PID = 1;
const FIRST_PID = 100;
const SECOND_PID = 200;
const THIRD_PID = 300;
const inWorktree = (pid: number, name: string, subdirectory = ''): ProcessWorkingDirectory => ({ pid, name, directory: WORKTREE + subdirectory });

const leftoversOf = (workingDirectories: ProcessWorkingDirectory[], worktreeRoots = [WORKTREE]) => leftoversInWorktree({ workingDirectories, worktreeRoots, daemonPid: DAEMON_PID });

describe('the processes left in a worktree', () => {
  it('takes the processes whose working directory is the worktree or inside it', () => {
    const leftovers = leftoversOf([inWorktree(FIRST_PID, 'node'), inWorktree(SECOND_PID, 'sleep', '/packages/core')]);

    expect(leftovers).toEqual([{ pid: FIRST_PID, name: 'node' }, { pid: SECOND_PID, name: 'sleep' }]);
  });

  it('leaves out a sibling worktree whose name starts the same, and any other directory', () => {
    const leftovers = leftoversOf([{ pid: FIRST_PID, name: 'node', directory: `${WORKTREE}0` }, { pid: SECOND_PID, name: 'node', directory: '/private/tmp/elsewhere' }]);

    expect(leftovers).toEqual([]);
  });

  it('leaves out the daemon itself', () => {
    const leftovers = leftoversInWorktree({ workingDirectories: [inWorktree(DAEMON_PID, 'node'), inWorktree(SECOND_PID, 'node')], worktreeRoots: [WORKTREE], daemonPid: DAEMON_PID });

    expect(leftovers).toEqual([{ pid: SECOND_PID, name: 'node' }]);
  });

  it('counts a process once however many working directories it reports', () => {
    const leftovers = leftoversOf([inWorktree(FIRST_PID, 'node'), inWorktree(FIRST_PID, 'node', '/sub'), inWorktree(FIRST_PID, 'node'), inWorktree(SECOND_PID, 'node')]);

    expect(leftovers).toEqual([{ pid: FIRST_PID, name: 'node' }, { pid: SECOND_PID, name: 'node' }]);
  });

  it('finds the processes under any of the roots it is given: the alias of a root is a root of its own', () => {
    const aliasRoot = '/tmp/of-worktrees/feat-x';

    const leftovers = leftoversOf([inWorktree(FIRST_PID, 'node'), { pid: SECOND_PID, name: 'node', directory: `${aliasRoot}/sub` }], [WORKTREE, aliasRoot]);

    expect(leftovers).toEqual([{ pid: FIRST_PID, name: 'node' }, { pid: SECOND_PID, name: 'node' }]);
  });

  it('finds nothing when it is given no root', () => {
    expect(leftoversOf([inWorktree(THIRD_PID, 'node')], [])).toEqual([]);
  });
});
