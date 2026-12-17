import { OPENFLEET_NOTICE_PREFIX } from '../../sessions/daemonLines.js';
import { leftoverProcessesLineOf, type LeftoverProcessesFinding } from './leftoverProcessesFinding.js';
import type { ClosedSession, LeftoverProcessesWatchDeps } from './leftoverProcessesWatch.js';

export interface LeftoverProcessesReporterDeps {
  journal: (entry: { session: ClosedSession; line: string }) => void;
  logWarning: (line: string) => void;
  tellParent: (message: { parentId: string; body: string }) => void;
}

/** Tells the journal, the log and the parent of the session; a parent that cannot be told never hides the finding from the other two. */
export function createLeftoverProcessesReporter({ journal, logWarning, tellParent }: LeftoverProcessesReporterDeps): LeftoverProcessesWatchDeps['report'] {
  return (session: ClosedSession, finding: LeftoverProcessesFinding) => {
    const line = leftoverProcessesLineOf(finding);
    journal({ session, line });
    logWarning(`session ${session.id}: ${line}`);
    if (session.parentId === undefined) return;
    const body = `${OPENFLEET_NOTICE_PREFIX} child session ${session.name} (${session.id}) ended and left processes running in its worktree, not stopped by the daemon: ${line}`;
    try {
      tellParent({ parentId: session.parentId, body });
    } catch (err) {
      logWarning(`session ${session.id}: the parent ${session.parentId} could not be told about the leftover processes: ${err instanceof Error ? err.name : 'unknown error'}`);
    }
  };
}
