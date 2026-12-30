import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { formatDate } from '@angular/common';
import type { DsColumn, DsRowChange, DsRowHistoryEntry } from '@openfleet/shared';
import { ActorBadgeComponent } from './actor-badge.component';
import { displayValue } from './table-cells';

const EMPTY_VALUE = '—';
const WHEN_FORMAT = 'MMM d, HH:mm';
const WHEN_LOCALE = 'en-US';

const formatValue = (value: unknown) => (value === null || value === undefined ? EMPTY_VALUE : typeof value === 'object' ? JSON.stringify(value) : String(value));

@Component({
  selector: 'of-row-history',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ActorBadgeComponent],
  template: `
    @if (identifier(); as rowIdentifier) {
      <div class="identifier" data-testid="history-identifier">{{ rowIdentifier }}</div>
    }
    @if (heading(); as title) {
      <div class="heading" data-testid="history-heading">{{ title }}</div>
    }
    <div class="section-title of-section-title">Row history</div>
    @if (total() > entries().length) {
      <div class="empty" data-testid="history-truncated">Showing the latest {{ entries().length }} of {{ total() }} changes.</div>
    }
    @for (entry of entries(); track entry.id) {
      <div class="entry" [attr.data-testid]="'history-entry-' + entry.id">
        <div class="body">
          <span>
            <b class="who">{{ entry.actorLabel }}</b>&ngsp;<of-actor-badge [kind]="entry.actorKind" />&ngsp;<span class="what">
              @for (line of describeLines(entry.change); track $index) {
                @if (!$first) {<br />}
                <span>{{ line }}</span>
              }
            </span>
          </span>
          <span class="when">{{ formatWhen(entry.createdAt) }}</span>
        </div>
      </div>
    } @empty {
      <div class="empty" data-testid="history-empty">No recorded changes for this row.</div>
    }
  `,
  styles: `
    :host { display: flex; flex-direction: column }
    .identifier { padding: .75rem .875rem 0; font-family: var(--mono); font-size: .6875rem; color: var(--mut) }
    .heading { padding: .75rem .875rem; border-bottom: 1px solid var(--line); font-weight: 600 }
    .identifier + .heading { padding-top: .125rem }
    .section-title { padding: .5rem .875rem }
    .entry { display: flex; padding: .375rem .875rem; font-size: .75rem }
    .body { flex: 1; min-width: 0; display: flex; flex-direction: column }
    .who { font-weight: 500; overflow-wrap: anywhere }
    .what { color: var(--mut); overflow-wrap: anywhere }
    .when { font-family: var(--mono); font-size: .6875rem; color: var(--mut) }
    .empty { padding: .375rem .875rem; font-size: .75rem; color: var(--mut) }
  `,
})
export class RowHistoryComponent {
  readonly entries = input.required<DsRowHistoryEntry[]>();
  readonly total = input(0);
  readonly columns = input<DsColumn[]>([]);
  readonly heading = input<string | null>(null);
  /** The table and row the history belongs to, shown above the heading. */
  readonly identifier = input<string | null>(null);

  private readonly columnById = computed(() => new Map(this.columns().map((column) => [column.id, column])));

  protected formatWhen(createdAt: string): string {
    const isDate = !Number.isNaN(new Date(createdAt).getTime());
    return isDate ? formatDate(createdAt, WHEN_FORMAT, WHEN_LOCALE) : createdAt;
  }

  protected describe(change: DsRowChange): string {
    if ('kind' in change && change.kind === 'create') return 'created row';
    if ('kind' in change && change.kind === 'delete') return 'deleted row';
    const fieldChanges = change as Record<string, { from: unknown; to: unknown }>;
    return Object.entries(fieldChanges)
      .map(([columnId, { from, to }]) => `${this.columnById().get(columnId)?.displayName ?? columnId} ${this.format(columnId, from)} → ${this.format(columnId, to)}`)
      .join(', ');
  }

  protected describeLines(change: DsRowChange): string[] {
    return this.describe(change).split('\n');
  }

  private format(columnId: string, value: unknown): string {
    const column = this.columnById().get(columnId);
    const shownValue = column ? displayValue(column, value) : formatValue(value);
    return shownValue === '' ? EMPTY_VALUE : shownValue;
  }
}
