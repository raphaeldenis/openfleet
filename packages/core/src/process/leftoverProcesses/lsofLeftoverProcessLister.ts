import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { sep } from 'node:path';

export interface LeftoverProcess {
  pid: number;
  /** The short command name (lsof field `c`), never the command line. */
  name: string;
}

/** Lists the processes whose working directory is inside a worktree; `undefined` when the listing is unavailable. */
export type LeftoverProcessLister = (input: { worktreePath: string }) => Promise<LeftoverProcess[] | undefined>;

/** Runs `lsof` and returns its field output; `undefined` when it is not installed, fails or times out. */
export type RunLsof = () => Promise<string | undefined>;

export const LSOF_TIMEOUT_MS = 10_000;
const LSOF_MAX_BYTES = 32 * 1024 * 1024;
const LSOF_ARGUMENTS = ['-d', 'cwd', '-Fpcn', '+c', '0'];

const PROCESS_ID_FIELD = 'p';
const COMMAND_NAME_FIELD = 'c';
const DIRECTORY_FIELD = 'n';

interface ProcessWorkingDirectory extends LeftoverProcess {
  directory: string;
}

/** Runs the real `lsof` on every process the user can see. */
export const runSystemLsof: RunLsof = () => new Promise((resolve) => {
  execFile('lsof', LSOF_ARGUMENTS, { timeout: LSOF_TIMEOUT_MS, maxBuffer: LSOF_MAX_BYTES }, (error, stdout) => resolve(error === null ? stdout : undefined));
});

/** Reads lsof field output: a `p` line opens a process, its `c` line names it, each `n` line is one working directory. */
function parseWorkingDirectories(lsofOutput: string): ProcessWorkingDirectory[] {
  const found: ProcessWorkingDirectory[] = [];
  let pid: number | undefined;
  let name = '';
  for (const line of lsofOutput.split('\n')) {
    const field = line[0];
    const value = line.slice(1);
    if (field === PROCESS_ID_FIELD) { pid = Number(value); name = ''; }
    else if (field === COMMAND_NAME_FIELD) name = value;
    else if (field === DIRECTORY_FIELD && pid !== undefined && Number.isInteger(pid)) found.push({ pid, name, directory: value });
  }
  return found;
}

const realPathOrSelf = (path: string): string => {
  try { return realpathSync.native(path); } catch { return path; }
};

export function createLsofLeftoverProcessLister({ runLsof, daemonPid }: { runLsof: RunLsof; daemonPid: number }): LeftoverProcessLister {
  return async ({ worktreePath }) => {
    const lsofOutput = await runLsof().catch(() => undefined);
    if (lsofOutput === undefined) return undefined;
    const worktreeRoots = [worktreePath, realPathOrSelf(worktreePath)];
    const isInsideWorktree = (directory: string) => worktreeRoots.some((root) => directory === root || directory.startsWith(root + sep));
    return parseWorkingDirectories(lsofOutput)
      .filter(({ pid, directory }) => pid !== daemonPid && isInsideWorktree(directory))
      .map(({ pid, name }) => ({ pid, name }));
  };
}
