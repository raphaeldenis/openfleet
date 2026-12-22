import { spawn, type ChildProcess } from 'node:child_process';
import { OpenFleetError } from '@openfleet/shared';
import type { z } from 'zod';

const GH_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const GH_EXIT_CODE_AUTHENTICATION_REQUIRED = 4;

export interface GhProcessOptions {
  ghExecutable?: string;
  timeoutMs?: number;
  maxBufferBytes?: number;
}

/** What one gh call may carry: a signal whose abort ends that call's gh process group. */
export interface GhCallOptions {
  signal?: AbortSignal;
}

export const badOutput = (hint: string) => new OpenFleetError('gh_bad_output', 'the GitHub CLI answered something the daemon cannot read.', { hint });

const ghTimeout = () => new OpenFleetError('gh_timeout', 'the GitHub CLI took too long to answer.', { hint: 'the daemon polls again later.' });
const ghOutputOverTheBound = () => badOutput('gh printed more than the daemon reads; narrow the request.');

/** What a failed gh run reports: a string `code` for a system error (spawn), a number for an exit status. */
interface GhProcessFailure {
  code?: string | number;
}

function ghFailureOf({ code }: GhProcessFailure): OpenFleetError {
  const isMissingBinary = code === 'ENOENT' || code === 'EACCES';
  if (isMissingBinary) return new OpenFleetError('gh_unavailable', 'the GitHub CLI is not available to the daemon.', { hint: 'install gh, or start the daemon from a shell where gh runs.' });
  if (code === GH_EXIT_CODE_AUTHENTICATION_REQUIRED) return new OpenFleetError('gh_not_authenticated', 'the GitHub CLI is not signed in.', { hint: 'run `gh auth login` in a terminal.' });
  return badOutput('gh exited with an error; check the repository, the pull request number and your access.');
}

/** gh runs as the leader of its own process group; killing the group ends gh and every child it started. A group that is already gone is fine. */
function killProcessGroupOf(child: ChildProcess): void {
  const { pid } = child;
  if (pid === undefined) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // the group has already ended
  }
}

/** gh gets only PATH, HOME and non-interactive switches: the daemon environment never reaches it, and the daemon reads no token. */
function minimalGhEnvironment(): NodeJS.ProcessEnv {
  const { PATH, HOME } = process.env;
  return {
    ...(PATH === undefined ? {} : { PATH }),
    ...(HOME === undefined ? {} : { HOME }),
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    NO_COLOR: '1',
  };
}

/**
 * Returns a function that runs gh with the given argument list (`spawn`, never a shell) and resolves with its stdout; failures are typed OpenFleetErrors.
 * Every run ends by killing gh's whole process group, whether gh answered, failed, timed out or printed too much.
 */
export function createGhRunner(options: GhProcessOptions = {}): (argv: string[], call?: GhCallOptions) => Promise<string> {
  const { ghExecutable = 'gh', timeoutMs = GH_TIMEOUT_MS, maxBufferBytes = MAX_OUTPUT_BYTES } = options;
  return (argv, { signal } = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn(ghExecutable, argv, { env: minimalGhEnvironment(), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const stdoutChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let isSettled = false;

      const finish = (settle: () => void): void => {
        if (isSettled) return;
        isSettled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        killProcessGroupOf(child);
        settle();
      };
      const abort = (): void => finish(() => reject(signal?.reason ?? new DOMException('aborted', 'AbortError')));
      const timer = setTimeout(() => finish(() => reject(ghTimeout())), timeoutMs);
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });

      child.on('error', (error: GhProcessFailure) => finish(() => reject(ghFailureOf(error))));
      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBytes += chunk.length;
        const isOverTheBound = stdoutBytes > maxBufferBytes;
        if (isOverTheBound) return finish(() => reject(ghOutputOverTheBound()));
        stdoutChunks.push(chunk);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderrBytes += chunk.length;
        const isOverTheBound = stderrBytes > maxBufferBytes;
        if (isOverTheBound) finish(() => reject(ghOutputOverTheBound()));
      });
      child.on('close', (exitCode) => finish(() => {
        const hasSucceeded = exitCode === 0;
        if (hasSucceeded) return resolve(Buffer.concat(stdoutChunks).toString('utf8'));
        return reject(ghFailureOf({ code: exitCode ?? undefined }));
      }));
    });
}

/** Parses gh's stdout as JSON and checks it against the schema; anything else is gh_bad_output. */
export function parseGhJson<Schema extends z.ZodTypeAny>(stdout: string, schema: Schema): z.output<Schema> {
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch {
    throw badOutput('gh did not print JSON; update gh and retry.');
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw badOutput('gh printed JSON of an unexpected shape; update gh and retry.');
  return parsed.data;
}
