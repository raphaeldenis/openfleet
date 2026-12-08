import { execFile } from 'node:child_process';

const LSOF_TIMEOUT_MS = 20_000;
const LSOF_MAX_BYTES = 32 * 1024 * 1024;
const NAME_FIELD_PREFIX = 'n';

export interface ProcessWorkingDirectoriesOptions {
  executable?: string;
}

/**
 * Returns a probe that lists the working directory of every process the user can see (`lsof -d cwd`). Any failure (a missing binary,
 * a timeout, a non-zero exit even with partial output) makes the probe unavailable, which the caller reads as every worktree in use.
 */
export function createProcessWorkingDirectoriesProbe({ executable = 'lsof' }: ProcessWorkingDirectoriesOptions = {}): () => Promise<string[] | undefined> {
  return () => new Promise((resolve) => {
    execFile(executable, ['-d', 'cwd', '-Fn'], { timeout: LSOF_TIMEOUT_MS, maxBuffer: LSOF_MAX_BYTES }, (error, stdout) => {
      if (error !== null) return resolve(undefined);
      resolve(stdout.split('\n').filter((line) => line.startsWith(NAME_FIELD_PREFIX)).map((line) => line.slice(NAME_FIELD_PREFIX.length)));
    });
  });
}

export const processWorkingDirectories = createProcessWorkingDirectoriesProbe();
