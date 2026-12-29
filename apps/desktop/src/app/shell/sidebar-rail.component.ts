import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';
import { Router, RouterLink, RouterLinkActive } from '@angular/router';
import { MANAGER_ROLE, type Session } from '@openfleet/shared';
import { showInvisibleControlsAsEscapes } from '../core/bidi-escapes';
import { FleetEventsService } from '../core/fleet-events.service';
import { WatchedSession } from '../core/watched-session';
import type { NavItem } from './nav-items';
import { SidebarFooterComponent } from './sidebar-footer.component';

/** The collapsed sidebar: one tile per open session and one glyph per Helm section. */
@Component({
  selector: 'of-sidebar-rail',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, RouterLinkActive, SidebarFooterComponent],
  template: `
    <div class="brand">
      <button type="button" class="expand" data-sidebar-toggle aria-label="Expand sidebar" title="Expand sidebar (⌘B)" (click)="expand.emit()">»</button>
    </div>
    <div class="sessions">
      @for (session of openSessions(); track session.id) {
        <button
          type="button"
          class="tile"
          [attr.data-state]="session.state"
          [attr.aria-current]="session.id === watchedSessionId() ? 'true' : null"
          [attr.aria-label]="tipOf(session)"
          [title]="tipOf(session)"
          (click)="open(session)"
        ><span aria-hidden="true">{{ session.emoji }}</span><span class="dot" aria-hidden="true"></span></button>
      }
    </div>
    <div class="helm">
      @for (item of navItems(); track item.key) {
        @if (item.route) {
          <a class="glyph" [routerLink]="item.route" routerLinkActive="active" ariaCurrentWhenActive="page" [attr.aria-label]="nameOf(item)" [title]="nameOf(item)">
            {{ item.glyph }}
            @if (item.key === 'inbox' && inboxBadge(); as badge) {
              <span class="badge" aria-hidden="true">{{ badge.text }}</span>
            }
            @if (item.key === 'inbox' && hasInboxIssues()) {
              <span class="issue-dot" aria-hidden="true"></span>
            }
          </a>
        } @else {
          <span class="glyph disabled" [title]="item.label + ' — ' + item.availability">{{ item.glyph }}</span>
        }
      }
    </div>
    <of-sidebar-footer [isRail]="true" />
  `,
  styles: `
    :host { display: flex; flex-direction: column; align-items: center; gap: .25rem; min-height: 0; padding-bottom: .5rem; }
    .brand { height: 2.75rem; flex: none; display: flex; align-items: center; }
    .expand { width: 1.75rem; height: 1.75rem; border: 1px solid var(--line); border-radius: .375rem; background: var(--panel); color: var(--fg); font-size: .75rem; cursor: pointer; }
    .sessions { flex: 1; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; align-items: center; gap: .25rem; }
    .tile { position: relative; flex: none; width: 2.25rem; height: 2.25rem; display: flex; align-items: center; justify-content: center; border: 0; border-radius: .5rem; background: transparent; font-size: .9375rem; cursor: pointer; }
    .tile:hover { background: var(--hover); }
    .tile[aria-current='true'] { background: var(--active); }
    .dot { position: absolute; right: .125rem; bottom: .125rem; width: .5rem; height: .5rem; border-radius: 50%; background: var(--state-closed); }
    .tile[data-state='generating'] .dot, .tile[data-state='starting'] .dot { background: var(--state-generating); }
    .tile[data-state='waiting_permission'] .dot, .tile[data-state='waiting_input'] .dot { background: var(--state-waiting-permission); }
    .tile[data-state='idle'] .dot { background: var(--state-idle); }
    .helm { flex: 0 1 auto; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; align-items: center; gap: .25rem; }
    of-sidebar-footer { align-self: stretch; }
    .badge { position: absolute; top: 0; right: 0; min-width: .875rem; height: .875rem; padding: 0 .1875rem; border-radius: .5rem; background: var(--accent); color: var(--on-accent); font-size: .625rem; font-weight: 600; display: flex; align-items: center; justify-content: center; }
    .issue-dot { position: absolute; left: .125rem; top: .125rem; width: .5rem; height: .5rem; border-radius: 50%; background: var(--state-error); }
    .glyph { position: relative; flex: none; width: 2rem; height: 1.75rem; display: flex; align-items: center; justify-content: center; border-radius: .375rem; color: var(--mut); font-family: var(--mono); font-size: .75rem; text-decoration: none; }
    a.glyph:hover, a.glyph.active { background: var(--active); }
    .disabled { opacity: .5; }
    button:focus-visible, a:focus-visible { outline: .125rem solid var(--accent); outline-offset: -.125rem; }
  `,
})
export class SidebarRailComponent {
  readonly navItems = input.required<readonly NavItem[]>();
  readonly inboxBadge = input<{ text: string; ariaLabel: string }>();
  readonly hasInboxIssues = input(false);
  readonly expand = output<void>();
  private readonly events = inject(FleetEventsService);
  private readonly router = inject(Router);
  protected readonly watchedSessionId = inject(WatchedSession).id;
  protected readonly openSessions = computed(() => this.events.sessions().filter((session) => session.state !== 'closed'));

  /** The accessible name of a section; the Inbox one also says what waits there. */
  protected nameOf(item: NavItem): string {
    if (item.key !== 'inbox') return item.label;
    const issues = this.hasInboxIssues() ? 'Inbox has issues' : undefined;
    return [item.label, this.inboxBadge()?.ariaLabel, issues].filter(Boolean).join(', ');
  }

  protected tipOf(session: Session): string {
    return `${showInvisibleControlsAsEscapes(session.name)}: ${session.state}`;
  }

  protected open(session: Session): void {
    const screen = session.role === MANAGER_ROLE ? '/manager' : '/session';
    void this.router.navigate([screen, session.id]);
  }
}
