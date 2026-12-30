import { MANAGER_ROLE } from '@openfleet/shared';
import type { EventBus } from '../events/eventBus.js';
import { log } from '../logger.js';
import { SCHEDULED_EVENT_PREFIX } from '../sessions/daemonLines.js';
import { sessionNameField } from '../sessions/daemonNotice.js';
import type { AgentMessageSent, SessionService } from '../sessions/sessionService.js';
import { localDateTimeOf } from './localDateTime.js';
import type { ChildSilenceRepository, StoredSilenceCheck } from './childSilenceRepository.js';
import { modeOf, type ManagerRepository } from './managerRepository.js';

export const SILENCE_CHECK_TITLE = 'silence_check';
export const DEFAULT_SILENCE_CHECK_DELAY_MS = 10 * 60_000;
const MINUTE_MS = 60_000;
const NOT_A_SCHEDULED_EVENT_NOTICE = 'This reminder is not listed by list_argus_events and cancel_argus_event does not cancel it.';

export interface ChildSilenceWatchDeps {
  sessions: Pick<SessionService, 'get' | 'sendMessage' | 'onAgentMessageSent'>;
  managers: Pick<ManagerRepository, 'getWithinBounds'>;
  bus: EventBus;
  delayMs: number;
  checks: ChildSilenceRepository;
  clock: () => number;
  /** Runs the callback after the delay and returns the function that cancels it. */
  schedule: (callback: () => void, delayMs: number) => () => void;
}

interface SilenceCheck {
  managerId: string;
  childId: string;
  messageSentAt: number;
  isRestoredAfterRestart: boolean;
  cancel: () => void;
}

const minutesBetween = (earlier: number, later: number): number => Math.max(0, Math.round((later - earlier) / MINUTE_MS));
const isoOf = (instantMs: number): string => new Date(instantMs).toISOString();

/**
 * One deadline per child: ten minutes after a manager messages a live child, the manager is woken unless the child
 * answered, closed or changed state meanwhile. The deadlines are stored in the database and re-armed by `restore`
 * when the daemon boots, so a restart does not lose them. They are neither scheduled events nor counted in their cap.
 * Several children that fall silent together wake the manager once each.
 */
export class ChildSilenceWatch {
  private readonly checksByChildId = new Map<string, SilenceCheck>();
  private isStopped = false;

  constructor(private readonly deps: ChildSilenceWatchDeps) {
    deps.sessions.onAgentMessageSent((message) => this.observe(message));
    deps.bus.subscribe((event) => {
      if (event.type === 'session.closed') this.forgetChecksOf(event.sessionId);
    });
  }

  /**
   * Re-arms the stored checks of the children still open under their open manager, each with the time that remains
   * before its deadline (none when the deadline passed while the daemon was stopped, so the wake follows at once).
   * Deletes the stored checks of every other child.
   */
  restore(): void {
    for (const stored of this.deps.checks.list()) {
      if (!this.isStillWatchable(stored)) {
        this.deps.checks.remove(stored.childId);
        continue;
      }
      const remainingMs = Math.max(0, Date.parse(stored.dueAt) - this.deps.clock());
      this.watch({ managerId: stored.managerId, childId: stored.childId, messageSentAt: Date.parse(stored.armedAt), isRestoredAfterRestart: true }, remainingMs);
    }
  }

  /**
   * Stops the timers and leaves the stored checks, which the next boot restores. A message observed afterwards stores
   * its check without a timer, so it wakes nobody during the shutdown and the closing of its sessions keeps it.
   */
  stop(): void {
    this.isStopped = true;
    for (const check of this.checksByChildId.values()) check.cancel();
    this.checksByChildId.clear();
  }

  private observe({ fromSessionId, toSessionId }: AgentMessageSent): void {
    const sender = this.deps.sessions.get(fromSessionId);
    const recipient = this.deps.sessions.get(toSessionId);
    if (!sender || !recipient) return;
    const isManagerMessagingItsChild = sender.role === MANAGER_ROLE && recipient.parentId === sender.id;
    if (isManagerMessagingItsChild) return this.arm({ managerId: sender.id, childId: recipient.id });
    const isChildAnsweringItsManager = sender.parentId === recipient.id;
    if (!isChildAnsweringItsManager) return;
    const isCheckOfThisManager = this.checkManagerIdOf(sender.id) === recipient.id;
    if (isCheckOfThisManager) this.cancelCheckOf(sender.id);
  }

