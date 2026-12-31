import { ChangeDetectionStrategy, Component, ElementRef, Injector, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { tickingNow } from '../design/shared-clock';
import { toSignal } from '@angular/core/rxjs-interop';
import { NgTemplateOutlet } from '@angular/common';
import { ActivatedRoute, Router } from '@angular/router';
import { map } from 'rxjs';
import { MANAGER_ROLE, type ManagerView, type Project, type ReopenMode, type Session } from '@openfleet/shared';
import { compactElapsedLabel, elapsedSecondsSince } from '../design/elapsed-time';
import { FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { SessionRequestsService } from '../core/session-requests';
import { showInvisibleControlsAsEscapes } from '../core/bidi-escapes';
import { ErrorLineComponent } from '../design/error-line.component';
import { StateChipComponent } from '../design/state-chip.component';
import { PulseRingComponent } from '../design/pulse-ring.component';
import { restoreFocusWhenFree } from '../sessions/handoff/handoff-focus';
import { KeyboardResume } from '../sessions/keyboard-resume';
import { HandoffPreviewHostComponent } from '../sessions/handoff/handoff-preview-host.component';
import { OverdueChipComponent } from '../working-state/overdue-chip.component';
import { modelHintOf, observedModelLabelOf } from '../sessions/session-model-label';
import { closedSessionPresentationFor } from '../sessions/closed-session-presentation';
import { AnsweredRepliesStore } from '../working-state/answered-replies.store';
import { NOTHING_AWAITED, childWaitsBySessionId, fullLineOf, type ChildWaits } from './child-waits';
import { liveChildrenCountOf } from './live-children-count';
import { countdownLabel, countdownSecondsUntil, pulseIntervalLabel } from './manager-countdown';
import { ManagerGovernanceComponent } from './manager-governance.component';
import { ManagerJournalComponent } from './manager-journal.component';
import { ManagerMissionNoteComponent } from './manager-mission-note.component';
import { ManagerLinksComponent } from './manager-links.component';
import { ManagerProfileComponent } from './manager-profile.component';
import { ManagerReopenAction } from './manager-reopen';
import { PulseNowAction } from './pulse-now';
import { PAUSED_COUNTDOWN_PLACEHOLDER, PAUSED_WAKE_LINE, PULSES_PAUSED_HEADER, PulsePauseAction, pauseButtonGlyph } from './pulse-pause';

const REOPEN_EXPLANATION =
  'Reopen starts a fresh conversation seeded with the mission; Resume goes back to the previous one, if it still exists. Reopening replaces the saved conversation id, so Resume only resumes the latest.';
const HANDOFF_TARGET_AVAILABLE_HINT = 'Saved handoffs appear in Notes › handoffs and in the New-session picker.';
const STATES_NEEDING_ATTENTION: readonly Session['state'][] = ['waiting_permission', 'waiting_input'];

@Component({
  selector: 'of-manager-dashboard',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [NgTemplateOutlet, ManagerJournalComponent, ManagerMissionNoteComponent, StateChipComponent,PulseRingComponent, OverdueChipComponent, HandoffPreviewHostComponent, ErrorLineComponent, ManagerGovernanceComponent, ManagerLinksComponent, ManagerProfileComponent],
  template: `
    @if (!hasSnapshot()) {
      <div class="skeleton" role="status" aria-label="Loading the manager" aria-busy="true" data-testid="manager-dashboard-loading">
        <div class="skeleton-header" data-testid="manager-skeleton-header" aria-hidden="true"></div>
        <div class="skeleton-body" data-testid="manager-skeleton-body" aria-hidden="true"></div>
      </div>
    } @else if (session(); as session) {
      @if (session.role === managerRole) {
        <ng-template #handoffToggle>
          <button
            #handoffButton
            type="button"
            class="of-btn of-btn--secondary"
            data-testid="manager-dashboard-write-handoff"
            [attr.aria-expanded]="isHandoffOpen()"
            [attr.aria-controls]="handoffPanelId"
            (click)="toggleHandoff()"
          >Write handoff</button>
        </ng-template>
        <div class="profile-screen">
        <header class="header" data-testid="manager-dashboard">
          <span class="emoji">{{ session.emoji }}</span>
          <div #identity class="identity" role="group" tabindex="-1" [attr.aria-label]="'Manager ' + visibleNameOf(session)" data-testid="manager-dashboard-identity">
            <div class="name-row">
              <span data-testid="manager-dashboard-name" class="name" [attr.title]="visibleNameOf(session)">{{ visibleNameOf(session) }}</span>
              @if (projectName(); as projectName) {
                <span class="project-name" data-testid="manager-dashboard-project">{{ projectName }}</span>
              }
              <of-state-chip [state]="session.state" />
              <of-overdue-chip [session]="session" />
            </div>
            <div class="meta-line mono" data-testid="manager-dashboard-meta">
              <span>{{ session.harness }}</span>
              <span> · </span>
              <span [title]="modelHintOf(session)">{{ observedModelLabelOf(session) }}</span>
              <span> · </span>
              <span data-testid="manager-dashboard-last-activity">last activity {{ lastActivityLabel() }}</span>
            </div>
            @if (manager(); as linkedManager) {
              @if (linkedManager.missionNoteId || linkedManager.logStoreId) {
                <nav class="links-line" aria-label="Mission note and log table" data-testid="manager-dashboard-links">
                  <of-manager-links [manager]="linkedManager" [projectId]="session.projectId" [managerName]="session.name" />
                </nav>
              }
            }
          </div>
          <div class="actions">
            @if (isSessionClosed()) {
              <ng-container [ngTemplateOutlet]="handoffToggle" />
            }
            <button
              type="button"
              class="of-btn of-btn--primary"
              data-testid="manager-dashboard-reopen"
              title="Start a new conversation from the manager's mission"
              [disabled]="!isSessionClosed()"
              [attr.aria-disabled]="reopening.pending() ? 'true' : null"
              (click)="reopen('fresh', $event)"
            >Reopen</button>
            <button
              type="button"
              class="of-btn of-btn--secondary"
              data-testid="manager-dashboard-resume"
              title="Resume the manager, with prior context if the conversation still exists"
              [disabled]="!isSessionClosed()"
              [attr.aria-disabled]="reopening.pending() ? 'true' : null"
              (click)="reopen('resume', $event)"
            >Resume</button>
          </div>
        </header>
        <div class="reopen-notes">
          <p class="reopen-explanation" data-testid="manager-dashboard-reopen-explanation">${REOPEN_EXPLANATION}</p>
          @if (!isSessionClosed()) {
            <p class="reopen-hint">This manager is running — close it to reopen or resume it.</p>
          }
          @if (reopening.errorText(); as errorText) {
            <of-error-line role="alert" data-testid="manager-dashboard-reopen-error">{{ errorText }}</of-error-line>
          }
        </div>
        @if (!isSessionClosed()) {
          <div class="live-controls" data-testid="manager-dashboard-live">
            <span class="role-badge">manager</span>
            <span class="spacer"></span>
            @if (manager(); as manager) {
              <div class="cap" title="Children cap headroom">
                <span>Children</span>
                <span data-testid="manager-dashboard-cap" class="mono">{{ cappedChildrenCount() }}/{{ manager.childrenCap }}</span>
                <div
                  class="cap-bar" role="meter"
                  [attr.aria-valuenow]="cappedChildrenCount()" [attr.aria-valuemin]="0" [attr.aria-valuemax]="manager.childrenCap"
                  [attr.aria-label]="cappedChildrenCount() + ' of ' + manager.childrenCap + ' children'"
                ><div class="cap-bar-fill" [style.width.%]="capacityPercent()"></div></div>
              </div>
              <div class="pulse">
                <of-pulse-ring [fractionElapsed]="fractionElapsed()" [label]="pulseRingLabel()" />
                <div class="pulse-text">
                  @if (isPaused()) {
                    <span data-testid="manager-dashboard-pulse-header" class="pulse-header">{{ pulsesPausedHeader }}</span>
                  } @else {
                    <span class="pulse-header">Next pulse</span>
                  }
                  <span class="mono">
                    <span data-testid="manager-dashboard-countdown">{{ countdownLabelText() }}</span>
                    @if (pulseIntervalText(); as interval) { <span>&ngsp;· every {{ interval }}</span> }
                  </span>
                  @if (isPaused()) {
                    <span><span class="paused-glyph" aria-hidden="true">❚❚&nbsp;</span><span data-testid="manager-dashboard-wake" class="paused-wake">{{ pausedWakeLine }}</span></span>
                  }
                </div>
              </div>
            }
            <button
              type="button"
              class="of-btn of-btn--secondary"
              [class.of-btn--paused]="isPaused()"
              [attr.aria-label]="pauseButtonName()"
              data-testid="manager-dashboard-pause"
              [attr.aria-pressed]="isPaused()"
              [attr.aria-disabled]="pauseAction.pending() ? 'true' : null"
              (click)="togglePause()"
            ><span aria-hidden="true">{{ pauseGlyph() }}</span> {{ pauseButtonLabel() }}</button>
            <button
              type="button"
              class="of-btn of-btn--primary"
              data-testid="manager-dashboard-pulse"
              [disabled]="isPaused()"
              [attr.aria-disabled]="pulse.pending() ? 'true' : null"
              (click)="pulseNow()"
            >Pulse now</button>
            <button
              type="button"
              class="of-btn of-btn--secondary"
              data-testid="manager-dashboard-terminal"
              (click)="openTerminal()"
            >Terminal</button>
            <ng-container [ngTemplateOutlet]="handoffToggle" />
            @if (pulse.message() ?? pauseAction.message(); as message) {
              <span
                data-testid="manager-dashboard-pulse-message"
                [attr.role]="message.kind === 'error' ? 'alert' : 'status'"
              >@if (message.kind === 'error') {<of-error-line>{{ message.text }}</of-error-line>} @else {{{ message.text }}}</span>
            }
          </div>
        }
        @if (isHandoffOpen()) {
          <div [id]="handoffPanelId" data-testid="manager-dashboard-handoff-panel">
            <of-handoff-preview [sessionId]="session.id" density="roomy" subject="manager" [targetAvailableHint]="handoffTargetAvailableHint" (dismissed)="closeHandoff()" />
          </div>
        }
        <of-manager-profile [session]="session" />
        </div>

        <div class="columns">
          @if (!isSessionClosed()) {
            <div class="main-column">
              <section class="children">
                <div class="section-head">
                  <h2 class="title">Children</h2>
                  @if (attentionNote(); as note) {
                    <span class="attention-note">{{ note }}</span>
                  }
                </div>
                @if (children().length > 0) {
                  <div class="table">
                    <div class="row head">
                      <span class="col-name">Name</span>
                      <span class="col-state">State</span>
                      <span class="col-turn">Last turn</span>
                      <span class="col-question">Pending question</span>
                      <span class="col-cost">Cost</span>
                    </div>
                    @for (child of children(); track child.id) {
                      <div class="row" [attr.data-testid]="'manager-dashboard-child-' + child.id">
                        <span class="col-name">
                          {{ child.emoji }} {{ visibleNameOf(child) }}
                          @if (needsAttention(child)) {
                            <span class="attention-dot" role="img" aria-label="Needs attention" title="Needs attention">●</span>
                          }
                        </span>
                        <span class="col-state">
                          <of-state-chip [state]="child.state" />
                          @if (timeInStateOf(child); as timeInState) {
                            <span class="time-in-state">{{ timeInState }}</span>
                          }
                        </span>
                        @let waits = waitsOf(child);
                        <span class="col-turn" data-testid="child-last-turn">
                          @if (waits.blockers.length > 0) {
                            <span class="blocked" tabindex="0" role="group" [attr.aria-label]="visibleNameOf(child) + ', blocked: ' + waits.blockers.join('; ')" (keyup.tab)="revealReached($event)" (keyup.shift.tab)="revealReached($event)">
                              <span class="blocked-chip mono" aria-hidden="true" [title]="waits.blockers.join('\\n')"><span class="blocked-dot" aria-hidden="true"></span>blocked</span>
                            </span>
                          } @else {
                            —
                          }
                        </span>
                        <span class="col-question" data-testid="child-pending-question">
                          @for (line of waits.pendingLines; track line.key) {
                            <span class="pending-line" tabindex="0" role="group" [attr.aria-label]="visibleNameOf(child) + ': ' + fullLineOf(line)" [title]="fullLineOf(line)" (keyup.tab)="revealReached($event)" (keyup.shift.tab)="revealReached($event)">
                              <span class="pending-text">{{ line.text }}</span>
                              @if (line.marker) {
                                <span>{{ line.marker }}</span>
                              }
                            </span>
                          } @empty {
                            —
                          }
                        </span>
                        <span class="col-cost mono" title="Cost tracking is not implemented yet">—</span>
                        @if (waits.blockers.length > 0) {
                          <span class="blocker-lines" aria-hidden="true">
                            @for (blocker of waits.blockers; track $index) {
                              <span class="blocker-text">{{ blocker }}</span>
                            }
                          </span>
                        }
                      </div>
                    }
                  </div>
                } @else {
                  <div class="empty">
                    <span class="empty-headline">No children yet</span>
                    <span>The manager spawns workers on its next pulse, following the mission note.</span>
                  </div>
                }
              </section>
              @if (journalScope(); as journal) {
                <of-manager-journal [projectId]="journal.projectId" [storeId]="journal.storeId" [refreshKey]="manager()?.nextPulseAt ?? ''" />
              }
            </div>
          }
          <div class="side-column" [class.side-column--beside]="!isSessionClosed()">
            @if (!isSessionClosed() && missionNoteScope(); as mission) {
              <of-manager-mission-note [projectId]="mission.projectId" [noteId]="mission.noteId" />
            }
            <of-manager-governance [managerId]="session.id" [projectId]="session.projectId" />
          </div>
        </div>
      } @else {
        <div class="state-block" data-testid="manager-dashboard-not-manager">
          <span class="state-headline">This session is not a manager</span>
          <span class="state-detail">It has no pulse, mission or children.</span>
          <button type="button" class="of-btn of-btn--primary" data-testid="manager-dashboard-not-manager-terminal" (click)="openTerminal()">Open its terminal</button>
        </div>
      }
    } @else {
      <div class="state-block" data-testid="manager-dashboard-not-found">
        <span class="state-headline">Manager not found</span>
        <span class="state-detail">This manager no longer exists on this daemon.</span>
        <button type="button" class="of-btn of-btn--secondary" data-testid="manager-dashboard-not-found-back" (click)="backToSessions()">Back to sessions</button>
      </div>
    }
  `,
  styles: `
    :host { min-width: 0 }
    .profile-screen { display: flex; flex-direction: column; gap: 1rem; width: 100%; max-width: 52rem; margin: 0 auto; padding: 1.5rem 1.5rem 1rem; box-sizing: border-box }
    .header { display: flex; align-items: center; flex-wrap: wrap; gap: .75rem }
    .actions { display: flex; align-items: center; flex-wrap: wrap; gap: .5rem; margin-left: auto }
    .reopen-notes { display: flex; flex-direction: column; gap: .5rem }
    .reopen-notes p { margin: 0 }
    .reopen-explanation { font-size: .75rem; color: var(--mut) }
    .live-controls { display: flex; align-items: center; flex-wrap: wrap; gap: .625rem .75rem }
    .spacer { flex: 1 }
    .role-badge { padding: 0 .375rem; border: 1px solid var(--line); border-radius: .25rem; font-size: .6875rem; color: var(--mut) }
    .columns { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 1rem; padding: 1.25rem }
    .main-column { flex: 1.3 1 24rem; min-width: 0; display: flex; flex-direction: column; gap: 1rem }
    .side-column { flex: 1 1 15rem; min-width: 0; display: flex; flex-direction: column; gap: 1rem }
    .side-column--beside { max-width: 20rem }
    .emoji { width: 2.5rem; height: 2.5rem; border-radius: .5rem; border: 1px solid var(--line); background: var(--sunk); display: flex; align-items: center; justify-content: center; font-size: 1.25rem }
    .identity { display: flex; flex-direction: column; min-width: 0 }
    .identity:focus-visible { outline: .125rem solid var(--accent); outline-offset: .125rem; border-radius: .25rem }
    .name-row { display: flex; align-items: center; gap: .5rem; min-width: 0 }
    .name { font-size: 1rem; font-weight: 600; min-width: 0; overflow-wrap: anywhere }
    .project-name { font-size: .75rem; color: var(--mut) }
    .meta-line { font-size: .75rem; color: var(--mut) }
    .links-line { display: flex; align-items: center; gap: .625rem; margin-top: .25rem; font-size: .75rem }
    .reopen-hint { font-size: .75rem; color: var(--mut) }
    .cap { display: flex; flex-direction: column; gap: .25rem; width: 8rem; font-size: .6875rem; color: var(--mut) }
    .cap-bar { height: .375rem; border-radius: .25rem; background: var(--sunk); overflow: hidden }
    .cap-bar-fill { height: 100%; background: var(--accent) }
    .pulse { display: flex; align-items: center; gap: .5rem; font-size: .6875rem }
    .pulse-text { display: flex; flex-direction: column; line-height: 1.3 }
    .pulse-header { color: var(--mut) }
    .paused-glyph { color: var(--state-waiting-permission) }
    .paused-wake { color: var(--fg) }
    .mono { font-family: var(--mono) }
    .children { border: 1px solid var(--line); border-radius: .625rem; background: var(--panel) }
    .section-head { display: flex; align-items: center; padding: .625rem .875rem; border-bottom: 1px solid var(--line) }
    .title { margin: 0; font-size: .8125rem; font-weight: 600; flex: 1 }
    .attention-note { font-size: .75rem; color: var(--mut) }
    /* The scroll padding covers the row's inset, the name column and the gap after it, so a focused cell is never brought in underneath that column. */
    .table { --row-inset: .875rem; --name-column: 9rem; --cell-gap: .5rem; display: flex; flex-direction: column; overflow-x: auto; scroll-padding-left: calc(var(--row-inset) + var(--name-column) + var(--cell-gap)); container-type: inline-size }
    .row { position: relative; display: flex; flex-wrap: wrap; align-items: center; gap: var(--cell-gap); min-width: 42.25rem; box-sizing: border-box; padding: .5rem var(--row-inset); border-bottom: 1px solid var(--line); font-size: .75rem }
    .row.head { color: var(--mut); font-size: .6875rem }
    /* Held at the left edge while the table is scrolled sideways; it reaches over the row's padding so no cell shows beside it. */
    .col-name { position: sticky; left: 0; z-index: 1; align-self: stretch; box-sizing: content-box; flex: 0 0 var(--name-column); min-width: 0; margin-left: calc(-1 * var(--row-inset)); padding-left: var(--row-inset); display: flex; align-items: center; gap: .375rem; background: var(--panel); font-weight: 500; overflow-wrap: anywhere }
    .col-state { flex: 0 0 9.5rem; display: flex; flex-direction: column; align-items: flex-start; --chip-height: 1rem; --chip-font-size: .625rem }
    .col-turn { flex: 0 0 5rem; color: var(--mut) }
    .blocked-chip { display: inline-flex; align-items: center; gap: .25rem; height: 1rem; padding: 0 .375rem; border: 1px solid color-mix(in oklch, var(--state-waiting-permission) 45%, transparent); border-radius: .25rem; background: color-mix(in oklch, var(--state-waiting-permission) 14%, transparent); color: var(--fg); font-size: .625rem }
    .blocked-dot { width: .375rem; height: .375rem; border-radius: 50%; background: var(--state-waiting-permission) }
    .col-question { flex: 1 1 11rem; min-width: 11rem; display: flex; flex-direction: column; gap: .25rem }
    .pending-line { display: flex; flex-direction: column }
    .pending-text { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; overflow-wrap: anywhere }
    .blocked { display: flex; flex-direction: column; align-items: flex-start }
    .blocker-lines { position: absolute }
    .blocker-text { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap }
    /* A line of its own under the cells, held in sight while the table is scrolled sideways. */
    .row:has(.blocked:focus-visible) .blocker-lines { position: sticky; left: var(--row-inset); flex: 0 0 min(100%, 100cqw - 2 * var(--row-inset)); display: flex; flex-direction: column; gap: .25rem; color: var(--fg) }
    .row:has(.blocked:focus-visible) .blocker-text { position: static; width: auto; height: auto; overflow: visible; clip-path: none; white-space: normal; overflow-wrap: anywhere }
    .blocked:focus-visible, .pending-line:focus-visible { outline: .125rem solid var(--accent); outline-offset: .125rem; border-radius: .25rem }
    .blocked, .pending-line { scroll-margin: .25rem }
    .pending-line:focus-visible .pending-text { -webkit-line-clamp: unset }
    .time-in-state { font-size: .6875rem; color: var(--mut) }
    .attention-dot { color: var(--state-waiting-permission) }
    .col-cost { flex: 0 0 4rem; text-align: right }
    .empty { display: flex; flex-direction: column; align-items: center; gap: .5rem; padding: 2rem; text-align: center; color: var(--mut) }
    .empty-headline { color: var(--fg); font-weight: 500 }
    .skeleton { display: flex; flex-direction: column; gap: 1.25rem }
    .skeleton-header { height: 4.5rem; background: var(--sunk); border-bottom: 1px solid var(--line) }
    .skeleton-body { height: 14rem; margin: 0 1.25rem; border-radius: .625rem; background: var(--sunk) }
    .state-block { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: .375rem; padding: 4rem 1rem; text-align: center; color: var(--mut) }
    .state-headline { color: var(--fg); font-weight: 600 }
    .state-block .of-btn { margin-top: .5rem }
  `,
})
export class ManagerDashboardComponent {
  protected readonly managerRole = MANAGER_ROLE;
  protected readonly observedModelLabelOf = observedModelLabelOf;
  protected readonly modelHintOf = modelHintOf;
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly events = inject(FleetEventsService);
  private readonly answeredReplies = inject(AnsweredRepliesStore);
  private readonly api = inject(FleetApiService);
  protected readonly pulse = new PulseNowAction(this.api);
  protected readonly pauseAction = new PulsePauseAction(this.api);
  private readonly keyboardResume = inject(KeyboardResume);
  private readonly managerId = toSignal(this.route.paramMap.pipe(map((params) => params.get('id') ?? '')), { initialValue: '' });
  protected readonly reopening = new ManagerReopenAction({ api: this.api, requests: inject(SessionRequestsService), managerId: this.managerId });
  private readonly now = tickingNow();

  constructor() {
    void this.loadProjects();
    // A card's PulseNowAction is created once per component instance; navigating from one
    // manager to another reuses that instance, so its pending/message state must reset by hand.
    effect(() => {
      this.managerId();
      this.pulse.reset();
      this.pauseAction.reset();
      this.reopening.reset();
      this.keyboardResume.forget();
    });
    effect(() => {
      const managerId = this.managerId();
      const state = this.sessionState();
      untracked(() => this.keepFocusOnScreenWhenReopened({ managerId, state }));
    });
    // The same reuse must not leave the preview of one manager over another.
    effect(() => {
      this.managerId();
      untracked(() => this.isHandoffOpen.set(false));
    });
  }

  private async loadProjects(): Promise<void> {
    try {
      this.projects.set((await this.api.listProjects()).items);
    } catch {
      // The header simply omits the project name.
    }
  }

  protected readonly handoffPanelId = 'manager-dashboard-handoff-panel';
  protected readonly handoffTargetAvailableHint = HANDOFF_TARGET_AVAILABLE_HINT;
  protected readonly isHandoffOpen = signal(false);
  private readonly handoffButton = viewChild<ElementRef<HTMLButtonElement>>('handoffButton');
  private readonly injector = inject(Injector);
  private readonly identity = viewChild<ElementRef<HTMLElement>>('identity');
  private readonly sessionState = computed(() => this.session()?.state);
  private lastSeenClosedManagerId: string | undefined;

  protected toggleHandoff(): void {
    if (this.isHandoffOpen()) return this.closeHandoff();
    this.isHandoffOpen.set(true);
  }

  protected closeHandoff(): void {
    this.isHandoffOpen.set(false);
    restoreFocusWhenFree({ target: () => this.handoffButton()?.nativeElement, injector: this.injector });
  }

  protected readonly hasSnapshot = computed(() => this.events.snapshotReceived());

  protected readonly session = computed<Session | undefined>(() =>
    this.events.sessions().find((s) => s.id === this.managerId()),
  );

  protected readonly manager = computed<ManagerView | undefined>(() =>
    this.events.managers().find((m) => m.sessionId === this.managerId()),
  );

  protected readonly children = computed<Session[]>(() =>
    this.events.sessions().filter((s) => s.parentId === this.managerId()),
  );

  private readonly childWaits = computed(() =>
    childWaitsBySessionId({
      children: this.children(),
      states: this.events.workingStates(),
      answeredReplies: this.answeredReplies.answeredReplyBySessionId(),
      approvals: this.events.approvals(),
      openEscalationIds: new Set(this.events.escalations().map(({ id }) => id)),
      knownEscalationIds: this.events.knownEscalationIds(),
    }),
  );

  protected readonly fullLineOf = fullLineOf;

  /**
   * Brings the whole item reached with Tab or Shift+Tab into view: the browser leaves a partly visible one where it is.
   * It listens to those keys and not to `focus`, so a click or a window shown again scrolls nothing.
   */
  protected revealReached({ target }: Event): void {
    const reached = target as HTMLElement;
    const blockerLinesRevealedFirst = reached.matches('.blocked') ? reached.closest('.row')?.querySelector('.blocker-lines') : null;
    const itemRevealedLastToStayInView = reached;
    blockerLinesRevealedFirst?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    itemRevealedLastToStayInView.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }

  protected waitsOf({ id }: Session): ChildWaits {
    return this.childWaits().get(id) ?? NOTHING_AWAITED;
  }

  protected readonly cappedChildrenCount = computed(() => liveChildrenCountOf(this.events.sessions(), this.managerId()));

  protected readonly attentionNote = computed(() => {
    const count = this.children().filter((child) => this.needsAttention(child)).length;
    if (count === 0) return '';
    return count === 1 ? '1 needs attention' : `${count} need attention`;
  });

  protected readonly journalScope = computed(() => {
    const projectId = this.session()?.projectId;
    const storeId = this.manager()?.logStoreId;
    return projectId !== undefined && storeId !== undefined ? { projectId, storeId } : undefined;
  });

  protected readonly missionNoteScope = computed(() => {
    const projectId = this.session()?.projectId;
    const noteId = this.manager()?.missionNoteId;
    return projectId !== undefined && noteId !== undefined ? { projectId, noteId } : undefined;
  });

  protected visibleNameOf(session: Session): string {
    return showInvisibleControlsAsEscapes(session.name);
  }

  protected readonly countdownSeconds = computed(() => {
    const manager = this.manager();
    return manager ? countdownSecondsUntil(manager.nextPulseAt, this.now()) : null;
  });

  /** Null while the pulses are paused, and for a manager with no interval. */
  protected readonly pulseIntervalText = computed(() => {
    const pulseSeconds = this.manager()?.pulseSeconds ?? 0;
    return this.isPaused() || pulseSeconds <= 0 ? null : pulseIntervalLabel(pulseSeconds);
  });

  private readonly projects = signal<readonly Project[]>([]);

  protected readonly projectName = computed(() => this.projects().find((project) => project.id === this.session()?.projectId)?.name);

  protected readonly lastActivityLabel = computed(() => {
    const session = this.session();
    const elapsed = session ? this.timeInStateOf(session) : null;
    return elapsed === null ? '—' : `${elapsed} ago`;
  });

  protected needsAttention({ state, exitCode, closeReason }: Session): boolean {
    const isClosedOnError = state === 'closed' && closedSessionPresentationFor({ exitCode, reason: closeReason }).cardTone === 'error';
    return isClosedOnError || STATES_NEEDING_ATTENTION.includes(state);
  }

  protected timeInStateOf({ stateSince }: Session): string | null {
    return stateSince === undefined ? null : compactElapsedLabel(elapsedSecondsSince(stateSince, this.now()));
  }

  protected readonly isSessionClosed = computed(() => this.session()?.state === 'closed');

  protected readonly isPaused = computed(() => this.manager()?.pulseEnabled === false);

  protected readonly pulsesPausedHeader = PULSES_PAUSED_HEADER;

  protected readonly pausedWakeLine = PAUSED_WAKE_LINE;

  protected readonly pulseRingLabel = computed(() => (this.isPaused() ? PULSES_PAUSED_HEADER : 'Next pulse'));

  protected readonly pauseGlyph = computed(() => pauseButtonGlyph(this.isPaused()));

  protected readonly pauseButtonLabel = computed(() => (this.isPaused() ? 'Resume pulses' : 'Pause pulses'));

  protected readonly pauseButtonName = computed(() => {
    const managerName = this.session()?.name;
    return managerName === undefined ? null : `${this.pauseButtonLabel()} of ${showInvisibleControlsAsEscapes(managerName)}`;
  });

  protected readonly countdownLabelText = computed(() => (this.isPaused() ? PAUSED_COUNTDOWN_PLACEHOLDER : countdownLabel(this.countdownSeconds())));

  protected readonly fractionElapsed = computed(() => {
    const manager = this.manager();
    const secondsRemaining = this.countdownSeconds();
    if (!manager || this.isPaused() || manager.pulseSeconds <= 0 || secondsRemaining === null) return 0;
    return Math.min(1, Math.max(0, 1 - secondsRemaining / manager.pulseSeconds));
  });

  protected readonly capacityPercent = computed(() => {
    const manager = this.manager();
    if (!manager || manager.childrenCap <= 0) return 0;
    return Math.min(100, (this.cappedChildrenCount() / manager.childrenCap) * 100);
  });

  protected async reopen(mode: ReopenMode, clickEvent: MouseEvent): Promise<void> {
    const sessionId = this.managerId();
    const pressedButton = clickEvent.currentTarget as HTMLButtonElement;
    this.keyboardResume.recordResumeClick({ sessionId, clickEvent });
    await this.reopening.run({ sessionId, mode });
    const isRefusedOnScreen = sessionId === this.managerId() && this.reopening.errorText() !== null;
    if (isRefusedOnScreen) this.keyboardResume.restoreFocusIfAwaited({ sessionId, target: () => pressedButton, injector: this.injector });
  }

  /** The resume controls are disabled or gone once a manager reopens, so a keyboard user's focus moves to the manager's identity. */
  private keepFocusOnScreenWhenReopened({ managerId, state }: { managerId: string; state: Session['state'] | undefined }): void {
    const hasReopened = this.lastSeenClosedManagerId === managerId && state !== undefined && state !== 'closed';
    this.lastSeenClosedManagerId = state === 'closed' ? managerId : undefined;
    if (hasReopened) this.keyboardResume.restoreFocusIfAwaited({ sessionId: managerId, target: () => this.identity()?.nativeElement, injector: this.injector });
  }

  pulseNow(): void {
    if (this.pulse.pending()) return;
    this.pauseAction.message.set(null);
    void this.pulse.run(this.managerId());
  }

  protected togglePause(): void {
    const manager = this.manager();
    if (!manager || this.pauseAction.pending()) return;
    this.pulse.message.set(null);
    void this.pauseAction.toggle(manager);
  }

  openTerminal(): void {
    void this.router.navigate(['/session', this.managerId()]);
  }

  backToSessions(): void {
    void this.router.navigate(['/']);
  }
}
