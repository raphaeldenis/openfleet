import { ChangeDetectionStrategy, Component, type ElementRef, afterRenderEffect, computed, inject, input, viewChild } from '@angular/core';
import { Router } from '@angular/router';
import { MANAGER_ROLE, type Session } from '@openfleet/shared';
import { showInvisibleControlsAsEscapes } from '../core/bidi-escapes';
import { isCommandShortcut, isShortcutHeldBack } from '../core/command-shortcut';
import { FleetEventsService } from '../core/fleet-events.service';
import { SidebarState } from '../core/sidebar-state';
import { OpenTabs } from './open-tabs';

/** The bar under the terminal: sidebar toggle, one tab per open session, new session, then the projected actions. */
@Component({
  selector: 'of-session-tab-bar',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(document:keydown)': 'closeShownTabOnCommandW($event)' },
  template: `
    <button type="button" class="icon" aria-label="Toggle sidebar" title="Toggle sidebar (⌘B)" (click)="sidebar.toggle()">◧</button>
    <nav class="tabs" aria-label="Open sessions">
      <div #strip class="strip" role="group" aria-label="Tabs">
      @for (tab of tabs(); track tab.id) {
        <span class="tab" [class.shown]="tab.id === shownSessionId()">
          <button
            type="button"
            class="open"
            [attr.aria-current]="tab.id === shownSessionId() ? 'page' : null"
            [attr.aria-label]="nameOf(tab)"
            [title]="nameOf(tab) + ' · ' + tab.state"
            (click)="show(tab)"
          >
            <span aria-hidden="true">{{ tab.emoji }}</span>
            <span class="dot" aria-hidden="true" [attr.data-state]="tab.state"></span>
            <span class="name">{{ nameOf(tab) }}</span>
          </button>
          <button type="button" class="close" [attr.aria-label]="'Close tab ' + nameOf(tab)" title="Close tab (⌘W)" (click)="close(tab)">×</button>
        </span>
      }
      </div>
      <button type="button" class="icon" aria-label="New session" title="New session (⌘T)" (click)="openNewSession()">+</button>
    </nav>
    <ng-content />
  `,
  styles: `
    :host { flex: none; min-width: 0; display: flex; align-items: center; gap: .25rem; padding: .25rem .375rem; border-top: 1px solid var(--line); font-size: .75rem; }
    .tabs { flex: 1; min-width: 0; display: flex; align-items: center; gap: .125rem; }
    .strip { flex: 0 1 auto; min-width: 0; display: flex; gap: .125rem; overflow-x: auto; }
    .tab { flex: 0 0 auto; width: 10.5rem; height: 1.75rem; display: flex; align-items: center; border-radius: .375rem; color: var(--mut); }
    .tab.shown { background: var(--active); color: var(--fg); }
    button { border: 0; background: transparent; color: inherit; font: inherit; cursor: pointer; }
    button:focus-visible { outline: .125rem solid var(--accent); outline-offset: -.125rem; }
    .open { flex: 1; min-width: 0; height: 100%; display: flex; align-items: center; gap: .375rem; padding: 0 0 0 .5rem; }
    .name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .dot { flex: none; width: .375rem; height: .375rem; border-radius: 50%; background: var(--state-closed); }
    .dot[data-state='generating'], .dot[data-state='starting'] { background: var(--state-generating); }
    .dot[data-state='waiting_permission'], .dot[data-state='waiting_input'] { background: var(--state-waiting-permission); }
    .dot[data-state='idle'] { background: var(--state-idle); }
    .close { flex: none; width: 1.125rem; height: 1.125rem; margin-right: .375rem; padding: 0; border-radius: .25rem; color: var(--mut); }
    .icon { flex: none; width: 1.75rem; height: 1.75rem; border-radius: .375rem; color: var(--mut); }
    .icon:hover, .close:hover { background: var(--hover); color: var(--fg); }
  `,
})
export class SessionTabBarComponent {
  readonly shownSessionId = input.required<string>();
  private readonly events = inject(FleetEventsService);
  private readonly openTabs = inject(OpenTabs);
  private readonly router = inject(Router);
  protected readonly sidebar = inject(SidebarState);

  /** A tab whose session the daemon no longer lists is not drawn. */
  protected readonly tabs = computed(() =>
    this.openTabs.sessionIds().flatMap((id) => this.events.sessions().find((session) => session.id === id) ?? []),
  );

  private readonly strip = viewChild.required<ElementRef<HTMLElement>>('strip');
  // Changes when the shown tab appears or another one is shown, never on a session patch, so a strip scrolled by hand stays put.
  private readonly drawnShownTabId = computed(() => this.tabs().find((tab) => tab.id === this.shownSessionId())?.id);

  constructor() {
    afterRenderEffect(() => {
      if (!this.drawnShownTabId()) return;
      const shownTab = this.strip().nativeElement.querySelector('[aria-current="page"]')?.parentElement;
      shownTab?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    });
  }

  protected nameOf(session: Session): string {
    return showInvisibleControlsAsEscapes(session.name);
  }

  /** With no tab for the screen the key stays with the system. A held key closes one tab only. */
  protected closeShownTabOnCommandW(event: KeyboardEvent): void {
    if (!isCommandShortcut(event, 'w')) return;
    const shownTab = this.tabs().find((tab) => tab.id === this.shownSessionId());
    if (!shownTab) return;
    event.preventDefault();
    const isIgnored = event.repeat || isShortcutHeldBack(event);
    if (!isIgnored) this.close(shownTab);
  }

  protected show(session: Session): void {
    const screen = session.role === MANAGER_ROLE ? '/manager' : '/session';
    void this.router.navigate([screen, session.id]);
  }

  protected close(session: Session): void {
    const position = this.tabs().findIndex((tab) => tab.id === session.id);
    this.openTabs.close(session.id);
    if (session.id !== this.shownSessionId()) return;
    const neighbour = this.tabs()[position] ?? this.tabs()[position - 1];
    if (neighbour) return this.show(neighbour);
    void this.router.navigate(['/']);
  }

  protected openNewSession(): void {
    void this.router.navigate(['/new']);
  }
}
