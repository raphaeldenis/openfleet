import { leftoverProcessesFindingOf, type LeftoverProcessesFinding } from './leftoverProcessesFinding.js';
import type { LeftoverProcessLister } from './lsofLeftoverProcessLister.js';

/** After the end of a session its own processes get this long to exit before the worktree is looked at. */
export const LEFTOVER_PROCESSES_GRACE_MS = 2000;

export interface ClosedSession {
  id: string;
  name: string;
  directory: string;
  /** Set only for a session created in a worktree of its own. */
  branch?: string;
  parentId?: string;
}

export interface LeftoverProcessesWatchDeps {
  lister: LeftoverProcessLister;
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
      const leftovers = await this.deps.lister({ worktreePath: session.directory });
      const hasNoLeftover = leftovers === undefined || leftovers.length === 0;
      if (hasNoLeftover) return;
      this.deps.report(session, leftoverProcessesFindingOf(leftovers));
    } catch {
      // Looking for leftovers never breaks the end of a session.
    }
  }
}
