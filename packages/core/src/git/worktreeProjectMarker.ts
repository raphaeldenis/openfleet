import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { run, WorktreeError } from './worktrees.js';

const MARKER_FILE_NAME = 'openfleet-project';
const LONGEST_MARKER_BYTES = 256;

export interface MarkedWorktree { worktreePath: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }

/** The marker lives in the git admin folder of the worktree, so git deletes it with the worktree. */
export async function projectMarkerPathOf({ worktreePath, env, timeoutMs }: MarkedWorktree): Promise<string> {
  const { stdout } = await run(['rev-parse', '--absolute-git-dir'], { cwd: worktreePath, env, timeoutMs });
  return join(stdout.replace(/\r?\n$/, ''), MARKER_FILE_NAME);
}

/** Records the project a worktree is created for; refuses to write over anything already there. */
export async function writeProjectMarker({ projectId, ...worktree }: MarkedWorktree & { projectId: string }): Promise<void> {
  writeFileSync(await projectMarkerPathOf(worktree), projectId, { flag: 'wx' });
}

/** The project id a marker holds; undefined for a marker that is absent, unreadable or not a plain file. */
export function projectIdInMarker(markerPath: string): string | undefined {
  try {
    const marker = lstatSync(markerPath);
    const isPlainShortFile = marker.isFile() && marker.size <= LONGEST_MARKER_BYTES;
    return isPlainShortFile ? readFileSync(markerPath, 'utf8') : undefined;
  } catch {
    return undefined;
  }
}

/** Where the marker of the worktree is, undefined when git cannot say; a git that is not found throws. */
export async function findProjectMarkerPath(worktree: MarkedWorktree): Promise<string | undefined> {
  try {
    return await projectMarkerPathOf(worktree);
  } catch (error) {
    if (error instanceof WorktreeError) throw error;
    return undefined;
  }
}

export async function creatingProjectOf(worktree: MarkedWorktree): Promise<string | undefined> {
  const markerPath = await findProjectMarkerPath(worktree);
  return markerPath === undefined ? undefined : projectIdInMarker(markerPath);
}
