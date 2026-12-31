import { ChangeDetectionStrategy, Component, ElementRef, HostListener, Injector, afterNextRender, computed, inject } from '@angular/core';
import { SidebarRailComponent } from './sidebar-rail.component';
import { SidebarState } from '../core/sidebar-state';
import { Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { MANAGER_ROLE } from '@openfleet/shared';
import { environment } from '../../environments/environment';
import { isCommandShortcut, isShortcutHeldBack } from '../core/command-shortcut';
import { detailsTextOf } from '../core/copy-details';
import { versionMismatchNoticeOf } from '../core/version-mismatch-notice';
import { copyOfDaemonIssue } from '../core/error-copy';
import { FleetEventsService } from '../core/fleet-events.service';
import { VersionsService } from '../core/versions.service';
import { BannerComponent } from '../design/banner.component';
import { CopyDetailsButtonComponent } from '../design/copy-details-button.component';
import { InboxNeedingYou } from '../inbox/inbox-needing-you';
import { ManagerGroupComponent } from '../sessions/manager-group.component';
import { SessionListComponent } from '../sessions/session-list.component';
import { helmNavItemsFor } from './nav-items';
import { RightPanelComponent } from './right-panel.component';
import { SidebarFooterComponent } from './sidebar-footer.component';
import { SidebarGroupComponent } from './sidebar-group.component';

const RUNNING_STATES = new Set(['generating', 'starting']);

@Component({
  selector: 'of-app-shell',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, RouterLinkActive, RouterOutlet, SessionListComponent, ManagerGroupComponent, BannerComponent, CopyDetailsButtonComponent, RightPanelComponent, SidebarFooterComponent, SidebarGroupComponent, SidebarRailComponent],
  template: `
    <div class="shell" data-testid="app-shell" [class.sidebar-collapsed]="!sidebar.expanded()">
      <div class="body">
        <nav class="sidebar" data-testid="app-nav">
          @if (sidebar.expanded()) {
          <div class="brand">
            <span class="brand-name">OpenFleet</span>
            <button type="button" class="collapse" data-sidebar-toggle aria-label="Collapse sidebar" title="Collapse sidebar (⌘B)" (click)="toggleSidebar()">«</button>
          </div>
          <div class="groups">
            <of-sidebar-group groupKey="sessions" title="Sessions" [summary]="runningCount() + ' running'" [growWhenOpen]="2">
              <a groupAction class="group-action" routerLink="/new" aria-label="New session" title="New session">+</a>
              <of-session-list (selected)="onSessionSelected($event)" />
            </of-sidebar-group>
            <of-sidebar-group groupKey="managers" title="Managers" [summary]="managerCount()" bodyMaxHeight="11rem">
              <a groupAction class="group-action" routerLink="/new" [queryParams]="{ mode: 'manager' }" aria-label="New manager" title="New manager">+</a>
              <of-manager-group />
            </of-sidebar-group>
            <of-sidebar-group groupKey="helm" title="Helm" [growWhenOpen]="1.4">
              <ul class="helm-list">
                @for (item of navItems(); track item.key) {
                  <li>
                    @if (item.route) {
                      <a class="nav-item" [routerLink]="item.route" routerLinkActive="active" ariaCurrentWhenActive="page" [attr.data-testid]="'nav-' + item.key">
                        <span class="glyph">{{ item.glyph }}</span><span class="label">{{ item.label }}</span>
                        @if (item.key === 'inbox' && inboxBadge(); as badge) {
                          <span class="nav-badge" data-testid="nav-inbox-badge" role="img" [attr.aria-label]="badge.ariaLabel">{{ badge.text }}</span>
                        }
                        @if (item.key === 'inbox' && hasBackgroundFailures()) {
                          <span class="nav-issue-dot" data-testid="nav-inbox-issue-dot" role="img" aria-label="Inbox has issues"></span>
                        }
                      </a>
                    } @else {
                      <span class="nav-item disabled" aria-disabled="true" [title]="item.availability" [attr.data-testid]="'nav-' + item.key">
                        <span class="glyph">{{ item.glyph }}</span><span class="label">{{ item.label }}</span>
                        <span class="availability">{{ item.availability }}</span>
                      </span>
                    }
                  </li>
                }
              </ul>
            </of-sidebar-group>
          </div>
          <of-sidebar-footer />
          } @else {
            <of-sidebar-rail [navItems]="navItems()" [inboxBadge]="inboxBadge()" [hasInboxIssues]="hasBackgroundFailures()" (expand)="toggleSidebar()" />
          }
        </nav>
        <div class="main-column">
          @if (versionMismatch(); as mismatch) {
            <of-banner
              data-testid="version-mismatch-banner"
              variant="mismatch"
              layout="strip"
              glyph="!"
              title="Version mismatch"
              [description]="mismatch.description"
            >
              <of-copy-details-button testId="version-mismatch-copy-details" [text]="mismatch.detailsText" [isCompact]="true" />
              <button type="button" class="of-btn of-btn--link of-btn--compact about-link" data-testid="version-mismatch-about" (click)="openAbout()">About…</button>
            </of-banner>
          }
          @if (degraded(); as state) {
            <of-banner
              data-testid="degraded-banner"
              variant="error"
              layout="strip"
              title="The daemon hit a problem and is running degraded"
              [description]="state.description"
            >
              <of-copy-details-button testId="degraded-copy-details" [text]="state.detailsText" [isCompact]="true" />
            </of-banner>
          }
          @if (!events.connected()) {
            <of-banner
              variant="reconnecting"
              layout="strip"
              title="↻ Reconnecting to daemon"
              description="Sessions keep running; the UI shows the last known state."
            />
          }
          <main class="outlet" data-testid="app-outlet">
            <router-outlet />
          </main>
        </div>
        <of-right-panel />
      </div>
    </div>
  `,
  styles: `
    .shell { --sidebar-width: 17.5rem; display: flex; flex-direction: column; width: 100%; height: 100%; min-width: min(75rem, 1200px); position: relative; overflow: hidden; }
    .body { flex: 1; min-height: 0; display: flex; container-type: inline-size; }
    .sidebar { width: var(--sidebar-width); flex: none; display: flex; flex-direction: column; background: var(--side); border-right: 1px solid var(--line); min-height: 0; overflow-y: auto; }
    .shell.sidebar-collapsed { --sidebar-width: 3.25rem; }
    of-sidebar-rail { flex: 1; }
    .brand { height: 2.75rem; flex: none; display: flex; align-items: center; gap: .5rem; padding: 0 .875rem; font-weight: 600; letter-spacing: -.01em; border-bottom: 1px solid var(--line); }
    .brand-name { flex: 1; }
    .collapse { width: 1.5rem; height: 1.5rem; border: 0; border-radius: .375rem; background: transparent; color: var(--mut); font-size: .75rem; cursor: pointer; }
    .collapse:hover, .collapse:focus-visible { background: var(--hover); color: var(--fg); }
    .groups { flex: 1; min-height: 0; display: flex; flex-direction: column; }
    .group-action { flex: none; padding: 0 .25rem; color: var(--mut); font-size: .875rem; line-height: 1; text-decoration: none; }
    .group-action:hover, .group-action:focus-visible { color: var(--fg); }
    .helm-list { list-style: none; margin: 0; padding: .375rem; display: flex; flex-direction: column; gap: 1px; }
    .nav-item { display: flex; align-items: center; gap: .5rem; height: 1.75rem; padding: 0 .5rem 0 .375rem; border-left: 2px solid transparent; border-radius: .375rem; color: var(--fg); }
    .nav-badge { flex: none; min-width: 1rem; height: 1rem; padding: 0 .25rem; border-radius: .5rem; background: var(--accent); color: var(--on-accent); font-size: .6875rem; font-weight: 600; display: flex; align-items: center; justify-content: center; }
    .nav-issue-dot { flex: none; width: .5rem; height: .5rem; border-radius: 50%; background: var(--state-error); }
    a.nav-item { cursor: pointer; text-decoration: none; }
    a.nav-item:hover, a.nav-item:focus-visible { background: var(--hover); }
    a.nav-item.active { background: var(--active); border-left-color: var(--accent); font-weight: 500; }
    .nav-item.disabled { color: var(--mut); }
    .nav-item .label { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .nav-item .glyph { width: 1rem; text-align: center; font-family: var(--mono); font-size: .75rem; }
    .nav-item .availability { font-size: .6875rem; color: var(--mut); white-space: nowrap; }
    .main-column { flex: 1; min-width: 0; display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
    .outlet { flex: 1; min-height: 0; min-width: 0; display: flex; overflow-y: auto; overflow-x: hidden; }
    .about-link { flex: none; }
    .mono { font-family: var(--mono); }
  `,
})
export class AppShellComponent {
  protected readonly events = inject(FleetEventsService);
  protected readonly versions = inject(VersionsService);
  private readonly router = inject(Router);
  protected readonly sidebar = inject(SidebarState);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  protected readonly daemonAddress = environment.daemonAddress;
  private readonly currentManagerId = computed(() => {
    const openManager = this.events.sessions().find((session) => session.role === MANAGER_ROLE && session.state !== 'closed');
    return openManager?.id ?? null;
  });
  protected readonly navItems = computed(() => helmNavItemsFor({ currentManagerId: this.currentManagerId() }));
  protected readonly runningCount = computed(() => this.events.sessions().filter((s) => RUNNING_STATES.has(s.state)).length);
  protected readonly managerCount = computed(() => String(this.events.sessions().filter((s) => s.role === MANAGER_ROLE).length));
  protected readonly inboxBadge = inject(InboxNeedingYou).label;
  /** Issues inform rather than ask for a decision, so they get a dot and stay out of the count of items needing you. */
  protected readonly hasBackgroundFailures = computed(() => this.events.backgroundFailures().length > 0);
  protected readonly degraded = computed(() => {
    const issues = this.events.daemonIssues();
    const [firstIssue, ...otherIssues] = issues;
    if (!firstIssue) return undefined;
    const daemonVersion = this.versions.daemonVersion();
    const othersNote = otherIssues.length > 0 ? ` (+${otherIssues.length} more)` : '';
    const description = `${copyOfDaemonIssue(firstIssue)}${othersNote}.`;
    const detailsText = issues
      .map((issue) => detailsTextOf({ ref: issue.id, code: issue.code, message: issue.message, at: issue.since, daemonVersion }))
      .join('\n\n');
    return { description, detailsText };
  });
  protected readonly versionMismatch = computed(() => {
    const mismatch = this.versions.mismatch();
    if (!mismatch) return undefined;
    return versionMismatchNoticeOf({
      mismatch,
      address: this.daemonAddress,
      at: new Date().toISOString(),
      ref: `OF-${crypto.randomUUID().slice(0, 6)}`,
    });
  });
  constructor() {
    void this.versions.loadAppVersion();
  }