  /** The manager of the check of a child, read from the stored row when a restore has not re-armed it yet. */
  private checkManagerIdOf(childId: string): string | undefined {
    const armedManagerId = this.checksByChildId.get(childId)?.managerId;
    if (armedManagerId !== undefined) return armedManagerId;
    return this.deps.checks.list().find((stored) => stored.childId === childId)?.managerId;
  }

  private isStillWatchable({ childId, managerId }: StoredSilenceCheck): boolean {
    const child = this.deps.sessions.get(childId);
    const manager = this.deps.sessions.get(managerId);
    const isChildOpenUnderManager = child !== undefined && child.state !== 'closed' && child.parentId === managerId;
    const isManagerOpen = manager !== undefined && manager.state !== 'closed';
    return isChildOpenUnderManager && isManagerOpen;
  }

  private arm({ managerId, childId }: { managerId: string; childId: string }): void {
    const messageSentAt = this.deps.clock();
    this.deps.checks.save({ childId, managerId, armedAt: isoOf(messageSentAt), dueAt: isoOf(messageSentAt + this.deps.delayMs) });
    this.watch({ managerId, childId, messageSentAt, isRestoredAfterRestart: false }, this.deps.delayMs);
  }

  private watch(details: Omit<SilenceCheck, 'cancel'>, delayMs: number): void {
    if (this.isStopped) return;
    this.checksByChildId.get(details.childId)?.cancel();
    const check: SilenceCheck = { ...details, cancel: () => {} };
    check.cancel = this.deps.schedule(() => this.wakeManager(check), delayMs);
    this.checksByChildId.set(details.childId, check);
  }

  private cancelCheckOf(childId: string): void {
    this.checksByChildId.get(childId)?.cancel();
    this.checksByChildId.delete(childId);
    this.deps.checks.remove(childId);
  }

  private forgetChecksOf(closedSessionId: string): void {
    const checks = [...this.checksByChildId.values()];
    for (const check of checks) {
      const isClosedSessionInvolved = check.childId === closedSessionId || check.managerId === closedSessionId;
      if (isClosedSessionInvolved) this.cancelCheckOf(check.childId);
    }
  }

  private wakeManager(check: SilenceCheck): void {
    const isCurrentCheck = this.checksByChildId.get(check.childId) === check;
    if (!isCurrentCheck) return;
    this.checksByChildId.delete(check.childId);
    this.deps.checks.remove(check.childId);
    const child = this.deps.sessions.get(check.childId);
    const isChildStillOpen = child !== undefined && child.state !== 'closed';
    if (!isChildStillOpen) return;
    const managerRecord = this.deps.managers.getWithinBounds(check.managerId);
    const isManagerDisabled = managerRecord !== undefined && modeOf(managerRecord) === 'disabled';
    if (isManagerDisabled) return;
    const now = this.deps.clock();
    const lastSignOfLifeAt = Date.parse(child.stateSince);
    const hasChangedStateRecently = !check.isRestoredAfterRestart && now - lastSignOfLifeAt < this.deps.delayMs;
    if (hasChangedStateRecently) return;
    const silentMinutes = minutesBetween(check.messageSentAt, now);
    const signOfLifeSentence = check.isRestoredAfterRestart
      ? 'its last known sign of life unknown after a restart'
      : `its last sign of life is ${minutesBetween(lastSignOfLifeAt, now)} min old`;
    const body = `${SCHEDULED_EVENT_PREFIX} "${SILENCE_CHECK_TITLE}", due ${localDateTimeOf(new Date(now))}] ${sessionNameField(child.name)} (${child.id}) has not answered your message of ${silentMinutes} min ago; ${signOfLifeSentence} (state ${child.state}). Look at it with get_session_card, or message it again. ${NOT_A_SCHEDULED_EVENT_NOTICE}`;
    try {
      this.deps.sessions.sendMessage({ sessionId: check.managerId, body });
    } catch (error) {
      log('warn', `silence check: manager ${check.managerId} could not be told about child ${check.childId}`, error);
    }
  }
}
