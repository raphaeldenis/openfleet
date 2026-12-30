import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { NO_VALUE_GROUP_ID, type DsColumn, type DsRow, type DsViewConfig, type SelectOption } from '@openfleet/shared';
import { cellText, sortedColumns, textColumns } from './table-cells';
import { TableCellComponent } from './table-cell.component';

export { NO_VALUE_GROUP_ID };

export interface KanbanGroup {
  option: SelectOption;
  rows: DsRow[];
}

@Component({
  selector: 'of-table-kanban',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [TableCellComponent],
  template: `
    @for (group of groups(); track group.option.id) {
      <section class="column" [attr.data-testid]="'kanban-column-' + group.option.id">
        <header class="column-header">
          <span class="dot" aria-hidden="true" [style.color]="group.option.color ?? null" [attr.data-testid]="'kanban-dot-' + group.option.id">●</span>
          <span class="label">{{ group.option.label }}</span>
          <span class="count" [attr.data-testid]="'kanban-count-' + group.option.id">{{ group.rows.length }}</span>
        </header>
        @for (row of group.rows; track row.id) {
          <div
            role="button"
            tabindex="0"
            class="card"
            [attr.data-testid]="'kanban-card-' + row.id"
            [attr.data-row-id]="row.id"
            [attr.aria-pressed]="row.id === selectedRowId()"
            [class.selected]="row.id === selectedRowId()"
            (click)="rowSelected.emit(row.id)"
            (keydown.enter)="selectFromKeyboard($event, row.id)"
            (keydown.space)="selectFromKeyboard($event, row.id)"
          >
            <span class="title">
              @if (titleOf(row)) {
                @if (titleColumn(); as column) {
                  <of-table-cell [column]="column" [value]="row.data[column.id]" />
                }
              } @else { {{ untitledLabel }} }
            </span>
            @if (detailsOf(row); as details) {
              <span class="details" [attr.title]="details" [attr.data-testid]="'kanban-details-' + row.id">{{ details }}</span>
            }
            @for (column of formattedDetails(); track column.id) {
              <span class="details"><of-table-cell [column]="column" [value]="row.data[column.id]" /></span>
            }
          </div>
        }
      </section>
    }
  `,
  styles: `
    :host { display: flex; gap: .75rem; align-items: flex-start }
    .column { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: .5rem; padding: .5rem; border-radius: .5rem; background: var(--sunk) }
    .column-header { display: flex; gap: .375rem; padding: .125rem .25rem; font-size: .75rem; font-weight: 600 }
    .dot { color: var(--faint) }
    .label { flex: 1 }
    .count { color: var(--mut); font-weight: 400 }
    .card {
      display: flex; flex-direction: column; gap: .375rem; padding: .625rem; text-align: left;
      min-width: 0; overflow: hidden;
      border: 1px solid var(--line); border-radius: .375rem; background: var(--panel); color: inherit;
      cursor: pointer; font: inherit; font-size: .75rem;
    }
    .card.selected { border-color: var(--accent); background: var(--accent-bg) }
    .card:focus-visible { outline: .125rem solid var(--accent); outline-offset: -.125rem }
    .title { font-weight: 500; overflow-wrap: anywhere; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden }
    .details {
      color: var(--mut); font-size: .6875rem; overflow-wrap: anywhere;
      display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; overflow: hidden;
    }
    .card:not(:focus-visible) { max-height: 12rem }
    .card:focus-visible .details { -webkit-line-clamp: unset }
  `,
})
export class TableKanbanComponent {
  readonly columns = input.required<DsColumn[]>();
  readonly config = input<DsViewConfig>({});
  readonly groups = input.required<KanbanGroup[]>();
  readonly selectedRowId = input<string | null>(null);
  readonly rowSelected = output<string>();

  protected readonly untitledLabel = 'Untitled';
  protected readonly titleColumn = () => this.columns().find((column) => column.id === this.config().cardTitleColumnId) ?? textColumns(this.columns())[0];
  protected readonly titleOf = (row: DsRow) => {
    const column = this.titleColumn();
    return column ? cellText(column, row) : '';
  };

  protected formattedDetails(): DsColumn[] {
    const titleColumn = this.titleColumn();
    const cardFields = this.config().cardFields;
    if (cardFields !== undefined) {
      const columnsById = new Map(this.columns().map((column) => [column.id, column]));
      return [...new Set(cardFields)].flatMap((id) => {
        const column = columnsById.get(id);
        return column && column.id !== titleColumn?.id ? [column] : [];
      });
    }
    return sortedColumns(this.columns()).filter((column) => {
      const hasFormat = column.format !== undefined;
      const isTitleColumn = column.id === titleColumn?.id;
      return hasFormat && !isTitleColumn;
    });
  }

  protected selectFromKeyboard(event: Event, rowId: string): void {
    event.preventDefault();
    this.rowSelected.emit(rowId);
  }

  protected detailsOf(row: DsRow): string {
    if (this.config().cardFields !== undefined) return '';
    const detailColumns = textColumns(this.columns()).filter((column) => column.id !== this.titleColumn()?.id);
    return detailColumns.filter((column) => column.format === undefined).map((column) => cellText(column, row)).filter(Boolean).join(' · ');
  }
}
