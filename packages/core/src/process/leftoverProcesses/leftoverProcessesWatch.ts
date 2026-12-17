import { leftoverProcessesFindingOf, type LeftoverProcessesFinding } from './leftoverProcessesFinding.js';
import type { ProcessWorkingDirectoriesSnapshot } from './leftoverProcess.js';
import { leftoversInWorktree } from './leftoversInWorktree.js';

/** After the end of a session its own processes get this long to exit before the worktree is looked at. */
export const LEFTOVER_PROCESSES_GRACE_MS = 2000;

export interface ClosedSession {
  id: string;
  directory: string;
  /** Set only for a session created in a worktree of its own. */
  branch?: string;
  parentId?: string;
  /** When this close happened: a session closed again later has another one. */
  closedAt: string;
}

export interface LeftoverProcessesWatchDeps {
  takeSnapshot: ProcessWorkingDirectoriesSnapshot;
  daemonPid: number;
  /** False once the session was reopened, closed again or deleted: a report about an older close is stale. */
  isClosureCurrent: (session: ClosedSession) => boolean;
  /** Every path the worktree of the session is known by; none when it can no longer be told. */
  worktreeRootsOf: (session: ClosedSession) => Promise<string[]>;
  /** Runs the task once after the delay; the clock is injected so no test waits on real time. */
  schedule: (task: () => Promise<void>, delayMs: number) => void;
  report: (session: ClosedSession, finding: LeftoverProcessesFinding) => void;
}

/** Reports, never kills: a process the daemon did not start is not the daemon's to stop. */
export class LeftoverProcessesWatch {
  constructor(private readonly deps: LeftoverProcessesWatchDeps) {}

  onSessionClosed(session: ClosedSession): void {
    const ownsItsWorktree = session.branch !== undefined;
    if (!ownsItsWorktree) return;
    this.deps.schedule(() => this.reportLeftovers(session), LEFTOVER_PROCESSES_GRACE_MS);
  }

  private async reportLeftovers(session: ClosedSession): Promise<void> {
    try {
      if (!this.deps.isClosureCurrent(session)) return;
      const workingDirectories = await this.deps.takeSnapshot();
      if (workingDirectories === undefined) return;
      const worktreeRoots = await this.deps.worktreeRootsOf(session);
      const leftovers = leftoversInWorktree({ workingDirectories, worktreeRoots, daemonPid: this.deps.daemonPid });
      const hasNoLeftover = leftovers.length === 0;
      if (hasNoLeftover || !this.deps.isClosureCurrent(session)) return;
      this.deps.report(session, leftoverProcessesFindingOf(leftovers));
    } catch {
      // Looking for leftovers never breaks the end of a session.
    }
  }
}
