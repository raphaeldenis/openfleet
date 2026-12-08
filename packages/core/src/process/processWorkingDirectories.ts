import { execFile } from 'node:child_process';

const LSOF_TIMEOUT_MS = 20_000;
const LSOF_MAX_BYTES = 32 * 1024 * 1024;
const NAME_FIELD_PREFIX = 'n';

/** The working directory of every process the user can see (`lsof -d cwd`); undefined when lsof cannot answer, so the caller treats every worktree as in use. */
export function processWorkingDirectories(): Promise<string[] | undefined> {
  return new Promise((resolve) => {
    execFile('lsof', ['-d', 'cwd', '-Fn'], { timeout: LSOF_TIMEOUT_MS, maxBuffer: LSOF_MAX_BYTES }, (error, stdout) => {
      const hasAnswered = error === null || (error as { code?: unknown }).code === 1;
      if (!hasAnswered) return resolve(undefined);
      resolve(stdout.split('\n').filter((line) => line.startsWith(NAME_FIELD_PREFIX)).map((line) => line.slice(NAME_FIELD_PREFIX.length)));
    });
  });
}
