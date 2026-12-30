import type { Session } from '@openfleet/shared';
import { log } from '../logger.js';
import type { ManagerRepository } from '../managers/managerRepository.js';
import type { SessionService } from '../sessions/sessionService.js';
import type { ContextNoticeRole, ContextNoticeSettings, ContextNoticeThresholds } from './workingStateSettings.js';

/** Runs `run` once after `delayMs` and returns the function that cancels it. */
export type ScheduleOnce = (run: () => void, delayMs: number) => () => void;

/** The CLI flushes a turn's lines to the transcript shortly after it fires Stop: the measure repeats once after this delay. */
export const CONTEXT_REMEASURE_DELAY_MS = 1_000;

const scheduleWithUnrefTimer: ScheduleOnce = (run, delayMs) => {
  const timer = setTimeout(run, delayMs);
  timer.unref();
  return () => clearTimeout(timer);
};

export interface ContextNoticeDeps { sessions: SessionService; managers: ManagerRepository; settings: ContextNoticeSettings; schedule?: ScheduleOnce }

/**
 * Raises a data-only notice on a watched session whose context passes a threshold: the column holds the highest
 * threshold crossed. It never touches the session itself: no message, no relaunch, no refusal.
 */
export class ContextNotice {
  private readonly cancelRemeasureBySessionId = new Map<string, () => void>();

  constructor(private readonly deps: ContextNoticeDeps) {}

  /** Measures now, then once more after the CLI has flushed the turn; a new Stop re-arms the second measure. */
  measureAtStop(sessionId: string): void {
    const session = this.deps.sessions.get(sessionId);
    if (!session || !this.isWatched(session)) return;
    this.armRemeasure(sessionId);
    this.measure(session);
  }

  measureAtPrompt(sessionId: string): void {
    const session = this.deps.sessions.get(sessionId);
    if (!session || !this.isWatched(session)) return;
    this.measure(session);
  }

  /**
   * Aligns the stored notices on the settings read at boot: drops the one of a session nobody watches, and brings the
   * others down to a threshold of the current grid, without measuring.
   */
  reconcileStoredNotices(): void {
    for (const session of this.deps.sessions.list()) this.reconcileStoredNoticeOf(session);
  }

  /** Cancels every pending delayed measure so none fires once the daemon closes its database. */
  stop(): void {
    for (const cancel of this.cancelRemeasureBySessionId.values()) cancel();
    this.cancelRemeasureBySessionId.clear();
  }

  private reconcileStoredNoticeOf(session: Session): void {
    const storedThreshold = session.contextNoticeTokens;
    if (storedThreshold === undefined) return;
    if (!this.isWatched(session)) return this.clearIfRaised(session);

    const gridThreshold = this.highestThresholdReached(session, storedThreshold);
    if (gridThreshold === storedThreshold) return;
    this.deps.sessions.setContextNoticeTokens(session.id, gridThreshold ?? null);
  }

  private highestThresholdReached(session: Session, contextTokens: number): number | undefined {
    const { firstAt, every } = this.thresholdsOf(session);
    if (contextTokens < firstAt) return undefined;
    const stepsPastFirstThreshold = Math.floor((contextTokens - firstAt) / every);
    return firstAt + stepsPastFirstThreshold * every;
  }

  private armRemeasure(sessionId: string): void {
    this.cancelRemeasureOf(sessionId);
    const schedule = this.deps.schedule ?? scheduleWithUnrefTimer;
    const cancel = schedule(() => this.remeasure(sessionId), CONTEXT_REMEASURE_DELAY_MS);
    this.cancelRemeasureBySessionId.set(sessionId, cancel);
  }

  private cancelRemeasureOf(sessionId: string): void {
    this.cancelRemeasureBySessionId.get(sessionId)?.();
    this.cancelRemeasureBySessionId.delete(sessionId);
  }

  private remeasure(sessionId: string): void {
    this.cancelRemeasureBySessionId.delete(sessionId);
    try {
      const session = this.deps.sessions.get(sessionId);
      const isClosed = session?.state === 'closed';
      if (!session || isClosed || !this.isWatched(session)) return;
      this.measure(session);
    } catch (error) {
      log('warn', `context notice remeasure failed, changing nothing: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private measure(session: Session): void {
    const sessionId = session.id;
    const contextTokens = this.deps.sessions.contextTokensOfLatestTurn(sessionId);
    if (contextTokens === undefined) return;

    const crossedThreshold = this.highestThresholdReached(session, contextTokens);
    if (crossedThreshold === undefined) return this.clearIfRaised(session);

    const isNewHighestThreshold = crossedThreshold > (session.contextNoticeTokens ?? 0);
    if (isNewHighestThreshold) this.deps.sessions.setContextNoticeTokens(sessionId, crossedThreshold);
  }

  clearForNewConversation(sessionId: string): void {
    this.cancelRemeasureOf(sessionId);
    const session = this.deps.sessions.get(sessionId);
    if (session) this.clearIfRaised(session);
  }

  private clearIfRaised(session: Session): void {
    const hasRaisedNotice = session.contextNoticeTokens !== undefined;
    if (hasRaisedNotice) this.deps.sessions.setContextNoticeTokens(session.id, null);
  }

  private isWatched(session: Session): boolean {
    return this.deps.settings.roles[this.roleOf(session)] === true;
  }

  private roleOf(session: Session): ContextNoticeRole {
    if (this.deps.managers.get(session.id)) return 'manager';
    return session.parentId === undefined ? 'plain' : 'child';
  }

  private thresholdsOf(session: Session): ContextNoticeThresholds {
    const { firstAt, every, models } = this.deps.settings;
    const { resolvedModel } = this.deps.sessions.asJudgedByPolicy(session);
    const fullModelId = session.model?.startsWith('claude-') ? session.model : resolvedModel;
    const family = fullModelId?.match(/^claude-([a-z]+)-/)?.[1];
    const isLongContext = [session.model, resolvedModel].some((modelId) => modelId?.endsWith('[1m]'));
    const windowSuffix = isLongContext ? '[1m]' : '';
    const resolvedKey = resolvedModel && `${resolvedModel.replace('[1m]', '')}${windowSuffix}`;
    const familyAlias = family && `${family}${windowSuffix}`;
    const keysByPrecedence = [session.model, resolvedKey, familyAlias];
    const matchingKey = keysByPrecedence.find((key) => key !== undefined && models[key] !== undefined);
    const modelOverride = matchingKey === undefined ? undefined : models[matchingKey];
    return { firstAt: modelOverride?.firstAt ?? firstAt, every: modelOverride?.every ?? every };
  }
}
