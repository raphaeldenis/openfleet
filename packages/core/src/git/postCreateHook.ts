import { realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import type { PostCreateHookWarning } from '@openfleet/shared';
import { basicEnvironment, runScript, startFailureReasonOfError, unstartableReasonOf, type ScriptStartFailureReason } from './scriptProcess.js';

export interface PostCreateHookInput {
  /** The project's configured script: an absolute path, never taken from a tool argument. */
  script: string;
  worktreePath: string;
  branch: string;
  repoPath: string;
  projectId?: string;
  timeoutMs: number;
}

const MAX_OUTPUT_TAIL_BYTES = 8192;
const OTHERS_CAN_WRITE = 0o002;

/** The script runs with the user's basic environment only, plus the worktree context. */
function hookEnvironment(input: PostCreateHookInput, parentEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...basicEnvironment(parentEnv),
    OPENFLEET_WORKTREE_PATH: input.worktreePath,
    OPENFLEET_BRANCH: input.branch,
    OPENFLEET_REPO_PATH: input.repoPath,
    ...(input.projectId !== undefined && { OPENFLEET_PROJECT_ID: input.projectId }),
  };
}

type HookScript = { resolvedPath: string; reason?: never } | { reason: ScriptStartFailureReason };

const isWorldWritable = (directory: string): boolean => (statSync(directory).mode & OTHERS_CAN_WRITE) !== 0;

/** Resolves the configured script once: the answered path is both the one checked and the one to start. */
function checkedHookScript(script: string): HookScript {
  if (!isAbsolute(script)) return { reason: 'not_found' };
  try {
    const resolvedPath = realpathSync(script);
    const reason = unstartableReasonOf(resolvedPath);
    if (reason) return { reason };
    if (isWorldWritable(dirname(resolvedPath))) return { reason: 'unsafe_permissions' };
    return { resolvedPath };
  } catch (error) {
    return { reason: startFailureReasonOfError(error) };
  }
}

/** The reason the script cannot be run safely, or undefined when it can. */
export function unrunnableReasonOf(script: string): ScriptStartFailureReason | undefined {
  return checkedHookScript(script).reason;
}

/**
 * Runs the project's post-create script in the new worktree and answers the warning to report, or undefined when it succeeded.
 * No shell and no argument: the branch and the paths reach the script as OPENFLEET_* variables only. The script runs as the daemon's
 * user, is refused when it is not an absolute, executable file writable by its owner only, outside a world-writable directory, and
 * is killed with its whole process group at the timeout. It never throws.
 */
export async function runPostCreateHook(input: PostCreateHookInput, options: { env?: NodeJS.ProcessEnv } = {}): Promise<PostCreateHookWarning | undefined> {
  const hookScript = checkedHookScript(input.script);
  if (hookScript.reason !== undefined) return { type: 'post_create_hook_failed', reason: hookScript.reason };

  const failure = await runScript({
    script: hookScript.resolvedPath, workingDirectory: input.worktreePath, env: hookEnvironment(input, options.env ?? process.env), timeoutMs: input.timeoutMs, maxOutputTailBytes: MAX_OUTPUT_TAIL_BYTES,
  });
  return failure && { type: 'post_create_hook_failed', ...failure };
}
