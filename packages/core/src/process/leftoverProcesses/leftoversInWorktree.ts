import { sep } from 'node:path';
import type { LeftoverProcess, ProcessWorkingDirectory } from './leftoverProcess.js';

interface LeftoversQuery {
  workingDirectories: ProcessWorkingDirectory[];
  /** Every path the worktree is known by; a working directory is inside the worktree when it is one of them or under one. */
  worktreeRoots: string[];
  daemonPid: number;
}

/** Returns each process once, in the order the machine listed them, however many working directories it reported. */
export function leftoversInWorktree({ workingDirectories, worktreeRoots, daemonPid }: LeftoversQuery): LeftoverProcess[] {
  const isInsideWorktree = (directory: string) => worktreeRoots.some((root) => directory === root || directory.startsWith(root + sep));
  const leftoverByPid = new Map<number, LeftoverProcess>();
  for (const { pid, name, directory } of workingDirectories) {
    const isDaemon = pid === daemonPid;
    if (isDaemon || !isInsideWorktree(directory) || leftoverByPid.has(pid)) continue;
    leftoverByPid.set(pid, { pid, name });
  }
  return [...leftoverByPid.values()];
}
