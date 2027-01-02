import { readdirSync } from 'node:fs';

/**
 * The worktrees root is reachable when it can be read and holds something. A missing, unreadable or empty root cannot be told from a
 * volume that is away, or from a root the daemon recreated while the real one is elsewhere: it proves nothing about what is under it.
 */
export function isWorktreesRootReachable(worktreesRoot: string): boolean {
  try {
    return readdirSync(worktreesRoot).length > 0;
  } catch {
    return false;
  }
}
