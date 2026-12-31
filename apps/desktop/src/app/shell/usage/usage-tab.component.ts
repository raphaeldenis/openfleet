import { ChangeDetectionStrategy, Component, ElementRef, computed, effect, inject, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterLink } from '@angular/router';
import { filter } from 'rxjs';
import { FleetApiService } from '../../core/fleet-api.service';
import { FleetEventsService } from '../../core/fleet-events.service';
import type { UsageDailyRow } from '../../core/usage-daily-parser';
import { passFocusOnWhenControlLeaves } from '../../design/pass-focus-on';
import { InboxNeedingYou } from '../../inbox/inbox-needing-you';
import { usageRangeOf } from '../../usage/usage-days';
import { weekSummaryOf, type WeekSummary } from '../../usage/usage-week-summary';

type LedgerLoad = { status: 'loading' } | { status: 'failed'; isRetrying?: boolean } | { status: 'loaded'; rows: readonly UsageDailyRow[]; requestedAt: Date };

const ALL_MANAGERS = 'All managers';
const TOKENS_TITLE = 'input + output, cache excluded';
const NO_COST = 'n/a';

const formatCount = (count: number): string => Math.round(count).toLocaleString('en-US');
const formatCost = (costUsd: number | null): string => (costUsd === null ? NO_COST : `$${costUsd.toFixed(2)}`);
const weekdayOf = (dayUtc: string): string => new Date(`${dayUtc}T00:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });

function weekViewOf(summary: WeekSummary) {
  const biggestDayTokens = Math.max(...summary.days.map((day) => day.tokens ?? 0));
  const days = summary.days.map((day) => {
    const weekday = weekdayOf(day.dayUtc);
    const tokensText = day.tokens === undefined ? 'no usage' : `${formatCount(day.tokens)} tokens`;
    const heightPercent = day.tokens === undefined || biggestDayTokens === 0 ? 0 : (day.tokens / biggestDayTokens) * 100;
    return { dayUtc: day.dayUtc, title: `${weekday} ${day.dayUtc}: ${tokensText}`, weekdayInitial: weekday.slice(0, 1), heightPercent };
  });
  return {
    total: formatCount(summary.totalTokens),
    average: formatCount(summary.averageTokensPerDayWithData ?? 0),
    averageTitle: `average over ${summary.daysWithData} ${summary.daysWithData === 1 ? 'day' : 'days'} with data`,
    sessions: summary.sessionCount,
    days,
    models: summary.models.map((model) => ({ model: model.model, share: `${model.sharePercent}%`,tokens: formatCount(model.tokens), cost: formatCost(model.costUsd) })),
  };
}

function needsYouLabelOf(itemCount: number): string {
  if (itemCount === 0) return `${ALL_MANAGERS} · Nothing needs you`;
  return itemCount === 1 ? `${ALL_MANAGERS} · 1 item needs you` : `${ALL_MANAGERS} · ${itemCount} items need you`;
}

/** The right panel's Usage tab: what needs the human across all managers, then the last seven days of the usage ledger. */
@Component({
  selector: 'of-usage-tab',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink],
  template: `
    <div class="tab" role="region" aria-label="Usage" tabindex="-1" data-testid="usage-tab">
      <a class="bridge" routerLink="/inbox" data-testid="usage-tab-bridge">
        <span class="bridge-glyph" aria-hidden="true">⌂</span>
        <span class="bridge-text"><span class="bridge-title">The Bridge</span><span class="bridge-sub">{{ bridgeLabel() }}</span></span>
        <span class="bridge-arrow" aria-hidden="true">→</span>
      </a>
      @switch (load().status) {
        @case ('loading') {
          <p class="message" role="status" aria-label="Loading usage">Loading usage…</p>
        }
        @case ('failed') {
          <div class="message">
            @if (isRetrying()) {
              <p role="status" aria-label="Loading usage">Loading usage…</p>
            } @else {
              <p role="alert">Usage unavailable — the daemon could not read the usage ledger.</p>
            }
            <button type="button" class="of-btn of-btn--secondary of-btn--compact" data-try-again [attr.aria-disabled]="isRetrying() ? 'true' : null" (click)="tryAgain()">Try again</button>
          </div>
        }
        @default {
          @if (week(); as week) {
            <section class="card" data-testid="usage-tab-week">
              <div class="card-head">
                <span class="card-title">Last 7 days</span>
                <span class="mono" data-testid="usage-tab-week-total" [attr.title]="tokensTitle">{{ week.total }}</span>
              </div>
              <ol class="bars">
                @for (day of week.days; track day.dayUtc) {
                  <li class="bar-slot" data-testid="usage-tab-day" [attr.title]="day.title">
                    <span class="bar" [style.height.%]="day.heightPercent"></span>
                  </li>
                }
              </ol>
              <ol class="bar-labels" aria-hidden="true">
                @for (day of week.days; track day.dayUtc) { <li>{{ day.weekdayInitial }}</li> }
              </ol>
              <dl class="stats">
                <div class="stat"><dt>Avg/day</dt><dd class="mono" data-testid="usage-tab-week-average" [attr.title]="week.averageTitle">{{ week.average }}</dd></div>
                <div class="stat"><dt>Sessions</dt><dd class="mono" data-testid="usage-tab-week-sessions">{{ week.sessions }}</dd></div>
              </dl>
            </section>
            <h2 class="section-title">By model · 7 days</h2>
            @for (model of week.models; track model.model) {
              <div class="card model" data-testid="usage-tab-model" [attr.data-model]="model.model">
                <div class="card-head"><span class="mono model-name">{{ model.model }}</span><span class="mono muted" data-testid="usage-tab-model-share">{{ model.share }}</span></div>
                <div class="share-track"><div class="share-fill" [style.width]="model.share"></div></div>
                <div class="model-figures mono muted"><span class="grow">{{ model.tokens }} tokens</span><span class="cost">{{ model.cost }}</span></div>
              </div>
            }
          } @else {
            <p class="message" data-testid="usage-tab-empty">No usage yet — usage ingestion is off by default: start the daemon with OPENFLEET_USAGE_INGESTION=1 to record it.</p>
          }
        }
      }
      <a class="full-usage of-btn of-btn--secondary" routerLink="/usage">Open full usage</a>
    </div>
  `,
  styles: `
    :host { display: flex; flex-direction: column; flex: 1; min-height: 0; }
    .tab { display: flex; flex-direction: column; flex: 1; min-height: 0; gap: .625rem; padding: .625rem; overflow-y: auto; color: var(--fg); font-size: .8125rem; }
    .tab:focus-visible { outline: .125rem solid var(--accent); outline-offset: -.125rem; }
    .bridge { display: flex; align-items: center; gap: .625rem; padding: .625rem .75rem; border: 1px solid var(--line); border-radius: .625rem; background: var(--panel); color: var(--fg); text-decoration: none; }
    .bridge:hover { background: var(--hover); }
    .bridge:focus-visible { outline: .125rem solid var(--accent); outline-offset: -.125rem; }
    .bridge-glyph { width: 1.75rem; height: 1.75rem; flex: none; display: flex; align-items: center; justify-content: center; border-radius: .375rem; background: var(--active); color: var(--accent); font-weight: 600; }
    .bridge-text { flex: 1; min-width: 0; display: flex; flex-direction: column; line-height: 1.3; }
    .bridge-title { font-weight: 600; }
    .bridge-sub { font-size: .6875rem; color: var(--mut); }
    .bridge-arrow { color: var(--mut); }
    .message { margin: 0; display: flex; flex-direction: column; align-items: flex-start; gap: .5rem; color: var(--mut); }
    .card { display: flex; flex-direction: column; gap: .5rem; padding: .75rem; border: 1px solid var(--line); border-radius: .625rem; background: var(--panel); }
    .card-head { display: flex; align-items: center; gap: .5rem; }
    .card-title { flex: 1; font-weight: 600; }
    .mono { font-family: var(--mono); font-size: .75rem; }
    .muted { color: var(--mut); font-size: .6875rem; }
    .bars, .bar-labels { list-style: none; margin: 0; padding: 0; display: flex; gap: .375rem; }
    .bars { height: 4rem; align-items: flex-end; }
    .bar-slot { flex: 1; height: 100%; display: flex; align-items: flex-end; }
    .bar { width: 100%; min-height: 2px; border-radius: .125rem; background: var(--line-2); }
    .bar-labels li { flex: 1; text-align: center; font-family: var(--mono); font-size: .6875rem; color: var(--mut); }
    .stats { margin: 0; padding-top: .375rem; border-top: 1px solid var(--line); display: flex; gap: .25rem; }
    .stat { flex: 1 1 0; min-width: 0; display: flex; flex-direction: column; gap: .0625rem; }
    .stat dt { font-size: .6875rem; letter-spacing: .06em; text-transform: uppercase; color: var(--mut); }
    .stat dd { margin: 0; }
    .section-title { margin: .25rem .25rem 0; font-size: .6875rem; font-weight: 600; letter-spacing: .06em; text-transform: uppercase; color: var(--mut); }
    .model { gap: .375rem; padding: .625rem .75rem; }
    .model-name { flex: 1; min-width: 0; overflow-wrap: anywhere; font-weight: 500; }
    .share-track { height: .25rem; border-radius: .125rem; background: var(--sunk); overflow: hidden; }
    .share-fill { height: 100%; background: var(--accent); }
    .model-figures { display: flex; }
    .grow { flex: 1; }
    .cost { color: var(--fg); }
    .full-usage { text-align: center; text-decoration: none; }
  `,
})
export class UsageTabComponent {
  private readonly api = inject(FleetApiService);
  private readonly needingYou = inject(InboxNeedingYou);
  private readonly events = inject(FleetEventsService);

  protected readonly bridgeLabel = computed(() => {
    if (!this.events.connected()) return `${ALL_MANAGERS} · Offline`;
    if (!this.events.snapshotReceived()) return `${ALL_MANAGERS} · Checking…`;
    return needsYouLabelOf(this.needingYou.count());
  });
  protected readonly tokensTitle = TOKENS_TITLE;
  protected readonly load = signal<LedgerLoad>({ status: 'loading' });
  protected readonly isRetrying = computed(() => {
    const load = this.load();
    return load.status === 'failed' && load.isRetrying === true;
  });
  protected readonly week = computed(() => {
    const load = this.load();
    const hasNoRows = load.status !== 'loaded' || load.rows.length === 0;
    return hasNoRows ? undefined : weekViewOf(weekSummaryOf(load.rows, load.requestedAt));
  });

  private latestReadNumber = 0;

  constructor() {
    const host: HTMLElement = inject(ElementRef).nativeElement;
    // Try again leaves with the failed view: the region takes the focus, never a control.
    passFocusOnWhenControlLeaves((control) => (control.hasAttribute('data-try-again') ? () => host.querySelector<HTMLElement>('[role="region"]') : undefined));
    void this.reload();
    inject(Router).events.pipe(
      filter((event) => event instanceof NavigationEnd),
      takeUntilDestroyed(),
    ).subscribe(() => void this.reload());
    this.reloadWhenASessionEnds();
    this.reloadWhenTheDaemonConnectionComesBack();
  }

  protected tryAgain(): void {
    if (this.isRetrying()) return;
    this.load.set({ status: 'failed', isRetrying: true });
    void this.reload();
  }

  private async reload(): Promise<void> {
    const readNumber = ++this.latestReadNumber;
    const answer = await this.readLedger();
    const isSupersededByANewerRead = readNumber !== this.latestReadNumber;
    if (isSupersededByANewerRead) return;
    const wouldHideShownFigures = answer.status === 'failed' && this.load().status === 'loaded';
    if (!wouldHideShownFigures) this.load.set(answer);
  }

  private async readLedger(): Promise<LedgerLoad> {
    try {
      const requestedAt = new Date();
      const rows = await this.api.getDailyUsage(usageRangeOf('last7Days', requestedAt));
      return { status: 'loaded', rows, requestedAt };
    } catch {
      return { status: 'failed' };
    }
  }

  private reloadWhenTheDaemonConnectionComesBack(): void {
    const reconnectCountAtOpening = this.events.reconnectCount();
    effect(() => {
      const hasReconnected = this.events.reconnectCount() !== reconnectCountAtOpening;
      if (hasReconnected) untracked(() => void this.reload());
    });
  }

  /** A session ends when it closes or leaves the fleet. */
  private reloadWhenASessionEnds(): void {
    let previousLiveIds: readonly string[] = [];
    effect(() => {
      const liveIds = new Set(this.events.sessions().filter((session) => session.state !== 'closed').map((session) => session.id));
      const hasASessionEnded = previousLiveIds.some((id) => !liveIds.has(id));
      previousLiveIds = [...liveIds];
      if (hasASessionEnded) untracked(() => void this.reload());
    });
  }
}
