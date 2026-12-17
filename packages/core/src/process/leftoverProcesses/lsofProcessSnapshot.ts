import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { parse } from 'node:path';
import type { ProcessWorkingDirectoriesSnapshot, ProcessWorkingDirectory } from './leftoverProcess.js';

/** Runs `lsof` and returns its field output; `undefined` when it is not installed, fails or times out. */
export type RunLsof = () => Promise<string | undefined>;

export const LSOF_TIMEOUT_MS = 10_000;
const LSOF_MAX_BYTES = 32 * 1024 * 1024;
const LSOF_ARGUMENTS = ['-d', 'cwd', '-Fpcn', '+c', '0'];

const PROCESS_ID_FIELD = 'p';
const COMMAND_NAME_FIELD = 'c';
const DIRECTORY_FIELD = 'n';

/** How long after its timeout the answer is given up on, when the probe or a child of it still holds the output open. */
export const LSOF_DEADLINE_MARGIN_MS = 1000;
const NEUTRAL_DIRECTORY = parse(tmpdir()).root;

interface SystemLsofRunnerOptions {
  executable?: string;
  timeoutMs?: number;
  extraDeadlineMs?: number;
}

/**
 * Runs `lsof` on every process the user can see, from a neutral directory so the probe is never counted in the folder it looks at.
 * Only the probe the daemon started is ever killed (SIGKILL at the timeout); a deadline of its own ends the wait when the output stays open.
 */
export function createSystemLsofRunner({ executable = 'lsof', timeoutMs = LSOF_TIMEOUT_MS, extraDeadlineMs = LSOF_DEADLINE_MARGIN_MS }: SystemLsofRunnerOptions = {}): RunLsof {
  return () => new Promise((resolve) => {
    const probe = execFile(executable, LSOF_ARGUMENTS, { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: LSOF_MAX_BYTES, cwd: NEUTRAL_DIRECTORY }, (error, stdout) => {
      clearTimeout(deadline);
      resolve(error === null ? stdout : undefined);
    });
    const deadline = setTimeout(() => { probe.kill('SIGKILL'); resolve(undefined); }, timeoutMs + extraDeadlineMs);
    deadline.unref();
  });
}

export const runSystemLsof: RunLsof = createSystemLsofRunner();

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

export function createLsofProcessSnapshot({ runLsof }: { runLsof: RunLsof }): ProcessWorkingDirectoriesSnapshot {
  return async () => {
    const lsofOutput = await runLsof().catch(() => undefined);
    return lsofOutput === undefined ? undefined : parseWorkingDirectories(lsofOutput);
  };
}
