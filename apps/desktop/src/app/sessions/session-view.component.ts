import { ChangeDetectionStrategy, Component, type ElementRef, Injector, computed, effect, inject, input, signal, untracked, viewChild } from '@angular/core';
import { MANAGER_ROLE, type Session } from '@openfleet/shared';
import { detailsTextOf } from '../core/copy-details';
import { EarlyEscapeHintService } from '../core/early-escape-hint.service';
import { CopyDetailsButtonComponent } from '../design/copy-details-button.component';
import { copyFor } from '../core/error-copy';
import { FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { SessionRequestsService } from '../core/session-requests';
import { PermissionGateCardComponent } from './permission-gate-card.component';
import { type LifecycleStrip, closedSessionPresentationFor } from './closed-session-presentation';
import { SessionActionsComponent } from './session-actions.component';
import { TerminalComponent } from './terminal.component';
import { restoreFocusWhenFree } from './handoff/handoff-focus';
import { KeyboardResume } from './keyboard-resume';
import { RightPanelSessionToggleComponent } from './right-panel-session-toggle.component';
import { OpenTabs } from './open-tabs';
import { SessionTabBarComponent } from './session-tab-bar.component';

const FRESH_CONFIRM_QUESTION = 'Start a new conversation? The previous one is not resumed.';
const FRESH_REPLAYS_MISSION = 'Its mission is sent again as the first prompt.';
const FRESH_REPLAYS_BRIEF = 'Its original brief is sent again as the first prompt when one is stored, otherwise it starts with no prompt.';

interface FreshStart {
  hasBeenStarting: boolean;
}

type LifecycleBanner ={ kind: 'resuming'; isFresh: boolean } | { kind: 'strip'; strip: LifecycleStrip; role: 'alert' | null };

@Component({
  selector: 'of-session-view',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [SessionActionsComponent, TerminalComponent, PermissionGateCardComponent, RightPanelSessionToggleComponent, CopyDetailsButtonComponent, SessionTabBarComponent],
  template: `
    @if (session(); as s) {
      <div class="session-view" data-testid="session-view">
        <div class="lifecycle-live-region" data-testid="lifecycle-live-region" aria-live="polite">
          @if (resumingBanner(); as reopenBanner) {
            <div class="lifecycle-banner" data-testid="lifecycle-banner" data-variant="resuming">
              @if (reopenBanner.isFresh) {
                <span class="lifecycle-title"><span class="glyph" aria-hidden="true">↻</span> Starting…</span>
                <span class="lifecycle-body">Starting a new conversation in the same {{ workplace() }}.</span>
              } @else {
                <span class="lifecycle-title"><span class="glyph" aria-hidden="true">↻</span> Resuming…</span>
                <span class="lifecycle-body">Reattaching in the same {{ workplace() }}, with prior context if the conversation still exists.</span>
              }
            </div>
          }
          @if (isEarlyEscapeHintShown()) {
            <div class="lifecycle-banner" data-testid="early-escape-hint" data-variant="hint">
              <span class="lifecycle-title"><span class="glyph" aria-hidden="true">↩</span> Cancelled before a reply?</span>
              <span class="lifecycle-body">Claude may have put your prompt back — press Enter in the terminal to resend it, or edit it first.</span>
            </div>
          }
        </div>
        @if (lifecycleBanner(); as banner) {
          @if (banner.kind === 'strip') {
            <div class="lifecycle-banner" data-testid="lifecycle-banner" [attr.data-variant]="banner.strip.variant" [attr.role]="banner.role">
              <span class="lifecycle-title" data-testid="lifecycle-title"><span class="glyph" aria-hidden="true">{{ banner.strip.icon }}</span> {{ banner.strip.title }}</span>
              <span class="lifecycle-body" data-testid="lifecycle-message">{{ banner.strip.message }}</span>
              @if (stripDetailsText(); as detailsText) {
                <of-copy-details-button testId="lifecycle-copy-details" [text]="detailsText" [isCompact]="true" />
              }
            </div>
          }
        }
        <div class="terminal-area">
          <div class="terminal-overlay-controls">
            <of-right-panel-session-toggle />
          </div>
          <div #terminalArea class="terminal-group" tabindex="-1" role="group" aria-label="Terminal" data-testid="terminal-area"
            [class.terminal-group--closed]="s.state === 'closed'" [class.terminal-group--pointer-used]="isPointerUsedInTerminal()"
            (pointerdown)="isPointerUsedInTerminal.set(true)" (keyup)="endPointerUseOnTab($event)">
            <of-terminal [sessionId]="s.id" [isSessionClosed]="s.state === 'closed'" />
          </div>
          @if (pendingApproval(); as approval) {
            <of-permission-gate-card [approval]="approval" [directory]="s.directory" />
          }
        </div>
        @if (closedPresentation(); as closed) {
          <div class="closed-card" data-testid="session-closed-footer" [attr.data-variant]="closed.cardTone">
            <span class="closed-title" data-testid="session-closed-title"><span class="glyph" aria-hidden="true">■</span> {{ closed.cardTitle }}</span>
            @if (closed.cardBody) {
              <span class="closed-body">{{ closed.cardBody }}</span>
            }
            <span class="closed-actions">
              @if (closed.isResumeOffered) {
                <button #resumeButton type="button" class="of-btn of-btn--primary" data-testid="resume-session" [attr.aria-disabled]="resuming() ? 'true' : null" (click)="resume(s.id, $event)">
                  {{ resumeLabel() }}
                </button>
              }
              <button #reopenFreshButton type="button" class="of-btn of-btn--secondary" data-testid="reopen-fresh-session" [attr.aria-disabled]="resuming() ? 'true' : null" (click)="askToStartFresh()">
                Reopen fresh
              </button>
            </span>
            <div class="fresh-confirm-live-region" aria-live="polite">
              @if (isConfirmingFresh()) {
                <div class="fresh-confirm" role="group" aria-label="Confirm a fresh start" data-testid="reopen-fresh-confirm" (keydown.escape)="cancelFresh()">
                  <span class="fresh-confirm-text" data-testid="reopen-fresh-confirm-text">{{ freshConfirmText() }}</span>
                  <button type="button" class="of-btn of-btn--primary" data-testid="reopen-fresh-confirm-accept" (click)="startFresh(s.id)">Start new conversation</button>
                  <button #cancelFreshButton type="button" class="of-btn of-btn--secondary" data-testid="reopen-fresh-confirm-cancel" (click)="cancelFresh()">Cancel</button>
                </div>
              }
            </div>
          </div>
        }
        <of-session-tab-bar [shownSessionId]="s.id" data-testid="terminal-tab-bar">
          <of-session-actions
            [sessionId]="s.id"
            [state]="s.state"
            [stateSince]="s.stateSince"
            [sessionName]="s.name"
            [closeVisible]="false"
            [isCompact]="true"
          />
        </of-session-tab-bar>
      </div>
    } @else {
      <p data-testid="session-view-not-found">Session not found.</p>
    }
  `,
  styles: `
    :host { display: flex; flex: 1; min-width: 0; min-height: 0; }
    .session-view { flex: 1; min-width: 0; display: flex; flex-direction: column; height: 100%; min-height: 0; }
    .terminal-area { position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; gap: .625rem; padding: 0 .5rem; }
    .terminal-group {
      position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column;
      border-radius: var(--term-radius); background: var(--term-bg); box-shadow: var(--term-shadow);
      /* Not hidden: focusing xterm's textarea, left below a shrunken terminal, would scroll the rows out of the panel. */
      overflow: clip;
    }
    /* The side room belongs to xterm and it fills the panel, so its margins take clicks, the wheel and drags. */
    .terminal-group ::ng-deep .xterm { height: 100%; padding: 0 1.25rem; }
    /* xterm only takes the wheel on its scrollable element, so that one reaches back over the side room. */
    .terminal-group ::ng-deep .xterm-scrollable-element { height: 100%; margin: 0 -1.25rem; padding: 0 1.25rem; }
    .terminal-group ::ng-deep .xterm-scrollable-element > .scrollbar.vertical { margin-right: 1.25rem; }
    .terminal-group:focus { outline: none; }
    /* The ring is an overlay because the terminal paints over an inset outline. xterm's textarea matches :focus-visible
       even on a click, so a closed terminal tells a click apart itself. */
    .terminal-group:focus-visible::after, .terminal-group--closed:not(.terminal-group--pointer-used):focus-within::after {
      content: ''; position: absolute; inset: 0; z-index: 1; pointer-events: none; border: .125rem solid var(--accent); border-radius: inherit;
    }
    /* Left of xterm's scrollbar, which runs down the right of the panel. */
    .terminal-overlay-controls {
      position: absolute; top: .5rem; right: 3rem; z-index: 2; display: flex; align-items: center; gap: .5rem;
      color: var(--term-fg); opacity: .35; pointer-events: none;
    }
    .terminal-overlay-controls:hover, .terminal-overlay-controls:focus-within { opacity: 1; }
    .terminal-overlay-controls > * { pointer-events: auto; }
    .closed-card {
      display: flex; align-items: center; gap: .75rem; margin: 0 1rem 1rem; padding: .75rem 1rem;
      border: 1px solid var(--line-2); border-radius: .5rem; background: var(--panel); font-size: .8125rem; --closed-color: var(--state-closed);
    }
    .closed-card[data-variant='error'] { --closed-color: var(--state-error); border-color: color-mix(in oklch, var(--state-error) 55%, transparent); }
    .closed-title { color: var(--fg); font-weight: 600; }
    .closed-title .glyph { color: var(--closed-color); }
    .closed-body { flex: 1; min-width: 0; color: var(--mut); }
    .closed-actions { display: flex; align-items: center; gap: .75rem; margin-left: auto; }
    .closed-card .of-btn { white-space: nowrap; }
    .lifecycle-banner {
      display: flex; align-items: center; gap: .75rem; padding: .5rem 1rem;
      border-bottom: 1px solid var(--line); font-size: .75rem;
      --lifecycle-color: var(--state-generating);
      background: color-mix(in oklch, var(--lifecycle-color) 10%, var(--panel));
    }
    .lifecycle-banner[data-variant='error'] { --lifecycle-color: var(--state-error); }
    .lifecycle-banner[data-variant='attention'] { --lifecycle-color: var(--state-waiting-permission); }
    .lifecycle-title { flex: none; color: var(--fg); font-weight: 600; font-family: var(--mono); }
    .lifecycle-title .glyph { color: var(--lifecycle-color); }
    .lifecycle-body { flex: 1; min-width: 0; }
    .closed-card { flex-wrap: wrap; }
    .fresh-confirm-live-region { flex-basis: 100%; }
    .fresh-confirm-live-region:empty { display: none; }
    .fresh-confirm { display: flex; align-items: center; flex-wrap: wrap; gap: .5rem; flex-basis: 100%; }
    .fresh-confirm-text { flex: 1; min-width: 0; color: var(--fg); }
  `,
})
export class SessionViewComponent {
  readonly sessionId = input.required<string>();
  private readonly events = inject(FleetEventsService);
  private readonly api = inject(FleetApiService);
  private readonly requests = inject(SessionRequestsService);
  private readonly keyboardResume = inject(KeyboardResume);
  private readonly earlyEscapeHint = inject(EarlyEscapeHintService);
  protected readonly resuming = computed(() => this.requests.isBusy(this.sessionId(), 'resume'));
  protected readonly resumeError = computed(() => this.requests.errorOf(this.sessionId(), 'resume'));

  protected readonly session = computed(() => this.events.sessions().find((s) => s.id === this.sessionId()));

  private readonly hasWorktree = computed(() => this.session()?.worktree !== undefined);
  protected readonly workplace = computed(() => (this.hasWorktree() ? 'worktree' : 'folder'));
  protected readonly resumeLabel = computed(() => (this.hasWorktree() ? '↻ Resume in worktree' : '↻ Resume'));
  private readonly sessionState = computed(() => this.session()?.state);
  // Changes with the session shown and with it opening or closing, never with a patch that leaves it as it was.
  private readonly sessionOfClosedState = computed(() => `${this.sessionId()}:${this.sessionState() === 'closed'}`);
  private readonly confirmingFreshOfSessionId = signal<string | undefined>(undefined);
  // The fresh starts the user asked for, by session, each until its session has come up (or the launch was refused): only those launches start a new conversation.
  private readonly freshStarts = signal<ReadonlyMap<string, FreshStart>>(new Map());

  private readonly injector = inject(Injector);
  private closedSessionId: string | undefined;

  private readonly resumeButton = viewChild<ElementRef<HTMLButtonElement>>('resumeButton');
  private readonly reopenFreshButton = viewChild<ElementRef<HTMLButtonElement>>('reopenFreshButton');
  private readonly cancelFreshButton = viewChild<ElementRef<HTMLButtonElement>>('cancelFreshButton');
  private readonly terminalArea = viewChild<ElementRef<HTMLElement>>('terminalArea');

  protected readonly isPointerUsedInTerminal = signal(false);

  protected readonly isConfirmingFresh = computed(() => this.confirmingFreshOfSessionId() === this.sessionId());

  protected readonly freshConfirmText = computed(() => {
    const session = this.session();
    const replayedPrompt = session?.role === MANAGER_ROLE ? FRESH_REPLAYS_MISSION : FRESH_REPLAYS_BRIEF;
    const liveChildrenCount = this.events.sessions().filter((other) => other.parentId === this.sessionId() && other.state !== 'closed').length;
    if (liveChildrenCount === 0) return `${FRESH_CONFIRM_QUESTION} ${replayedPrompt}`;
    const childrenNoun = liveChildrenCount === 1 ? 'live child keeps' : 'live children keep';
    return `${FRESH_CONFIRM_QUESTION} ${replayedPrompt} ${liveChildrenCount} ${childrenNoun} running.`;
  });

  // The session the user has seen open since it was shown: only its close is news worth an alert,
  // a session that was already closed when opened is not.
  private readonly watchedOpenSessionId = signal<string | undefined>(undefined);

  protected readonly closedPresentation = computed(() => {
    const session = this.session();
    if (!session || session.state !== 'closed') return undefined;
    const { exitCode, closeReason: reason, worktree } = session;
    return closedSessionPresentationFor({ exitCode, reason, worktree, resumeRequestError: this.resumeError() ?? undefined });
  });

  protected readonly lifecycleBanner = computed<LifecycleBanner | undefined>(() => {
    const session = this.session();
    if (!session) return undefined;
    const isReopenRequestInFlight = this.resuming();
    const isClosedSessionRelaunching = session.state === 'starting' && session.closedAt !== undefined;
    const isFreshStart = this.freshStarts().has(session.id);
    if (isReopenRequestInFlight || isClosedSessionRelaunching) return { kind: 'resuming', isFresh: isFreshStart };
    const strip = this.closedPresentation()?.strip;
    if (!strip) return undefined;
    const isFailureJustSeen = strip.variant === 'error' && this.watchedOpenSessionId() === session.id;
    const isAnnounced = strip.isResumeFailure || isFailureJustSeen;
    return { kind: 'strip', strip, role: isAnnounced && strip.variant === 'error' ? 'alert' : null };
  });

  protected readonly resumingBanner = computed(() => {
    const banner = this.lifecycleBanner();
    return banner?.kind === 'resuming' ? banner : undefined;
  });

  /** What a user pastes into a bug report for the strip on screen: the session as ref, the close reason as code, no daemon words. */
  protected readonly stripDetailsText = computed(() => {
    const session = this.session();
    const banner = this.lifecycleBanner();
    if (!session || banner?.kind !== 'strip') return undefined;
    const code = banner.strip.copyableCode;
    if (code === undefined) return undefined;
    return detailsTextOf({ ref: session.id, code, at: session.closedAt ?? session.stateSince });
  });

  protected readonly isEarlyEscapeHintShown = computed(() => {
    const session = this.session();
    return session !== undefined && this.earlyEscapeHint.isHinting(session);
  });

  protected readonly pendingApproval = computed(() => {
    const session = this.session();
    if (!session || session.state !== 'waiting_permission') return undefined;
    return this.events.approvals().find((a) => a.sessionId === session.id && a.status === 'pending');
  });

  private readonly openTabs = inject(OpenTabs);
  // Changes with the session shown, never with a patch to it, so a tab just closed stays closed.
  private readonly shownSessionId = computed(() => this.session()?.id);

  constructor() {
    effect(() => {
      const sessionId = this.shownSessionId();
      if (sessionId) untracked(() => this.openTabs.open(sessionId));
    });
    effect(() => {
      const session = this.session();
      if (!session) return this.watchedOpenSessionId.set(undefined);
      const isOpen = session.state !== 'closed';
      const isClosingWhileWatched = untracked(this.watchedOpenSessionId) === session.id;
      this.watchedOpenSessionId.set(isOpen || isClosingWhileWatched ? session.id : undefined);
    });
    // A question about one session closed in one state never survives a change of session or of state.
    effect(() => {
      this.sessionOfClosedState();
      untracked(() => this.confirmingFreshOfSessionId.set(undefined));
    });
    effect(() => this.endFreshStartOnceTheSessionIsUp(this.sessionState()));
    // Focus enters the question on its safe answer.
    effect(() => this.cancelFreshButton()?.nativeElement.focus());
    effect(() => {
      this.sessionOfClosedState();
      untracked(() => this.keepFocusOnScreenWhenReopened(this.sessionState()));
    });
  }

  /** The control that reopens a session leaves the screen with the closed card, so its focus moves to the terminal area. */
  private keepFocusOnScreenWhenReopened(state: Session['state'] | undefined): void {
    const sessionId = this.sessionId();
    const hasReopened = this.closedSessionId === sessionId && state !== undefined && state !== 'closed';
    this.closedSessionId = state === 'closed' ? sessionId : undefined;
    if (hasReopened) restoreFocusWhenFree({ target: () => this.terminalArea()?.nativeElement, injector: this.injector });
  }

  private endFreshStartOnceTheSessionIsUp(state: Session['state'] | undefined): void {
    const sessionId = this.sessionId();
    const pending = untracked(this.freshStarts).get(sessionId);
    if (!pending) return;
    if (state === 'starting') return this.setFreshStart(sessionId, { hasBeenStarting: true });
    const isLive = state !== undefined && state !== 'closed';
    if (isLive || pending.hasBeenStarting) this.setFreshStart(sessionId, undefined);
  }

  private setFreshStart(sessionId: string, freshStart: FreshStart | undefined): void {
    this.freshStarts.update((current) => {
      const next = new Map(current);
      if (freshStart) next.set(sessionId, freshStart);
      else next.delete(sessionId);
      return next;
    });
  }

  async resume(sessionId: string, clickEvent: MouseEvent): Promise<void> {
    if (this.resuming()) return;
    this.keyboardResume.recordResumeClick({ sessionId, clickEvent });
    this.confirmingFreshOfSessionId.set(undefined);
    this.setFreshStart(sessionId, undefined);
    const reopenErrorFor = (error: unknown) => copyFor(error, { action: 'resume' }).text;
    await this.requests.run({ sessionId, kind: 'resume', message: reopenErrorFor, action: () => this.api.reopenSession(sessionId) });
    const isRefusedOnScreen = sessionId === this.sessionId() && this.resumeError() !== null;
    if (isRefusedOnScreen) this.keyboardResume.restoreFocusIfAwaited({ sessionId, target: () => this.resumeButton()?.nativeElement, injector: this.injector });
  }

  protected endPointerUseOnTab({ key }: KeyboardEvent): void {
    if (key === 'Tab') this.isPointerUsedInTerminal.set(false);
  }

  protected askToStartFresh(): void {
    if (this.resuming()) return;
    this.confirmingFreshOfSessionId.set(this.sessionId());
  }

  protected cancelFresh(): void {
    this.confirmingFreshOfSessionId.set(undefined);
    this.reopenFreshButton()?.nativeElement.focus();
  }

  protected async startFresh(sessionId: string): Promise<void> {
    if (this.resuming()) return this.cancelFresh();
    this.confirmingFreshOfSessionId.set(undefined);
    this.terminalArea()?.nativeElement.focus();
    this.setFreshStart(sessionId, { hasBeenStarting: false });
    const reopenErrorFor = (error: unknown) => copyFor(error, { action: 'resume' }).text;
    await this.requests.run({ sessionId, kind: 'resume', message: reopenErrorFor, action: () => this.api.reopenSession(sessionId, 'fresh') });
    const isRefused = this.requests.errorOf(sessionId, 'resume') !== null;
    if (isRefused) this.setFreshStart(sessionId, undefined);
  }
}