  /** Toggling replaces everything the sidebar holds, so focus held inside it moves to the new toggle button. */
  protected toggleSidebar(): void {
    const sidebarElement = this.host.nativeElement.querySelector('[data-testid="app-nav"]');
    const isFocusInSidebar = sidebarElement?.contains(document.activeElement) ?? false;
    this.sidebar.toggle();
    if (!isFocusInSidebar) return;
    afterNextRender(() => this.host.nativeElement.querySelector<HTMLButtonElement>('[data-sidebar-toggle]')?.focus(), { injector: this.injector });
  }

  onSessionSelected(sessionId: string): void {
    void this.router.navigate(['/session', sessionId]);
  }

  protected openAbout(): void {
    void this.router.navigate(['/settings'], { queryParams: { tab: 'about' } });
  }

  @HostListener('document:keydown', ['$event'])
  onKeydown(event: KeyboardEvent): void {
    // The browser clicks a button on every Enter it receives, so a held key would send its action again.
    const isAutoRepeatedEnterOnButton = event.repeat && event.key === 'Enter' && event.target instanceof HTMLButtonElement;
    if (isAutoRepeatedEnterOnButton) {
      event.preventDefault();
      return;
    }
    // ⌘ alone: Ctrl+B belongs to the terminal and ⌥⌘B to the right panel.
    const isCommandB = event.metaKey && !event.altKey && !event.ctrlKey && !event.shiftKey && event.code === 'KeyB';
    if (isCommandB && !event.repeat) {
      event.preventDefault();
      this.toggleSidebar();
      return;
    }
    if (isCommandShortcut(event, 't')) {
      event.preventDefault();
      if (!isShortcutHeldBack(event)) void this.router.navigate(['/new']);
      return;
    }
    const hasCommandModifier = event.metaKey || event.ctrlKey;
    const isCommandOrCtrlComma = hasCommandModifier && event.key === ',';
    if (!isCommandOrCtrlComma) return;
    event.preventDefault();
    void this.router.navigate(['/settings']);
  }
}
