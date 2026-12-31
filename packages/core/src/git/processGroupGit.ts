import { spawn } from 'node:child_process';
import { killProcessGroup } from './scriptProcess.js';

export interface GitFailure {
  /** The time limit ran out while git was still running: git and every process of its group are killed. */
  isTimedOut: boolean;
  /** `terminateRunningGitGroups` signalled git while it was still running. */
  isStoppedByDaemon: boolean;
  isGitMissing: boolean;
  /** The command line followed by everything git and its hooks printed on stderr, or by why git could not be started. */
  message: string;
}

// ponytail: one list per process, which is one daemon; hand each daemon its own if two ever share a process.
const runningGroups = new Map<number, { markStopped: () => void }>();

/** Sends SIGTERM to every group whose git is running: a detached group gets no signal of the daemon's own. */
export function terminateRunningGitGroups(): void {
  runningGroups.forEach(({ markStopped }, pid) => {
    markStopped();
    killProcessGroup(pid, 'SIGTERM');
  });
}

/**
 * Runs git as the leader of its own process group, so that the time limit also stops the hooks and checkout helpers git started.
 * A process that opens a session of its own leaves the group and is not stopped.
 * Answers undefined when git exits 0, also when a process it left behind still holds its output at the time limit.
 */
export function runGitInProcessGroup(args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }): Promise<GitFailure | undefined> {
  return new Promise((resolve) => {
    const stderrChunks: Buffer[] = [];
    let isTimedOut = false;
    let isStoppedByDaemon = false;
    const child = spawn('git', args, { cwd: options.cwd, env: options.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    // stdout stays a drained pipe: a git that outlives the daemon then dies writing to it and removes its unfinished worktree.
    child.stdout?.resume();
    child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    if (child.pid !== undefined) runningGroups.set(child.pid, { markStopped: () => { isStoppedByDaemon = true; } });
    // Listed only while git runs: what a hook leaves behind after that is not stopped.
    child.on('exit', () => runningGroups.delete(child.pid!));

    const timer = setTimeout(() => {
      const isGitStillRunning = child.exitCode === null && child.signalCode === null;
      if (isGitStillRunning && child.pid !== undefined) {
        isTimedOut = true;
        killProcessGroup(child.pid, 'SIGKILL');
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, options.timeoutMs);

    const finish = (failure: GitFailure | undefined): void => {
      clearTimeout(timer);
      resolve(failure);
    };
    const failureWith = (output: string, { isGitMissing }: { isGitMissing: boolean }): GitFailure => ({
      isTimedOut, isStoppedByDaemon, isGitMissing, message: `Command failed: git ${args.join(' ')}\n${output}`,
    });
    const printedOutput = () => Buffer.concat(stderrChunks).toString('utf8');
    child.on('error', (error: NodeJS.ErrnoException) => finish(failureWith(error.message, { isGitMissing: error.code === 'ENOENT' })));
    child.on('close', (code) => finish(code === 0 ? undefined : failureWith(printedOutput(), { isGitMissing: false })));
  });
}
