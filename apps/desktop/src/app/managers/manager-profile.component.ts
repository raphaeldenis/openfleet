import { afterNextRender, ChangeDetectionStrategy, Component, computed, effect, ElementRef, inject, Injector, input, signal, untracked } from '@angular/core';
import type { ManagerProfile, ManagerView, ScapeImportStatus, Session } from '@openfleet/shared';
import { copyFor } from '../core/error-copy';
import { FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { MarkdownViewComponent } from '../notes/markdown-view.component';
import { modelHintOf, observedModelLabelOf } from '../sessions/session-model-label';
import { liveChildrenCountOf } from './live-children-count';
import { pulseIntervalLabel } from './manager-countdown';
import { baseLineOf } from './manager-base-line';
import { ManagerProfileEditorComponent } from './manager-profile-editor.component';

type LoadStatus = 'loading' | 'failed' | 'ready';

const PROFILE_LOAD_FAILED = "Couldn't load this manager";
const NOT_KNOWN = '—';

const IMPORT_LINE_BY_STATUS: Record<ScapeImportStatus, string | undefined> = {
  not_imported: undefined,
  as_imported: 'Imported from Scape and not edited here — a re-import can update it.',
  edited_in_openfleet: 'Edited here — a Scape re-import will not overwrite it.',
};

const SCROLLING_OVERFLOWS = ['auto', 'scroll'];

function scrollingAncestorOf(element: HTMLElement): HTMLElement | undefined {
  for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
    if (SCROLLING_OVERFLOWS.includes(getComputedStyle(ancestor).overflowY)) return ancestor;
  }
  return undefined;
}

/** What a manager is: its facts, its mission as read-only text, and the always-open form that edits them. */
@Component({
  selector: 'of-manager-profile',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ManagerProfileEditorComponent, MarkdownViewComponent],
  template: `
    @switch (status()) {
      @case ('loading') {
        <div class="skeleton" role="status" aria-label="Loading the manager profile" aria-busy="true">
          <div class="skeleton-header" data-testid="manager-profile-skeleton-header" aria-hidden="true"></div>
          <div class="skeleton-body" data-testid="manager-profile-skeleton-body" aria-hidden="true"></div>
        </div>
      }
      @case ('failed') {
        <section class="failed-card" role="alert" aria-label="Manager failed to load">
          <h2 class="failed-title"><span class="failed-icon" aria-hidden="true">✕</span> ${PROFILE_LOAD_FAILED}</h2>
          <span class="failed-reason" data-testid="manager-failed-reason">{{ failureReason() }}</span>
          <button type="button" class="of-btn of-btn--secondary" (click)="load()">Retry</button>
        </section>
      }
      @case ('ready') {
        @if (profile(); as current) {
          <section aria-label="Profile">
            <dl class="facts">
              <div class="fact"><dt>Pulse interval</dt><dd>{{ pulseLabel() }}</dd></div>
              <div class="fact"><dt>Children cap</dt><dd>{{ current.manager.childrenCap }}</dd>
                @if (liveChildrenCount() > current.manager.childrenCap) {
                  <span class="excess" role="status">{{ liveChildrenCount() }} active > cap {{ current.manager.childrenCap }}</span>
                }
              </div>
              <div class="fact"><dt>Model</dt><dd class="model-name" [title]="modelHintOf(session())">{{ observedModelLabelOf(session()) }}</dd></div>
              <div class="fact"><dt>Open escalations</dt><dd>{{ openEscalationCount() }}</dd></div>
              @if (baseLine(); as line) {
                <div class="fact"><dt>Manager base</dt><dd class="base-line">{{ line }}</dd></div>
              }
            </dl>
          </section>

          <section class="card" aria-labelledby="manager-mission-title">
            <div class="card-head">
              <h2 id="manager-mission-title" class="card-title">Mission</h2>
              <span class="card-hint">read-only · Markdown</span>
            </div>
            <div class="card-body">
              @if (current.manager.missionText.trim() === '') {
                <p class="note">No mission written yet.</p>
              } @else {
                <of-markdown-view [markdown]="current.manager.missionText" />
              }
              @if (importLine(); as line) {
                <p class="note origin"><span aria-hidden="true">✎</span> {{ line }}</p>
              }
            </div>
          </section>

          <section class="card" aria-labelledby="manager-edit-title">
            <div class="card-head">
              <h2 id="manager-edit-title" class="card-title">Edit</h2>
              <span class="card-hint">only changed fields are sent</span>
            </div>
            <div class="card-body">
              <of-manager-profile-editor [sessionId]="session().id" [manager]="current.manager" [currentModel]="session().model" (saved)="applySaved($event)" (reloaded)="showProfile($event)" />
            </div>
          </section>
        }
      }
    }
  `,
  styles: `
    :host { display: flex; flex-direction: column; gap: 1rem }
    .note { margin: 0; font-size: .75rem; color: var(--mut); display: flex; align-items: center; gap: .5rem }
    .origin { margin-top: .75rem }
    .skeleton { display: flex; flex-direction: column; gap: 1rem }
    .skeleton-header { height: 5rem; border-radius: .625rem; background: var(--sunk) }
    .skeleton-body { height: 12rem; border-radius: .625rem; background: var(--sunk) }
    .failed-card { display: flex; align-items: center; flex-wrap: wrap; gap: .75rem; padding: 1rem; border: 1px solid color-mix(in oklch, var(--state-error) 50%, transparent); border-radius: .625rem; background: var(--panel) }
    .failed-title { margin: 0; font-size: .875rem; font-weight: 600 }
    .failed-icon { color: var(--state-error) }
    .failed-reason { flex: 1; font-size: .75rem; color: var(--mut) }
    .card { border: 1px solid var(--line); border-radius: .625rem; background: var(--panel) }
    .card-head { display: flex; align-items: center; gap: .5rem; padding: .625rem .875rem }
    .card-title { margin: 0; flex: 1; font-size: .875rem; font-weight: 600 }
    .card-hint { font-size: .6875rem; color: var(--mut) }
    .card-body { padding: .75rem .875rem; border-top: 1px solid var(--line) }
    .facts { display: flex; flex-wrap: wrap; gap: .75rem; margin: 0 }
    .fact { flex: 1 1 9rem; display: flex; flex-direction: column; gap: .25rem; padding: .625rem .875rem; border: 1px solid var(--line); border-radius: .625rem; background: var(--panel) }
    .fact dt { font-size: .6875rem; color: var(--mut) }
    .excess { font-size: .6875rem; color: var(--mut) }
    .fact dd { margin: 0; font-family: var(--mono); font-size: 1rem; overflow-wrap: anywhere }
    .fact dd.base-line, .fact dd.model-name { font-size: .75rem }
  `,
})
export class ManagerProfileComponent {
  readonly session = input.required<Session>();

