import type { ClosedSession } from './leftoverProcessesWatch.js';

export interface WorktreeRootsResolverDeps {
  /** The real path of the directory of the session as it was when the session was created. */
  recordedRealPathOf: (sessionId: string) => string | null | undefined;
  realpath: (path: string) => Promise<string>;
}

/**
 * The only root of a worktree is the real path recorded at creation, and only while the directory still resolves to it:
 * a directory that is gone, moved or replaced by a link to another folder has no root, so nothing foreign is ever counted.
 */
export function createWorktreeRootsResolver({ recordedRealPathOf, realpath }: WorktreeRootsResolverDeps): (session: Pick<ClosedSession, 'id' | 'directory'>) => Promise<string[]> {
  return async ({ id, directory }) => {
    const recordedRealPath = recordedRealPathOf(id);
    if (!recordedRealPath) return [];
    const currentRealPath = await realpath(directory).catch(() => undefined);
    const isStillTheRecordedDirectory = currentRealPath === recordedRealPath;
    return isStillTheRecordedDirectory ? [recordedRealPath] : [];
  };
}
