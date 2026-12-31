import { effect, inject, Injectable, signal, untracked } from '@angular/core';
import type { PermissionMode, Session, SessionState } from '@openfleet/shared';
import { FleetEventsService } from './fleet-events.service';

export type RequestKind = 'model' | 'permissionMode' | 'close' | 'interrupt' | 'resume' | 'renameName' | 'renameEmoji';

interface SessionRequest {
  sessionId: string;
  kind: RequestKind;
}

interface SessionRequestToRun extends SessionRequest {
  message: string | ((error: unknown) => string);
  action: () => Promise<unknown>;
  /** A resume that starts a new conversation instead of going back to the session's own. */
  isFreshStart?: boolean;
}

interface FreshStart {
  hasBeenStarting: boolean;
}

interface LastSeen {
  model: string | undefined;
  permissionMode: PermissionMode | undefined;
  state: SessionState;
}

const KINDS_MOOT_ONCE_CLOSED: readonly RequestKind[] = ['model', 'permissionMode', 'close', 'interrupt'];

export const requestKeyOf = ({ sessionId, kind }: SessionRequest) => `${sessionId}:${kind}`;

/**
 * Each session's requests (switch model, close, reopen…) by kind. Being a root service, a request in flight and
 * a request's failure outlive the component that sent it: a view left and re-entered mid-request still reads as
 * busy, a second run of that kind for that session is skipped meanwhile, and the failure waits for the user's return.
 * A failure is dropped once what it concerned has moved on: the daemon reports another model or permission mode,
 * the session closes (its close and interrupt failures, its switch failures) or lives again (its resume failure).
 * A resume also records whether it starts fresh, until the session has come up, its launch has ended closed,
 * the request is refused or another resume is sent.
 */
@Injectable({ providedIn: 'root' })
export class SessionRequestsService {
  private readonly keysInFlight = signal<ReadonlySet<string>>(new Set());
  private readonly errorsByKey = signal<ReadonlyMap<string, string>>(new Map());
  private readonly freshStarts = signal<ReadonlyMap<string, FreshStart>>(new Map());
  private readonly lastResumeFreshSessionIds = signal<ReadonlySet<string>>(new Set());
  private readonly lastSeenBySession = new Map<string, LastSeen>();

  constructor() {
    const events = inject(FleetEventsService);
    effect(() => {
      const sessions = events.sessions();
      untracked(() => sessions.forEach((session) => {
        this.dropErrorsThatNoLongerApplyTo(session);
        this.followFreshStartOf(session);
      }));
    });
  }

  isFreshStart(sessionId: string): boolean {
    return this.freshStarts().has(sessionId);
  }

  /** Whether the last resume sent for the session asked for a new conversation, which names the failure it may have left. */
  isLastResumeFresh(sessionId: string): boolean {
    return this.lastResumeFreshSessionIds().has(sessionId);
  }

  isBusy(sessionId: string, kind: RequestKind): boolean {
    return this.keysInFlight().has(requestKeyOf({ sessionId, kind }));
  }

  errorOf(sessionId: string, kind: RequestKind): string | null {
    return this.errorsByKey().get(requestKeyOf({ sessionId, kind })) ?? null;
  }

  clearError(sessionId: string, kind: RequestKind): void {
    this.setError({ sessionId, kind }, null);
  }

  /** Runs `action` unless that session already has a request of that kind in flight; a failure is kept as `message`, never the thrown error's own text. */
  async run({ sessionId, kind, message, action, isFreshStart = false }: SessionRequestToRun): Promise<void> {
    const request = { sessionId, kind };
    if (this.isBusy(sessionId, kind)) return;
    const isResume = kind === 'resume';
    if (isResume) {
      this.setFreshStart(sessionId, isFreshStart ? { hasBeenStarting: false } : undefined);
      this.setLastResumeFresh(sessionId, isFreshStart);
    }
    this.setInFlight(request, true);
    this.setError(request, null);
    try {
      await action();
    } catch (thrown) {
      this.setError(request, typeof message === 'function' ? message(thrown) : message);
      const isRefusedResume = isResume && !this.hasSessionMovedOnFrom(request);
      if (isRefusedResume) this.setFreshStart(sessionId, undefined);
    } finally {
      this.setInFlight(request, false);
    }
  }

  private dropErrorsThatNoLongerApplyTo(session: Session): void {
    const { id: sessionId } = session;
    const before = this.lastSeenBySession.get(sessionId);
    this.lastSeenBySession.set(sessionId, { model: session.model, permissionMode: session.permissionMode, state: session.state });
    const isClosed = session.state === 'closed';
    const hasJustClosed = isClosed && before !== undefined && before.state !== 'closed';
    const hasModelMoved = before !== undefined && before.model !== session.model;
    const hasPermissionModeMoved = before !== undefined && before.permissionMode !== session.permissionMode;
    if (hasJustClosed || hasModelMoved) this.clearError(sessionId, 'model');
    if (hasJustClosed || hasPermissionModeMoved) this.clearError(sessionId, 'permissionMode');
    if (isClosed) {
      this.clearError(sessionId, 'close');
      this.clearError(sessionId, 'interrupt');
    } else {
      this.clearError(sessionId, 'resume');
    }
  }

  private followFreshStartOf({ id: sessionId, state }: Session): void {
    const freshStart = this.freshStarts().get(sessionId);
    if (!freshStart) return;
    if (state === 'starting') return this.setFreshStart(sessionId, { hasBeenStarting: true });
    const isLive = state !== 'closed';
    if (isLive || freshStart.hasBeenStarting) this.setFreshStart(sessionId, undefined);
  }

  private setLastResumeFresh(sessionId: string, isFresh: boolean): void {
    this.lastResumeFreshSessionIds.update((current) => {
      const next = new Set(current);
      if (isFresh) next.add(sessionId);
      else next.delete(sessionId);
      return next;
    });
  }

  private setFreshStart(sessionId: string, freshStart: FreshStart | undefined): void {
    this.freshStarts.update((current) => {
      const next = new Map(current);
      if (freshStart) next.set(sessionId, freshStart);
      else next.delete(sessionId);
      return next;
    });
  }

  private setInFlight(request: SessionRequest, isInFlight: boolean): void {
    const keys = new Set(this.keysInFlight());
    if (isInFlight) keys.add(requestKeyOf(request));
    else keys.delete(requestKeyOf(request));
    this.keysInFlight.set(keys);
  }

  private hasSessionMovedOnFrom(request: SessionRequest): boolean {
    const lastSeen = this.lastSeenBySession.get(request.sessionId);
    if (lastSeen === undefined) return false;
    const isClosed = lastSeen.state === 'closed';
    if (request.kind === 'resume') return !isClosed;
    return isClosed && KINDS_MOOT_ONCE_CLOSED.includes(request.kind);
  }

  private setError(request: SessionRequest, error: string | null): void {
    const isFailureOfAnOutdatedState = error !== null && this.hasSessionMovedOnFrom(request);
    if (isFailureOfAnOutdatedState) return;
    const errors = new Map(this.errorsByKey());
    const key = requestKeyOf(request);
    const isAlreadyClear = error === null && !errors.has(key);
    if (isAlreadyClear) return;
    if (error === null) errors.delete(key);
    else errors.set(key, error);
    this.errorsByKey.set(errors);
  }
}