  private readonly api = inject(FleetApiService);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  protected readonly observedModelLabelOf = observedModelLabelOf;
  protected readonly modelHintOf = modelHintOf;
  protected readonly status = signal<LoadStatus>('loading');
  protected readonly profile = signal<ManagerProfile | undefined>(undefined);
  protected readonly failureReason = signal('');

  protected readonly importLine = computed(() => IMPORT_LINE_BY_STATUS[this.profile()?.scapeImport ?? 'not_imported']);
  protected readonly baseLine = computed(() => {
    const manager = this.profile()?.manager;
    return manager && baseLineOf(manager);
  });
  protected readonly pulseLabel = computed(() => {
    const pulseSeconds = this.profile()?.manager.pulseSeconds;
    return pulseSeconds === undefined ? NOT_KNOWN : pulseIntervalLabel(pulseSeconds);
  });

  private readonly sessionId = computed(() => this.session().id);
  private readonly events = inject(FleetEventsService);
  protected readonly liveChildrenCount = computed(() => liveChildrenCountOf(this.events.sessions(), this.sessionId()));
  protected readonly openEscalationCount = computed(() => this.events.escalations().filter((escalation) => escalation.managerId === this.sessionId()).length);
  private readonly announcedManager = computed(() => this.events.managers().find((manager) => manager.sessionId === this.sessionId()));

  constructor() {
    effect(() => {
      this.sessionId();
      untracked(() => void this.load());
    });
    effect(() => {
      const announced = this.announcedManager();
      untracked(() => this.adoptAnnouncedManager(announced));
    });
  }

  // A pulse announces the manager again with the same profile: only a newer profile revision replaces what the page shows.
  private adoptAnnouncedManager(announced: ManagerView | undefined): void {
    const shown = this.profile();
    if (!announced || !shown) return;
    const isNewerProfile = (announced.profileRev ?? 0) > (shown.manager.profileRev ?? 0);
    if (isNewerProfile) this.showProfile({ ...shown, manager: announced });
  }

  protected async load(): Promise<void> {
    const sessionId = this.sessionId();
    this.status.set('loading');
    try {
      const loaded = await this.api.getManagerProfile(sessionId);
      const isStillShown = this.sessionId() === sessionId;
      if (!isStillShown) return;
      this.showProfile(loaded);
      this.status.set('ready');
    } catch (error) {
      const isStillShown = this.sessionId() === sessionId;
      if (!isStillShown) return;
      this.keepFocusInView();
      this.failureReason.set(copyFor(error, { action: 'generic' }).text);
      this.status.set('failed');
    }
  }

  protected showProfile(profile: ManagerProfile): void {
    this.keepFocusInView();
    this.profile.set(profile);
  }

  /** A new answer changes this block's height and moves what follows: a focused element the reader sees stays on screen. */
  private keepFocusInView(): void {
    const focused = document.activeElement;
    const scroller = scrollingAncestorOf(this.host.nativeElement);
    if (!focused || !scroller?.contains(focused)) return;
    const focusedBox = focused.getBoundingClientRect();
    const scrollerBox = scroller.getBoundingClientRect();
    const isSeenByReader = focusedBox.bottom > scrollerBox.top && focusedBox.top < scrollerBox.bottom;
    if (!isSeenByReader) return;
    afterNextRender(
      () => {
        const isMovedByThisAnswer = focused.getBoundingClientRect().top !== focusedBox.top;
        if (isMovedByThisAnswer) focused.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      },
      { injector: this.injector },
    );
  }

  protected async applySaved(saved: ManagerView): Promise<void> {
    const shown = this.profile();
    if (shown) this.showProfile({ ...shown, manager: saved });
    await this.refreshProfileQuietly();
  }

  private async refreshProfileQuietly(): Promise<void> {
    const sessionId = this.sessionId();
    try {
      const refreshed = await this.api.getManagerProfile(sessionId);
      if (this.sessionId() === sessionId) this.showProfile(refreshed);
    } catch {
      // The saved values are already shown; the import line catches up at the next load.
    }
  }
}
