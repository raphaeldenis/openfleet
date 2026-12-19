import { leftoverProcessesFindingOf, type LeftoverProcessesFinding } from './leftoverProcessesFinding.js';
import type { ProcessWorkingDirectoriesSnapshot, ProcessWorkingDirectory } from './leftoverProcess.js';
import { leftoversInWorktree } from './leftoversInWorktree.js';

/** After the end of a session its own processes get this long to exit before the worktree is looked at. */
export const LEFTOVER_PROCESSES_GRACE_MS = 2000;

/** Under the 10 s of the shutdown guard: a stop never waits longer than this for the listing running at that moment. */
export const LEFTOVER_LISTING_WAIT_AT_STOP_MS = 3000;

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
  /** Runs the task once after the delay and returns how to cancel it; the clock is injected so no test waits on real time. */
  schedule: (task: () => Promise<void>, delayMs: number) => () => void;
  report: (session: ClosedSession, finding: LeftoverProcessesFinding) => void;
}

type Snapshot = ProcessWorkingDirectory[] | undefined;

/** Reports, never kills: a process the daemon did not start is not the daemon's to stop. */
export class LeftoverProcessesWatch {
  private readonly cancelsOfWaitingSessions = new Set<() => void>();
  private runningListing: Promise<void> | undefined;
  private queuedListing: Promise<Snapshot> | undefined;
  private sessionsWaitingForTheQueuedListing: ClosedSession[] = [];
  private isStopped = false;

  constructor(private readonly deps: LeftoverProcessesWatchDeps) {}

  onSessionClosed(session: ClosedSession): void {
    const ownsItsWorktree = session.branch !== undefined;
    if (!ownsItsWorktree || this.isStopped) return;
    const cancel = this.deps.schedule(() => { this.cancelsOfWaitingSessions.delete(cancel); return this.reportLeftovers(session); }, LEFTOVER_PROCESSES_GRACE_MS);
    this.cancelsOfWaitingSessions.add(cancel);
  }

  /**
   * Cancels the sessions still waiting for their grace and waits at most LEFTOVER_LISTING_WAIT_AT_STOP_MS for the listing already running to end.
   * That listing never reports; one still running after the wait is left to end on the deadline of its probe.
   */
  async stop(): Promise<void> {
    this.isStopped = true;
    this.cancelsOfWaitingSessions.forEach((cancel) => cancel());
    this.cancelsOfWaitingSessions.clear();
    const listingToWaitFor = this.runningListing;
    if (listingToWaitFor === undefined) return;
    await this.untilEndedOrTheWaitIsOver(listingToWaitFor);
  }

  private untilEndedOrTheWaitIsOver(listing: Promise<void>): Promise<void> {
    return new Promise((resolve) => {
      const cancelTheWait = this.deps.schedule(async () => resolve(), LEFTOVER_LISTING_WAIT_AT_STOP_MS);
      void listing.then(() => { cancelTheWait(); resolve(); });
    });
  }

  private async reportLeftovers(session: ClosedSession): Promise<void> {
    try {
      if (!this.canReportOn(session)) return;
      const workingDirectories = await this.listTheMachine(session);
      if (workingDirectories === undefined) return;
      const worktreeRoots = await this.deps.worktreeRootsOf(session);
      const leftovers = leftoversInWorktree({ workingDirectories, worktreeRoots, daemonPid: this.deps.daemonPid });
      const hasNoLeftover = leftovers.length === 0;
      if (hasNoLeftover || !this.canReportOn(session)) return;
      this.deps.report(session, leftoverProcessesFindingOf(leftovers));
    } catch {
      // Looking for leftovers never breaks the end of a session.
    }
  }

  /** A session whose closure cannot be checked is stale: it is not reported and does not hold back the others. */
  private canReportOn(session: ClosedSession): boolean {
    if (this.isStopped) return false;
    try {
      return this.deps.isClosureCurrent(session);
    } catch {
      return false;
    }
  }

  /**
   * One listing at a time: the sessions due while a listing runs, or in the same instant, wait for the next one and share it.
   * The listing starts only if the watch is not stopped and a session waiting for it still has its close.
   */
  private listTheMachine(session: ClosedSession): Promise<Snapshot> {
    this.sessionsWaitingForTheQueuedListing.push(session);
    this.queuedListing ??= (this.runningListing ?? Promise.resolve()).then(() => {
      const waitingSessions = this.sessionsWaitingForTheQueuedListing;
      this.sessionsWaitingForTheQueuedListing = [];
      this.queuedListing = undefined;
      const isAnyoneStillWaiting = waitingSessions.some((waitingSession) => this.canReportOn(waitingSession));
      return isAnyoneStillWaiting ? this.startListing() : undefined;
    });
    return this.queuedListing;
  }

  private startListing(): Promise<Snapshot> {
    const listing = this.deps.takeSnapshot();
    const settled: Promise<void> = listing.then(() => undefined, () => undefined).then(() => {
      if (this.runningListing === settled) this.runningListing = undefined;
    });
    this.runningListing = settled;
    return listing;
  }
}
