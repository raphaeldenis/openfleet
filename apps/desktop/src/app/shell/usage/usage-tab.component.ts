import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { FleetApiService } from '../../core/fleet-api.service';
import type { UsageDailyRow } from '../../core/usage-daily-parser';
import { InboxNeedingYou } from '../../inbox/inbox-needing-you';
import { usageRangeOf } from '../../usage/usage-days';

type LedgerLoad = { status: 'loading' } | { status: 'failed' } | { status: 'loaded'; rows: readonly UsageDailyRow[] };

const ALL_MANAGERS = 'All managers';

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
    <div class="tab" role="region" aria-label="Usage" data-testid="usage-tab">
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
          <div class="message" role="alert">
            <p>Usage unavailable — the daemon could not read the usage ledger.</p>
            <button type="button" class="of-btn of-btn--secondary of-btn--compact" (click)="reload()">Try again</button>
          </div>
        }
        @default {
          @if (rows().length === 0) {
            <p class="message" data-testid="usage-tab-empty">No usage yet — usage ingestion is off by default: start the daemon with OPENFLEET_USAGE_INGESTION=1 to record it.</p>
          }
        }
      }
    </div>
  `,
  styles: `
    :host { display: flex; flex-direction: column; flex: 1; min-height: 0; }
    .tab { display: flex; flex-direction: column; flex: 1; min-height: 0; gap: .625rem; padding: .625rem; overflow-y: auto; color: var(--fg); font-size: .8125rem; }
    .bridge { display: flex; align-items: center; gap: .625rem; padding: .625rem .75rem; border: 1px solid var(--line); border-radius: .625rem; background: var(--panel); color: var(--fg); text-decoration: none; }
    .bridge:hover { background: var(--hover); }
    .bridge:focus-visible { outline: .125rem solid var(--accent); outline-offset: -.125rem; }
    .bridge-glyph { width: 1.75rem; height: 1.75rem; flex: none; display: flex; align-items: center; justify-content: center; border-radius: .375rem; background: var(--active); color: var(--accent); font-weight: 600; }
    .bridge-text { flex: 1; min-width: 0; display: flex; flex-direction: column; line-height: 1.3; }
    .bridge-title { font-weight: 600; }
    .bridge-sub { font-size: .6875rem; color: var(--mut); }
    .bridge-arrow { color: var(--mut); }
    .message { margin: 0; display: flex; flex-direction: column; align-items: flex-start; gap: .5rem; color: var(--mut); }
  `,
})
export class UsageTabComponent {
  private readonly api = inject(FleetApiService);
  private readonly needingYou = inject(InboxNeedingYou);

  protected readonly bridgeLabel = computed(() => needsYouLabelOf(this.needingYou.count()));
  protected readonly load = signal<LedgerLoad>({ status: 'loading' });
  protected readonly rows = computed(() => {
    const load = this.load();
    return load.status === 'loaded' ? load.rows : [];
  });

  constructor() {
    void this.reload();
  }

  protected async reload(): Promise<void> {
    this.load.set({ status: 'loading' });
    try {
      const rows = await this.api.getDailyUsage(usageRangeOf('last7Days', new Date()));
      this.load.set({ status: 'loaded', rows });
    } catch {
      this.load.set({ status: 'failed' });
    }
  }
}
