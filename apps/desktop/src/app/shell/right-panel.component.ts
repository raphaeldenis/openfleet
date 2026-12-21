import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  HostListener,
  Injector,
  afterNextRender,
  computed,
  inject,
  viewChild,
} from '@angular/core';
import { FleetEventsService } from '../core/fleet-events.service';
import { RIGHT_PANEL_HIDE_TITLE, RightPanelState } from '../core/right-panel-state';
import { WatchedSession } from '../core/watched-session';
import { focusTabAt, nextTabIndex } from '../design/tablist-keyboard';
import { SessionTabComponent } from '../sessions/session-tab.component';
import { TodosTabComponent } from './todos/todos-tab.component';
import { UsageTabComponent } from './usage/usage-tab.component';

interface PanelTab { readonly key: string; readonly label: string; readonly enabled: boolean }

const COMING_SOON = 'Coming soon';
const RAIL_TITLE = 'Show the right panel — session, todos, usage (⌥⌘B)';
const PANEL_TABS: readonly PanelTab[] = [
  { key: 'session', label: 'Session', enabled: true },
  { key: 'sessions', label: 'Sessions', enabled: false },
  { key: 'usage', label: 'Usage', enabled: true },
  { key: 'todos', label: 'Todos', enabled: true },
];

@Component({
  selector: 'of-right-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[class.floats-when-narrow]': '!isOnSelection()' },
  imports: [SessionTabComponent, TodosTabComponent, UsageTabComponent],
  template: `
    @if (!state.open()) {
      <button type="button" class="edge-button rail" data-testid="right-panel-rail" #rail
              aria-controls="right-panel" aria-keyshortcuts="Alt+Meta+B" aria-label="Show the right panel"
              aria-expanded="false" [attr.title]="railTitle" (click)="state.toggle()">‹</button>
    }
    @if (state.open()) {
      <aside class="panel" id="right-panel" data-testid="right-panel" aria-label="Right panel" (keydown.escape)="collapse()">
        <header class="head">
          <div class="tabs" role="tablist" aria-label="Right panel" #tabList (keydown)="onTabKeydown($event)">
            @for (tab of tabs; track tab.key) {
              <button type="button" role="tab" class="tab" [id]="'right-panel-tab-' + tab.key" [attr.data-testid]="'right-panel-tab-' + tab.key"
                      [attr.aria-selected]="tab.key === activeKey()" [attr.aria-disabled]="tab.enabled ? null : 'true'"
                      [attr.aria-controls]="tab.enabled ? 'right-panel-tabpanel' : null" [attr.title]="tab.enabled ? null : comingSoon"
                      [attr.tabindex]="tab.key === activeKey() ? 0 : -1" (click)="activate(tab)">
                <span>{{ tab.label }}</span>
                @if (!tab.enabled) { <span class="soon">{{ comingSoon }}</span> }
              </button>
            }
          </div>
          <button type="button" class="edge-button collapse" data-testid="right-panel-collapse"
                  aria-controls="right-panel" aria-label="Hide the right panel" aria-expanded="true"
                  [attr.title]="hideTitle" (click)="collapse()">›</button>
        </header>
        <div class="tabpanel" role="tabpanel" id="right-panel-tabpanel" [attr.aria-labelledby]="'right-panel-tab-' + activeKey()">
          @if (activeKey() === 'session') {
            <of-session-tab [sessionId]="watchedSessionId()" />
          } @else if (activeKey() === 'usage') {
            <of-usage-tab />
          } @else {
            <of-todos-tab [sessionId]="watchedSessionId()" [sessionClosed]="watchedSessionClosed()" [connected]="events.connected()" />
          }
        </div>
      </aside>
    }
  `,
  styles: `
    :host { display: flex; flex: none; min-height: 0; position: relative; }
    @container (max-width: 80rem) {
      :host(.floats-when-narrow) .panel { position: absolute; top: 0; right: 0; bottom: 0; z-index: 20; box-shadow: var(--shadow); }
    }
    .panel { width: 20rem; display: flex; flex-direction: column; min-height: 0; background: var(--side); border-left: 1px solid var(--line); }
    .head { height: 2.75rem; flex: none; display: flex; align-items: center; gap: .25rem; padding: 0 .5rem; border-bottom: 1px solid var(--line); }
    .tabs { flex: 1; min-width: 0; align-self: stretch; display: flex; align-items: stretch; gap: .125rem; overflow-x: auto; }
    .tab { display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 0 .375rem; white-space: nowrap; border: 0; border-bottom: 2px solid transparent; background: none; color: var(--mut); font: inherit; font-size: .8125rem; cursor: pointer; }
    .tab[aria-selected='true'] { color: var(--fg); font-weight: 600; border-bottom-color: var(--accent); }
    .tab[aria-disabled='true'] { cursor: not-allowed; }
    .tab:focus-visible { outline: .125rem solid var(--accent); outline-offset: -.125rem; }
    .soon { font-size: .6875rem; font-weight: 400; color: var(--mut); }
    .edge-button { flex: none; width: 1.375rem; height: 1.375rem; padding: 0; display: flex; align-items: center; justify-content: center; border: 1px solid var(--line-2); border-radius: .375rem; background: var(--panel); color: var(--fg); font: inherit; line-height: 1; cursor: pointer; }
    .edge-button:hover { background: var(--hover); }
    .edge-button:focus-visible { outline: .125rem solid var(--accent); outline-offset: .125rem; }
    .rail { align-self: flex-start; margin: .75rem .25rem 0; }
    .tabpanel { flex: 1; min-height: 0; display: flex; flex-direction: column; }
  `,
})
export class RightPanelComponent {
  protected readonly state = inject(RightPanelState);
  protected readonly events = inject(FleetEventsService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly tabList = viewChild<ElementRef<HTMLElement>>('tabList');
  private readonly rail = viewChild<ElementRef<HTMLButtonElement>>('rail');

  protected readonly railTitle = RAIL_TITLE;
  protected readonly hideTitle = RIGHT_PANEL_HIDE_TITLE;
  protected readonly tabs = PANEL_TABS;
  protected readonly comingSoon = COMING_SOON;
  protected readonly watchedSessionId = inject(WatchedSession).id;
  /** A session or manager screen keeps the panel beside its content; every other page lets a narrow shell float it. */
  protected readonly isOnSelection = computed(() => this.watchedSessionId() !== undefined);
  protected readonly activeKey = computed(() => this.state.chosenTabKey() ?? (this.isOnSelection() ? 'session' : 'todos'));
  protected readonly watchedSessionClosed = computed(() => {
    const watchedId = this.watchedSessionId();
    return this.events.sessions().some((session) => session.id === watchedId && session.state === 'closed');
  });

  activate(tab: PanelTab): void {
    if (tab.enabled) this.state.chosenTabKey.set(tab.key);
  }

  collapse(): void {
    this.state.close();
    this.focusRailAfterRender();
  }

  /** The rail only exists once the panel is closed and rendered, so focus waits for that render. */
  private focusRailAfterRender(): void {
    afterNextRender(() => this.rail()?.nativeElement.focus(), { injector: this.injector });
  }

  onTabKeydown(event: KeyboardEvent): void {
    const tabList = this.tabList()?.nativeElement;
    if (!tabList) return;
    const tabElements = Array.from(tabList.querySelectorAll('[role="tab"]'));
    const currentIndex = tabElements.indexOf(event.target as Element);
    const targetIndex = nextTabIndex(event, { currentIndex, tabCount: tabElements.length, orientation: 'horizontal' });
    if (targetIndex === undefined) return;
    event.preventDefault();
    focusTabAt(tabList, targetIndex);
  }

  @HostListener('document:keydown', ['$event'])
  onShortcut(event: KeyboardEvent): void {
    // `key` is a symbol under Option on macOS, so the physical key is matched.
    const isOptionCommandB = event.altKey && event.metaKey && !event.ctrlKey && event.code === 'KeyB';
    if (!isOptionCommandB || event.repeat) return;
    const isBehindAModal = this.host.nativeElement.closest('[inert]') !== null;
    if (isBehindAModal) return;
    event.preventDefault();
    const focusWasInsidePanel = this.host.nativeElement.contains(document.activeElement);
    this.state.toggle();
    if (focusWasInsidePanel && !this.state.open()) this.focusRailAfterRender();
  }
}
