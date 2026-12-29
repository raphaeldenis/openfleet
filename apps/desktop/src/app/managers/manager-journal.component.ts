import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { DataStoreDetail, DsColumn, DsRow } from '@openfleet/shared';
import { showBidiControlsAsEscapes } from '../core/bidi-escapes';
import { clockTimeOf } from '../core/clock-time';
import { copyFor } from '../core/error-copy';
import { FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { ErrorLineComponent } from '../design/error-line.component';

const LATEST_ROW_COUNT = 20;
const ENTRY_COLUMN_NAMES = ['journal', 'entry'];
const TIME_COLUMN_NAMES = ['time'];

interface JournalView {
  storeName: string;
  entries: { id: string; time: string; text: string }[];
  olderRowCount: number;
  hasTextColumn: boolean;
}

const columnNamed = (store: DataStoreDetail, names: string[]): DsColumn | undefined =>
  store.columns.find((column) => names.includes(column.displayName.toLowerCase()));

const entryOf = (row: DsRow, { timeColumn, textColumn }: { timeColumn?: DsColumn; textColumn?: DsColumn }) => {
  const writtenTime = timeColumn && row.data[timeColumn.id];
  const writtenText = textColumn && row.data[textColumn.id];
  return {
    id: row.id,
    time: clockTimeOf(typeof writtenTime === 'string' ? writtenTime : row.createdAt),
    text: showBidiControlsAsEscapes(typeof writtenText === 'string' ? writtenText : ''),
  };
};

/** The latest rows of the log table a manager is bound to, newest first. */
@Component({
  selector: 'of-manager-journal',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, ErrorLineComponent],
  template: `
    <section class="card" aria-labelledby="manager-journal-title">
      <div class="card-head">
        <h2 class="card-title" id="manager-journal-title">Journal <span class="store-name">{{ view()?.storeName }}</span></h2>
        <span class="hint">latest ${LATEST_ROW_COUNT}</span>
        <a class="link" routerLink="/tables" [queryParams]="tableQuery()">Open table</a>
      </div>
      @if (loadError(); as message) {
        <p class="line" role="alert"><of-error-line [glyph]="false">{{ message }}</of-error-line></p>
      } @else if (view(); as view) {
        @if (!view.hasTextColumn) {
          <p class="line muted">This table has no “Journal” or “Entry” text column.</p>
        } @else if (view.entries.length === 0) {
          <p class="line muted">No journal entries yet.</p>
        }
        <ul class="entries">
          @for (entry of view.entries; track entry.id) {
            <li class="entry"><span class="time">{{ entry.time }} </span><span class="text">{{ entry.text }}</span></li>
          }
        </ul>
        @if (view.olderRowCount > 0) {
          <p class="line muted">+ {{ view.olderRowCount }} more rows</p>
        }
      } @else {
        <p class="line muted">Loading…</p>
      }
    </section>
  `,
  styles: `
    .card { border: 1px solid var(--line); border-radius: .625rem; background: var(--panel) }
    .card-head { display: flex; align-items: center; gap: .5rem; padding: .625rem .875rem; border-bottom: 1px solid var(--line) }
    .card-title { flex: 1; margin: 0; font-size: .8125rem; font-weight: 600 }
    .store-name { font-family: var(--mono); font-weight: 400; color: var(--mut); font-size: .75rem }
    .hint, .link { font-size: .75rem; color: var(--mut) }
    .link { color: var(--accent) }
    .entries { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column }
    .entry { display: flex; gap: .75rem; padding: .4375rem .875rem; border-bottom: 1px solid var(--line); font-size: .75rem }
    .time { width: 3rem; font-family: var(--mono); color: var(--mut) }
    .text { flex: 1; min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere }
    .line { margin: 0; padding: .5rem .875rem; font-size: .75rem }
    .muted { color: var(--mut) }
  `,
})
export class ManagerJournalComponent {
  readonly projectId = input.required<string>();
  readonly storeId = input.required<string>();
  /** A value that changes when the manager is announced again: the daemon sends no event for a new row. */
  readonly refreshKey = input<string>('');

  private readonly api = inject(FleetApiService);
  private readonly events = inject(FleetEventsService);
  protected readonly view = signal<JournalView | undefined>(undefined);
  protected readonly loadError = signal<string | undefined>(undefined);
  protected readonly tableQuery = computed(() => ({ projectId: this.projectId(), storeId: this.storeId() }));
  private loadCount = 0;

  constructor() {
    effect(() => {
      this.tableQuery();
      untracked(() => {
        this.view.set(undefined);
        this.loadError.set(undefined);
      });
    });
    effect(() => {
      const scope = this.tableQuery();
      this.refreshKey();
      this.events.reconnectCount();
      untracked(() => void this.load(scope));
    });
  }

  private async load(scope: { projectId: string; storeId: string }): Promise<void> {
    const loadNumber = ++this.loadCount;
    const isStale = () => loadNumber !== this.loadCount;
    try {
      const store = await this.api.getDataStore(scope);
      const timeColumn = columnNamed(store, TIME_COLUMN_NAMES);
      const textColumn = columnNamed(store, ENTRY_COLUMN_NAMES);
      const { rows, total } = textColumn ? await this.latestRows(scope, timeColumn) : { rows: [], total: 0 };
      if (isStale()) return;
      this.view.set({
        storeName: showBidiControlsAsEscapes(store.displayName),
        entries: rows.map((row) => entryOf(row, { timeColumn, textColumn })),
        olderRowCount: total - rows.length,
        hasTextColumn: textColumn !== undefined,
      });
      this.loadError.set(undefined);
    } catch (error) {
      if (isStale()) return;
      this.loadError.set(copyFor(error, { action: 'generic' }).text);
    }
  }

  // Without a time column the route answers in creation order only: the latest rows are its last page.
  private async latestRows(scope: { projectId: string; storeId: string }, timeColumn: DsColumn | undefined): Promise<{ rows: DsRow[]; total: number }> {
    const newestFirst = timeColumn && [{ columnId: timeColumn.id, dir: 'desc' as const }];
    const page = await this.api.queryDataStore({ ...scope, orderBy: newestFirst, limit: LATEST_ROW_COUNT });
    if (newestFirst) return { rows: page.items, total: page.total };
    const lastPageOffset = page.total - LATEST_ROW_COUNT;
    const lastPage = lastPageOffset > 0 ? await this.api.queryDataStore({ ...scope, limit: LATEST_ROW_COUNT, offset: lastPageOffset }) : page;
    return { rows: [...lastPage.items].reverse(), total: lastPage.total };
  }
}
