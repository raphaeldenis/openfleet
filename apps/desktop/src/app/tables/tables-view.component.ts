import { afterNextRender, ChangeDetectionStrategy, Component, computed, effect, ElementRef, inject, Injector, input, linkedSignal, signal, untracked, viewChild } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { ActivatedRoute, Router } from '@angular/router';
import { MAX_ROW_BATCH, orderedKanbanOptions, type DataStore, type DsColumn, type DsRow, type DsRowHistoryEntry, type DsView, type Project, type WhereClause } from '@openfleet/shared';
import { copyFor, isStaleRowError } from '../core/error-copy';
import { ApiError, FleetApiService, type StoreScope } from '../core/fleet-api.service';
import { ErrorLineComponent } from '../design/error-line.component';
import { RowHistoryComponent } from './row-history.component';
import { TableGridComponent } from './table-grid.component';
import { isBlank, selectColumnsWithOptions, titleOf } from './table-cells';
import { NO_VALUE_GROUP_ID, TableKanbanComponent, type KanbanGroup } from './table-kanban.component';
import { TableListComponent } from './table-list.component';
import { TableCellEditorComponent } from './table-cell-editor.component';
import { RowDetailsComponent } from './row-details.component';
import { canEditCell, type CellEditRequest } from './table-cell-editor-values';

type LoadTarget = 'projects' | 'stores' | 'table';
interface LoadFailure { target: LoadTarget; reason: string }
type LoadFailures = Partial<Record<LoadTarget, string>>;
interface TableLoadOptions { reloadsOpenTable?: boolean }
type ViewMode = 'grid' | 'kanban';
interface Mismatch { rowId: string; rev: number; column: DsColumn }
interface RowFilter { key: string; label: string; where: WhereClause[] }
interface CellEditing extends CellEditRequest, StoreScope { value: unknown; rev: number; rowTitle: string; tableRequest: number }

const LOAD_TARGETS_BY_PRIORITY: LoadTarget[] = ['projects', 'stores', 'table'];
const ROWS_PAGE_LIMIT = 1000;
const HISTORY_PAGE_LIMIT = 500;
const TABLE_NAME_MAX_LENGTH = 200;
const SKELETON_ROW_COUNT = 6;
const LAST_CHOSEN_PROJECT_KEY = 'openfleet.tables.last-project';
function readLastChosenProjectId(): string | null {
  try {
    return localStorage.getItem(LAST_CHOSEN_PROJECT_KEY);
  } catch {
    return null;
  }
}
function rememberLastChosenProjectId(projectId: string): void {
  try {
    localStorage.setItem(LAST_CHOSEN_PROJECT_KEY, projectId);
  } catch {
    // The page works the same without a remembered project.
  }
}
const describeFailure = (error: unknown): string => {
  const status = error instanceof ApiError ? error.status : 0;
  if (status === 0) return 'The daemon did not answer this request.';
  if (status === 404) return 'This no longer exists on the daemon.';
  if (status >= 500) return 'The daemon hit an error while handling this request.';
  return copyFor(error, { action: 'generic' }).text;
};
const describeCreateFailure = (error: unknown, displayName: string): string => {
  const code = error instanceof ApiError ? error.code : undefined;
  if (code === 'duplicate_name') return `A table named “${displayName}” already exists.`;
  if (code === 'project_not_found') return 'This project no longer exists.';
  if (code === 'invalid_body') return `The table name is not valid (1 to ${TABLE_NAME_MAX_LENGTH} characters).`;
  return `Could not create the table. ${copyFor(error, { action: 'generic' }).text}`;
};
const describeCellFailure = (error: unknown): string => {
  if (isStaleRowError(error)) return copyFor(error, { action: 'generic' }).text;
  const code = error instanceof ApiError ? error.code : undefined;
  if (code === 'constraint_violation') return 'This value conflicts with a table constraint or another row’s natural key.';
  if (code === 'invalid_body') return 'The daemon refused this value. Check the input and try again.';
  return describeFailure(error);
};

@Component({
  selector: 'of-tables-view',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { 'data-testid': 'tables-view' },
  imports: [NgTemplateOutlet, ErrorLineComponent, TableListComponent, TableGridComponent, TableKanbanComponent, RowHistoryComponent, TableCellEditorComponent, RowDetailsComponent],
  template: `
    <div class="toolbar" [attr.inert]="editing() ? '' : null">
      @if (projects().length > 0) {
        <select class="scope of-focus-ring" data-testid="tables-project-scope" aria-label="Project scope" [value]="activeProjectId()" (change)="chooseProject($any($event.target).value)">
          @if (isUnknownProject()) {
            <option value="" disabled selected>Pick a project</option>
          }
          @for (project of projects(); track project.id) {
            <option [value]="project.id" [selected]="project.id === activeProjectId()">{{ project.name }}</option>
          }
        </select>
      }
      <of-table-list [stores]="stores()" [activeStoreId]="activeStoreId()" [isAddDisabled]="isUnknownProject()" (selected)="openStore($event)" (addRequested)="startCreatingTable()" />
      <span class="spacer"></span>
      <div class="toggle" role="group" aria-label="Layout">
        <button type="button" class="of-focus-ring" data-testid="tables-toggle-grid" [class.on]="viewMode() === 'grid'" [attr.aria-pressed]="viewMode() === 'grid'" (click)="viewMode.set('grid')">▦ Grid</button>
        <button type="button" class="of-focus-ring" data-testid="tables-toggle-kanban" [class.on]="viewMode() === 'kanban'" [attr.aria-pressed]="viewMode() === 'kanban'" (click)="viewMode.set('kanban')">▥ Kanban</button>
      </div>
      @if (statusNotDoneFilter(); as notDone) {
        <button type="button" class="quick-filter of-focus-ring" [attr.aria-pressed]="activeFilter()?.key === notDone.key" (click)="chooseFilter(activeFilter()?.key === notDone.key ? '' : notDone.key)">Filter · status ≠ done</button>
      }
      @if (filterChoices().length > 0) {
        <select class="scope of-focus-ring" aria-label="Filter rows" (change)="chooseFilter($any($event.target).value)">
          <option value="" [selected]="activeFilter() === null">Filter</option>
          @for (choice of filterChoices(); track choice.key) {
            <option [value]="choice.key" [selected]="choice.key === activeFilter()?.key">{{ choice.label }}</option>
          }
        </select>
      }
      <button type="button" class="of-btn of-btn--primary" data-testid="tables-add-row" [disabled]="!activeStoreId() || isClearingMismatches()" (click)="addRow()">+ Row</button>
    </div>

    @if (isCreatingTable()) {
      <form class="create-table" [attr.inert]="editing() ? '' : null" (submit)="$event.preventDefault(); createTable()">
        <input class="of-input" data-testid="tables-new-name" aria-label="Table name" [attr.maxlength]="tableNameMaxLength" placeholder="Table name" [value]="newTableName()" (input)="newTableName.set($any($event.target).value)" />
        <button type="submit" class="of-btn of-btn--primary" data-testid="tables-create" [disabled]="newTableName().trim() === ''">Create</button>
        @if (createError(); as message) {
          <of-error-line role="status" data-testid="tables-create-error" [glyph]="false">{{ message }}</of-error-line>
        }
      </form>
    }

    @if (actionError(); as message) {
      <div class="action-error" role="status" data-testid="tables-action-error"><of-error-line [glyph]="false">{{ message }}</of-error-line></div>
    }

    <div class="body" [attr.inert]="editing() ? '' : null">
      <div class="main">
        <ng-template #clearValues>
          @if (isConfirmingClear()) {
            <div class="actions confirm-clear" role="group" aria-label="Confirm clearing values" (keydown.escape)="cancelClearing($event)">
              <span>{{ clearQuestion() }}</span>
              <button #cancelClearButton type="button" class="of-btn of-btn--secondary" (click)="cancelClearing()">Cancel</button>
              <button type="button" class="of-btn of-btn--danger" (click)="confirmClearing()">Confirm clearing</button>
            </div>
          } @else {
            <button #clearMismatchesButton type="button" class="of-btn of-btn--secondary" data-testid="tables-clear-mismatches" [disabled]="isClearingMismatches()" (click)="isConfirmingClear.set(true)">Clear those values</button>
          }
        </ng-template>
        @if (isViewingMismatchedRows()) {
          <div class="banner" role="region" aria-label="Schema mismatch" data-testid="tables-mismatch-banner">
            <span class="muted">{{ mismatchSummary() }}</span>
            <ng-container [ngTemplateOutlet]="clearValues" />
          </div>
        }
        @if (isUnknownProject()) {
          <div class="message" role="status" data-testid="tables-project-not-found">
            <span class="message-title">Project not found</span>
            <span>It may have been deleted. Pick another project above.</span>
          </div>
        } @else if (loadFailure(); as failure) {
          <div class="card" role="status" data-testid="tables-load-error">
            <of-error-line class="card-title">{{ failureTitle() }}</of-error-line>
            <span class="muted">{{ failure.reason }}</span>
            <div class="actions"><button type="button" class="of-btn of-btn--secondary" data-testid="tables-retry" (click)="retry()">Retry</button></div>
          </div>
        } @else if (hasNoProject()) {
          <div class="message" data-testid="tables-no-project">
            <span class="message-title">No project yet</span>
            <span>Create a project first, tables live inside one.</span>
          </div>
        } @else if (isLinkedStoreMissing()) {
          <div class="message" role="status" data-testid="tables-not-found">
            <span class="message-title">Table not found</span>
            <span>It may have been deleted. Pick another table above.</span>
          </div>
        } @else if (hasNoTables()) {
          <div class="message" data-testid="tables-no-tables">
            <span class="message-title">No tables yet</span>
            <span>Use + to create the first one.</span>
          </div>
        } @else if (isLoadingTable()) {
          <div class="skeleton" data-testid="tables-loading">
            @for (bar of skeletonBars; track bar) {
              <div class="skeleton-row"></div>
            }
          </div>
        } @else if (mustResolveMismatches()) {
          <div class="card" role="region" [attr.aria-label]="'Schema mismatch in ' + activeStoreName()" data-testid="tables-schema-mismatch">
            <of-error-line class="card-title">Schema mismatch in “{{ activeStoreName() }}”</of-error-line>
            <span class="muted">{{ mismatchSummary() }}</span>
            <div class="actions">
              <ng-container [ngTemplateOutlet]="clearValues" />
              <button type="button" class="of-btn of-btn--secondary" data-testid="tables-view-rows" (click)="viewRowsAnyway()">View rows</button>
            </div>
          </div>
        } @else if (rows().length === 0 && activeFilter()) {
          <div class="message">
            <span class="message-title">No row matches the filter</span>
            <button type="button" class="of-btn of-btn--secondary" (click)="chooseFilter('')">Clear filter</button>
          </div>
        } @else if (rows().length === 0) {
          <div class="message" data-testid="tables-empty">
            <span class="message-title">“{{ activeStoreName() }}” has no rows</span>
            <span>Add one, or let a manager fill it from its mission.</span>
            <button type="button" class="of-btn of-btn--primary" data-testid="tables-add-first-row" (click)="addRow()">+ Add first row</button>
          </div>
        } @else if (columns().length === 0) {
          <div class="message" data-testid="tables-no-columns">
            <span class="message-title">Add a column first</span>
            <span>Rows have nothing to show until the table has a column.</span>
          </div>
        } @else if (viewMode() === 'grid') {
          <of-table-grid [columns]="columns()" [rows]="rows()" [selectedRowId]="selectedRowId()" [readonly]="mismatches().length > 0" (rowSelected)="openRow($event)" (editRequested)="startEditing($event)" />
        } @else if (kanbanGroups(); as groups) {
          <of-table-kanban [columns]="columns()" [groups]="groups" [config]="activeKanbanView()?.config ?? {}" [selectedRowId]="selectedRowId()" (rowSelected)="openRow($event)" />
        } @else {
          <div class="message" data-testid="tables-kanban-needs-select">
            <span class="message-title">A kanban needs a select column</span>
            <span>Add a select column to group the rows by.</span>
          </div>
        }
        @if (hasMoreRows()) {
          <div class="truncated" data-testid="tables-rows-truncated">
            <span>Showing {{ rows().length }} of {{ rowTotal() }}</span>
            <button type="button" class="of-btn of-btn--secondary" data-testid="tables-load-more" (click)="loadMoreRows()">Load more</button>
          </div>
        }
      </div>

      @if (selectedRowId()) {
        <aside #historyPanel class="history of-focus-ring" tabindex="-1" aria-label="Row history" data-testid="tables-history" (keydown.escape)="closeHistory()">
          <button type="button" class="close of-focus-ring" data-testid="tables-history-close" aria-label="Close history" (click)="closeHistory()">✕</button>
          @if (selectedRow(); as row) {
            <of-row-details [row]="row" [columns]="columns()" [readonly]="mismatches().length > 0" (editRequested)="startEditing($event)" />
          }
          @if (historyFailed()) {
            <div class="history-error" role="status" data-testid="tables-history-error"><of-error-line>{{ historyRefreshAfterSaveFailed() ? 'Saved; history could not be refreshed.' : 'The history of this row could not be loaded.' }}</of-error-line>
              <button type="button" class="of-btn of-btn--secondary of-btn--compact" (click)="retryHistory()">Retry history</button>
            </div>
          } @else {
            <of-row-history [entries]="history()" [total]="historyTotal()" [columns]="columns()" [heading]="selectedRowTitle()" [identifier]="selectedRowIdentifier()" />
          }
        </aside>
      }
    </div>
    @if (editing(); as edit) {
      <of-table-cell-editor [column]="edit.column" [initialValue]="edit.value" [rowTitle]="edit.rowTitle" [saving]="isSavingCell()" [error]="cellError()" [canReload]="isCellRowStale()" (submitted)="saveCell($event)" (cancelled)="closeEditor()" (reloadRequested)="reloadEditedRow()" />
    }
  `,
  styles: `
    :host { display: flex; flex-direction: column; flex: 1; width: 100%; height: 100%; min-width: 0; min-height: 0; overflow: hidden; background: var(--bg) }
    .toolbar {
      flex: none; min-width: 0; display: flex; align-items: center; flex-wrap: wrap; gap: .375rem .5rem;
      padding: .625rem 1rem; border-bottom: 1px solid var(--line); background: var(--panel);
    }
    .scope {
      height: 1.625rem; padding: 0 .5rem; border: 1px solid var(--line); border-radius: .375rem;
      background: var(--sunk); color: var(--fg); font: inherit; font-size: .75rem;
    }
    .quick-filter {
      height: 1.625rem; padding: 0 .625rem; border: 1px solid var(--line); border-radius: .375rem;
      background: var(--panel); color: var(--fg); font: inherit; font-size: .75rem; cursor: pointer; white-space: nowrap;
    }
    .quick-filter[aria-pressed='true'] { background: var(--active) }
    .spacer { flex: 1 }
    .toggle { display: flex; padding: .125rem; border: 1px solid var(--line); border-radius: .375rem; background: var(--sunk) }
    .toggle button {
      height: 1.375rem; padding: 0 .625rem; border: 0; border-radius: .25rem; background: transparent;
      color: var(--fg); font: inherit; font-size: .75rem; cursor: pointer; white-space: nowrap;
    }
    .toggle button.on { background: var(--panel) }
    .create-table { flex: none; display: flex; align-items: center; gap: .5rem; padding: .5rem 1rem; border-bottom: 1px solid var(--line) }
    .action-error { flex: none; padding: .375rem 1rem; border-bottom: 1px solid var(--line) }
    .body { flex: 1; min-height: 0; display: flex }
    .main { flex: 1; min-width: 0; overflow: auto; padding: 1rem }
    .skeleton { display: flex; flex-direction: column; gap: .5rem }
    .skeleton-row { height: 2rem; border-radius: .25rem; background: var(--sunk); animation: shimmer 1.4s infinite }
    @keyframes shimmer { 0%, 100% { opacity: 1 } 50% { opacity: .45 } }
    @media (prefers-reduced-motion: reduce) { .skeleton-row { animation: none } }
    .message { margin: 3rem auto; display: flex; flex-direction: column; align-items: center; gap: .5rem; color: var(--mut) }
    .message-title { color: var(--fg); font-weight: 500 }
    .card {
      max-width: 30rem; margin: 2rem auto; display: flex; flex-direction: column; gap: .5rem; padding: 1.25rem;
      border: 1px solid var(--line); border-radius: .625rem; background: var(--panel);
    }
    .card-title { font-weight: 600 }
    .truncated { display: flex; align-items: center; justify-content: center; gap: .75rem; padding: .75rem; font-size: .75rem; color: var(--mut) }
    .muted { color: var(--mut) }
    .actions { display: flex; gap: .5rem }
    .confirm-clear { align-items: center; flex-wrap: wrap }
    .history { position: relative; width: 20rem; flex: none; border-left: 1px solid var(--line); background: var(--panel); overflow: auto; display: flex; flex-direction: column }
    .history-error { display: flex; flex-direction: column; align-items: flex-start; gap: .5rem; padding: 2.5rem .875rem .875rem }
    .close { position: absolute; top: .5rem; right: .5rem; border: 0; background: transparent; color: var(--mut); cursor: pointer }
    .banner { display: flex; align-items: center; flex-wrap: wrap; gap: .5rem; margin-bottom: .75rem; padding: .5rem .75rem; border: 1px solid var(--line); border-radius: .5rem; background: var(--panel); font-size: .75rem }
  `,
})
export class TablesViewComponent {
  /** Bound from the `projectId` query parameter; overrides the default project. */
  readonly projectId = input<string | undefined>(undefined);
  /** The table to open first when it belongs to the shown project; the first table of the project otherwise. */
  readonly storeId = input<string | undefined>(undefined);

  private readonly api = inject(FleetApiService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly historyPanel = viewChild<ElementRef<HTMLElement>>('historyPanel');
  private readonly clearMismatchesButton = viewChild<ElementRef<HTMLElement>>('clearMismatchesButton');
  private readonly cancelClearButton = viewChild<ElementRef<HTMLElement>>('cancelClearButton');

  protected readonly skeletonBars = Array.from({ length: SKELETON_ROW_COUNT }, (_, index) => index);
  protected readonly projects = signal<Project[]>([]);
  protected readonly stores = signal<DataStore[]>([]);
  protected readonly activeStoreId = signal<string | null>(null);
  protected readonly columns = signal<DsColumn[]>([]);
  protected readonly rows = signal<DsRow[]>([]);
  protected readonly rowTotal = signal(0);
  protected readonly views = signal<DsView[]>([]);
  protected readonly isLoadingTable = signal(true);
  protected readonly viewMode = signal<ViewMode>('grid');
  protected readonly selectedRowId = signal<string | null>(null);
  protected readonly history = signal<DsRowHistoryEntry[]>([]);
  protected readonly historyTotal = signal(0);
  protected readonly historyFailed = signal(false);
  protected readonly editing = signal<CellEditing | null>(null);
  protected readonly historyRefreshAfterSaveFailed = signal(false);
  protected readonly isSavingCell = signal(false);
  protected readonly cellError = signal<string | null>(null);
  protected readonly isCellRowStale = signal(false);
  protected readonly selectedRow = computed(() => this.rows().find((row) => row.id === this.selectedRowId()));
  private latestHistoryRequest = 0;
  protected readonly tableNameMaxLength = TABLE_NAME_MAX_LENGTH;
  protected readonly actionError = signal<string | null>(null);
  protected readonly isCreatingTable = signal(false);
  protected readonly newTableName = signal('');
  protected readonly createError = signal<string | null>(null);

  private readonly chosenProjectId = linkedSignal<string | undefined>(() => this.projectId());
  /** A link stops applying once the user picks a project themselves; a link to another table applies again. */
  private readonly isLinkSetAside = linkedSignal({ source: this.storeId, computation: () => false });
  protected readonly isLinkedStoreMissing = signal(false);
  private readonly loadFailures = signal<LoadFailures>({});
  protected readonly loadFailure = computed<LoadFailure | null>(() => {
    const failures = this.loadFailures();
    const target = LOAD_TARGETS_BY_PRIORITY.find((candidate) => failures[candidate] !== undefined);
    return target ? { target, reason: failures[target] ?? '' } : null;
  });
  private readonly hasLoadedProjects = signal(false);
  private readonly hasLoadedStores = signal(false);
  private readonly ignoresMismatches = signal(false);
  protected readonly isClearingMismatches = signal(false);
  /** The question counts the loaded rows: it closes as soon as they change. */
  protected readonly isConfirmingClear = linkedSignal({ source: this.rows, computation: () => false });
  private latestTableRequest = 0;
  private latestStoresRequest = 0;
  private latestLinkLookup = 0;
  private readonly actionsInFlight = new Set<string>();

  private readonly lastChosenProjectId = signal(readLastChosenProjectId());
  protected readonly activeProjectId = computed(() => {
    const lastChosenProject = this.projects().find((project) => project.id === this.lastChosenProjectId());
    return this.chosenProjectId() ?? lastChosenProject?.id ?? this.projects()[0]?.id;
  });
  protected readonly hasNoProject = computed(() => this.hasLoadedProjects() && this.activeProjectId() === undefined);
  protected readonly isUnknownProject = computed(() => {
    const hasProjects = this.projects().length > 0;
    return hasProjects && !this.projects().some((project) => project.id === this.activeProjectId());
  });
  protected readonly hasNoTables = computed(() => this.hasLoadedStores() && this.stores().length === 0);
  protected readonly failureTitle = computed(() => {
    const target = this.loadFailure()?.target;
    if (target === 'projects') return 'Could not load the projects';
    if (target === 'stores') return 'Could not load the tables';
    return `Could not load “${this.activeStoreName()}”`;
  });
  protected readonly hasMoreRows = computed(() => !this.isLoadingTable() && this.loadFailure() === null && this.rows().length < this.rowTotal());
  protected readonly activeStoreName = computed(() => this.stores().find((store) => store.id === this.activeStoreId())?.displayName ?? '');

  protected readonly mismatches = computed<Mismatch[]>(() => {
    const constrainedColumns = selectColumnsWithOptions(this.columns());
    return this.rows().flatMap((row) =>
      constrainedColumns
        .filter((column) => {
          const value = row.data[column.id];
          const isKnownOption = column.options?.some((option) => option.id === value);
          return !isBlank(value) && !isKnownOption;
        })
        .map((column) => ({ rowId: row.id, rev: row.rev, column })),
    );
  });
  protected readonly mustResolveMismatches = computed(() => this.mismatches().length > 0 && !this.ignoresMismatches());
  protected readonly isViewingMismatchedRows = computed(
    () => this.mismatches().length > 0 && this.ignoresMismatches() && !this.isLoadingTable() && this.loadFailure() === null,
  );
  protected readonly mismatchSummary = computed(() => {
    const columnNames = [...new Set(this.mismatches().map(({ column }) => `“${column.displayName}”`))].join(', ');
    const rowCount = new Set(this.mismatches().map(({ rowId }) => rowId)).size;
    const rowLabel = rowCount === 1 ? '1 row' : `${rowCount} rows`;
    return `Values in ${columnNames} no longer match the column options for ${rowLabel}. Rows are read-only until fixed.`;
  });

  protected readonly clearQuestion = computed(() => {
    const valueCount = this.mismatches().length;
    const question = `Clear ${valueCount === 1 ? '1 value' : `${valueCount} values`}?`;
    return this.hasMoreRows() ? `${question} Only the ${this.rows().length} loaded rows of ${this.rowTotal()} are cleared.` : question;
  });

  protected readonly activeKanbanView = computed(() => this.views().find((view) => view.viewType === 'kanban' && view.config.groupByColumnId));
  private readonly groupColumn = computed(() => {
    const selectColumns = selectColumnsWithOptions(this.columns());
    const kanbanView = this.activeKanbanView();
    const viewGroupColumn = selectColumns.find((column) => column.id === kanbanView?.config.groupByColumnId);
    return viewGroupColumn ?? selectColumns[0];
  });
  protected readonly kanbanGroups = computed<KanbanGroup[] | null>(() => {
    const column = this.groupColumn();
    if (!column) return null;
    const config = this.activeKanbanView()?.config;
    const options = orderedKanbanOptions({ options: column.options ?? [], columnOrder: config?.columnOrder });
    const groups = options.map((option) => ({ option, rows: this.rows().filter((row) => row.data[column.id] === option.id) }));
    const rowsWithoutKnownOption = this.rows().filter((row) => !options.some((option) => option.id === row.data[column.id]));
    const noValueGroup = { option: { id: NO_VALUE_GROUP_ID, label: 'No value' }, rows: rowsWithoutKnownOption };
    const showsUngrouped = config?.showUngrouped !== false;
    return showsUngrouped && rowsWithoutKnownOption.length > 0 ? [...groups, noValueGroup] : groups;
  });
  protected readonly filterChoices = computed<RowFilter[]>(() =>
    selectColumnsWithOptions(this.columns()).flatMap((column) =>
      (column.options ?? []).map((option) => ({
        key: `${column.id}:${option.id}`,
        label: `Filter · ${column.displayName} ≠ ${option.label}`,
        where: [{ columnId: column.id, op: 'neq' as const, value: option.id }],
      })),
    ),
  );
  protected readonly statusNotDoneFilter = computed(() => {
    const statusColumn = selectColumnsWithOptions(this.columns()).find((column) => column.displayName.toLowerCase() === 'status');
    const doneOption = statusColumn?.options?.find((option) => option.label.toLowerCase() === 'done');
    if (!statusColumn || !doneOption) return undefined;
    return this.filterChoices().find((choice) => choice.key === `${statusColumn.id}:${doneOption.id}`);
  });
  /** Belongs to the open table: it goes back to none when another table opens. */
  protected readonly activeFilter = linkedSignal<string | null, RowFilter | null>({ source: this.activeStoreId, computation: () => null });

  protected readonly selectedRowTitle = computed(() => {
    const selectedRow = this.rows().find((row) => row.id === this.selectedRowId());
    return selectedRow ? titleOf(this.columns(), selectedRow) || null : null;
  });
  protected readonly selectedRowIdentifier = computed(() => {
    const rowIndex = this.rows().findIndex((row) => row.id === this.selectedRowId());
    const isLoaded = rowIndex >= 0;
    return isLoaded ? `${this.activeStoreName()} #${rowIndex + 1}` : null;
  });

  constructor() {
    void this.loadProjects();
    effect(() => {
      const projectId = this.activeProjectId();
      if (this.isUnknownProject()) untracked(() => this.dropShownProject());
      else if (projectId) untracked(() => void this.loadStores(projectId));
    });
    effect(() => {
      const requestedStoreId = this.storeId();
      untracked(() => this.openRequestedStore(requestedStoreId));
    });
    effect(() => this.cancelClearButton()?.nativeElement.focus());
  }

  private openRequestedStore(requestedStoreId: string | undefined): void {
    if (!this.hasLoadedStores()) return;
    // With the list already loaded, a stores failure comes from a link lookup: the new link supersedes it.
    this.clearFailureOf('stores');
    if (requestedStoreId === undefined) {
      this.openFirstStoreWhenNoneIsOpen();
      return;
    }
    const isStoreOfShownProject = this.stores().some((store) => store.id === requestedStoreId);
    const isAlreadyActive = requestedStoreId === this.activeStoreId();
    if (!isStoreOfShownProject) void this.reloadStoresThenOpen(requestedStoreId);
    else if (!isAlreadyActive) this.openStore(requestedStoreId);
  }

  /** The table may be newer than the list on screen: reads the list once more before declaring it not found. */
  private async reloadStoresThenOpen(storeId: string): Promise<void> {
    const projectId = this.activeProjectId();
    if (!projectId) return;
    const storesRequest = this.latestStoresRequest;
    const tableRequest = this.latestTableRequest;
    const lookup = ++this.latestLinkLookup;
    const isSuperseded = () => lookup !== this.latestLinkLookup || storesRequest !== this.latestStoresRequest || tableRequest !== this.latestTableRequest || this.storeId() !== storeId;
    try {
      const { items } = await this.api.listDataStores(projectId);
      if (isSuperseded()) return;
      this.stores.set(items);
      if (items.some((store) => store.id === storeId)) this.openStore(storeId);
      else this.showMissingStore();
    } catch (error) {
      if (!isSuperseded()) this.recordFailure('stores', error);
    }
  }

  /** A link to an unknown project may have started loading before the projects arrived: its answers are dropped. */
  private dropShownProject(): void {
    this.latestStoresRequest++;
    this.clearFailureOf('stores');
    this.hasLoadedStores.set(false);
    this.stores.set([]);
    this.closeShownTable();
  }

  private showMissingStore(): void {
    this.closeShownTable();
    this.isLinkedStoreMissing.set(true);
  }

  private closeShownTable(): void {
    this.closeEditor();
    this.latestHistoryRequest++;
    this.latestTableRequest++;
    this.clearFailureOf('table');
    this.actionError.set(null);
    this.activeStoreId.set(null);
    this.selectedRowId.set(null);
    this.columns.set([]);
    this.rows.set([]);
    this.rowTotal.set(0);
  }

  private openFirstStoreWhenNoneIsOpen(): void {
    if (this.activeStoreId() !== null) return;
    this.isLinkedStoreMissing.set(false);
    const firstStoreId = this.stores()[0]?.id;
    if (firstStoreId) this.openStore(firstStoreId);
  }

  protected chooseProject(projectId: string): void {
    this.isLinkSetAside.set(true);
    this.closeEditor();
    this.chosenProjectId.set(projectId);
    this.lastChosenProjectId.set(projectId);
    rememberLastChosenProjectId(projectId);
    void this.router.navigate([], { relativeTo: this.route, queryParams: { projectId }, replaceUrl: true });
  }

  protected openStore(storeId: string): void {
    this.closeEditor();
    const projectId = this.activeProjectId();
    if (!projectId) return;
    this.actionError.set(null);
    void this.loadTable({ projectId, storeId });
  }

  protected chooseFilter(key: string): void {
    this.closeEditor();
    this.activeFilter.set(this.filterChoices().find((choice) => choice.key === key) ?? null);
    const scope = this.currentScope();
    if (scope) void this.loadTable(scope);
  }

  protected retry(): void {
    const failures = this.loadFailures();
    const scope = this.currentScope();
    const projectId = this.activeProjectId();
    const mustReloadProjects = failures.projects !== undefined;
    const mustReloadStores = failures.stores !== undefined && projectId !== undefined;
    const mustReloadTable = failures.table !== undefined && scope !== null;
    if (mustReloadProjects) void this.loadProjects();
    if (mustReloadStores) void this.loadStores(projectId);
    else if (mustReloadTable) void this.loadTable(scope);
  }

  protected viewRowsAnyway(): void {
    this.ignoresMismatches.set(true);
    this.isConfirmingClear.set(false);
    this.focusClearButtonAfterRender();
  }

  protected cancelClearing(event?: Event): void {
    event?.stopPropagation();
    this.isConfirmingClear.set(false);
    this.focusClearButtonAfterRender();
  }

  protected confirmClearing(): void {
    this.isConfirmingClear.set(false);
    void this.clearMismatchedValues();
  }

  private focusClearButtonAfterRender(): void {
    afterNextRender(() => this.clearMismatchesButton()?.nativeElement.focus(), { injector: this.injector });
  }

  private async clearMismatchedValues(): Promise<void> {
    const updatesByRow = new Map<string, { rowId: string; patch: Record<string, unknown>; expectedRev: number }>();
    for (const { rowId, rev, column } of this.mismatches()) {
      const patch = { ...updatesByRow.get(rowId)?.patch, [column.id]: null };
      updatesByRow.set(rowId, { rowId, patch, expectedRev: rev });
    }
    const updates = [...updatesByRow.values()];
    const totalValues = this.mismatches().length;
    const scope = this.currentScope();
    if (!scope) return;
    await this.runAction('clear-mismatches', async () => {
      this.isClearingMismatches.set(true);
      try {
        let clearedValues = 0;
        let failure: unknown = null;
        for (let start = 0; start < updates.length; start += MAX_ROW_BATCH) {
          const batch = updates.slice(start, start + MAX_ROW_BATCH);
          try {
            await this.api.updateRows({ ...scope, updates: batch });
          } catch (error) {
            if (this.hasLeft(scope)) return;
            failure = error;
            break;
          }
          clearedValues += batch.reduce((count, { patch }) => count + Object.keys(patch).length, 0);
        }
        if (this.hasLeft(scope)) return;
        const isRowChangedMeanwhile = isStaleRowError(failure);
        const hasSavedNothing = failure !== null && clearedValues === 0;
        if (hasSavedNothing && !isRowChangedMeanwhile) throw failure;
        await this.loadTable(scope, { reloadsOpenTable: true });
        const progress = `Cleared ${clearedValues} of ${totalValues} values`;
        if (isRowChangedMeanwhile) this.actionError.set(`A row changed since the table loaded, so it was kept. ${progress}. Check the table, then clear what remains`);
        else if (failure !== null) this.actionError.set(`${progress}; the rest could not be saved. Retry to clear the remaining ones`);
      } finally {
        this.isClearingMismatches.set(false);
        this.restoreFocusAfterClearing();
      }
    });
  }

  /** Clearing disables or removes the clear button, which drops focus: focuses that button, else the first row. */
  private restoreFocusAfterClearing(): void {
    afterNextRender(() => {
      const view = this.host.nativeElement;
      const clearButton = view.querySelector<HTMLElement>('[data-testid="tables-clear-mismatches"]');
      const focused = view.ownerDocument.activeElement;
      const hasMovedElsewhere = focused !== view.ownerDocument.body && focused !== clearButton;
      if (hasMovedElsewhere) return;
      const firstRow = view.querySelector<HTMLElement>('[data-row-id]');
      const addRowButton = view.querySelector<HTMLElement>('[data-testid="tables-add-row"]');
      (clearButton ?? firstRow ?? addRowButton)?.focus();
    }, { injector: this.injector });
  }

  protected async addRow(): Promise<void> {
    await this.writeThenReload('add-row', (scope) => this.api.insertRows({ ...scope, rows: [{}] }));
  }

  protected async loadMoreRows(): Promise<void> {
    const scope = this.currentScope();
    if (!scope) return;
    const request = this.latestTableRequest;
    await this.runAction('load-more', async () => {
      const rowPage = await this.api.queryDataStore({ ...scope, where: this.activeFilter()?.where, limit: ROWS_PAGE_LIMIT, offset: this.rows().length });
      if (request !== this.latestTableRequest) return;
      this.rows.update((loadedRows) => {
        const loadedIds = new Set(loadedRows.map((loadedRow) => loadedRow.id));
        return [...loadedRows, ...rowPage.items.filter((item) => !loadedIds.has(item.id))];
      });
      this.rowTotal.set(rowPage.total);
    }, 'More rows could not be loaded.');
  }

  protected startCreatingTable(): void {
    if (this.isUnknownProject()) return;
    if (this.activeProjectId() === undefined) {
      this.actionError.set('No project to create a table in yet.');
      return;
    }
    this.createError.set(null);
    this.newTableName.set('');
    this.isCreatingTable.set(true);
  }

  protected async createTable(): Promise<void> {
    const projectId = this.activeProjectId();
    const displayName = this.newTableName().trim();
    const isAlreadyCreating = this.actionsInFlight.has('create-table');
    if (!projectId || displayName === '' || isAlreadyCreating) return;
    this.actionsInFlight.add('create-table');
    try {
      const created = await this.api.createDataStore({ projectId, displayName });
      this.isCreatingTable.set(false);
      const projectChangedMeanwhile = this.activeProjectId() !== projectId;
      if (projectChangedMeanwhile) return;
      this.stores.update((stores) => [...stores.filter((store) => store.id !== created.id), created]);
      await this.loadTable({ projectId, storeId: created.id });
    } catch (error) {
      this.createError.set(describeCreateFailure(error, displayName));
    } finally {
      this.actionsInFlight.delete('create-table');
    }
  }

  protected async openRow(rowId: string): Promise<void> {
    const scope = this.currentScope();
    if (!scope) return;
    this.selectedRowId.set(rowId);
    this.history.set([]);
    this.historyTotal.set(0);
    this.historyFailed.set(false);
    this.historyRefreshAfterSaveFailed.set(false);
    afterNextRender(() => this.historyPanel()?.nativeElement.focus(), { injector: this.injector });
    await this.refreshHistory(scope, rowId);
  }

  protected retryHistory(): void {
    const scope = this.currentScope();
    const rowId = this.selectedRowId();
    if (scope && rowId) void this.refreshHistory(scope, rowId);
  }

  private async refreshHistory(scope: StoreScope, rowId: string, options: { followsSave?: boolean } = {}): Promise<void> {
    const request = ++this.latestHistoryRequest;
    const isCurrentRequest = () => request === this.latestHistoryRequest && !this.hasLeft(scope) && this.selectedRowId() === rowId;
    try {
      const { items, total } = await this.api.listRowChanges({ ...scope, rowId, limit: HISTORY_PAGE_LIMIT });
      if (!isCurrentRequest()) return;
      this.history.set(items);
      this.historyTotal.set(total);
      this.historyFailed.set(false);
      this.historyRefreshAfterSaveFailed.set(false);
    } catch (error) {
      if (!isCurrentRequest()) return;
      const hasNoRecordedChanges = error instanceof ApiError && error.status === 404;
      const followsSave = options.followsSave === true;
      this.historyFailed.set(followsSave || !hasNoRecordedChanges);
      this.historyRefreshAfterSaveFailed.set(followsSave);
    }
  }

  protected startEditing(request: CellEditRequest): void {
    const scope = this.currentScope();
    const row = this.rows().find((candidate) => candidate.id === request.rowId);
    const isReadonly = !canEditCell(request.column) || this.mismatches().length > 0;
    if (!scope || !row || isReadonly || this.editing()) return;
    this.cellError.set(null);
    this.isCellRowStale.set(false);
    this.editing.set({ ...request, ...scope, value: row.data[request.column.id], rev: row.rev, rowTitle: titleOf(this.columns(), row) || row.id, tableRequest: this.latestTableRequest });
  }

  /** Fetches the table again, then reopens the editor on the same cell with the value the row holds now. */
  protected async reloadEditedRow(): Promise<void> {
    const edit = this.editing();
    if (!edit) return;
    this.editing.set(null);
    this.cellError.set(null);
    this.isCellRowStale.set(false);
    await this.loadTable(edit, { reloadsOpenTable: true });
    await new Promise<void>((editorIsGone) => afterNextRender(() => editorIsGone(), { injector: this.injector }));
    this.startEditing(edit);
  }

  protected closeEditor(): void {
    const edit = this.editing();
    if (!edit) return;
    this.editing.set(null);
    this.isSavingCell.set(false);
    this.cellError.set(null);
    this.isCellRowStale.set(false);
    afterNextRender(() => {
      if (edit.trigger.isConnected) {
        edit.trigger.focus();
        return;
      }
      const rowElements = Array.from(this.host.nativeElement.querySelectorAll<HTMLElement>('[data-row-id]'));
      const fallback = rowElements.find((element) => element.dataset['rowId'] === edit.rowId) ?? this.historyPanel()?.nativeElement ?? this.host.nativeElement.querySelector<HTMLElement>('button');
      fallback?.focus();
    }, { injector: this.injector });
  }

  protected async saveCell(value: unknown): Promise<void> {
    const edit = this.editing();
    if (!edit || this.isSavingCell()) return;
    if (!this.isCurrentEdit(edit)) {
      this.closeEditor();
      return;
    }
    const isUnchanged = value === (edit.value ?? null);
    if (isUnchanged) {
      this.closeEditor();
      return;
    }
    this.isSavingCell.set(true);
    this.cellError.set(null);
    this.isCellRowStale.set(false);
    try {
      const { items } = await this.api.updateRows({ projectId: edit.projectId, storeId: edit.storeId, updates: [{ rowId: edit.rowId, patch: { [edit.column.id]: value }, expectedRev: edit.rev }] });
      if (!this.isCurrentEdit(edit)) return;
      const savedRow = items.find((row) => row.id === edit.rowId);
      if (!savedRow) throw new Error('The saved row is missing from the response.');
      this.rows.update((rows) => rows.map((row) => row.id === savedRow.id ? savedRow : row));
      this.closeEditor();
      if (this.selectedRowId() === edit.rowId) await this.refreshHistory(edit, edit.rowId, { followsSave: true });
    } catch (error) {
      if (!this.isCurrentEdit(edit)) return;
      this.isCellRowStale.set(isStaleRowError(error));
      this.cellError.set(describeCellFailure(error));
    } finally {
      const currentEdit = this.editing();
      if (currentEdit === edit || currentEdit === null) this.isSavingCell.set(false);
    }
  }

  private isCurrentEdit(edit: CellEditing): boolean {
    const isSameEditor = this.editing() === edit;
    const isSameTableRequest = edit.tableRequest === this.latestTableRequest;
    return isSameEditor && isSameTableRequest && !this.hasLeft(edit);
  }

  protected closeHistory(): void {
    this.latestHistoryRequest++;
    const closedRowId = this.selectedRowId();
    this.selectedRowId.set(null);
    const rowElements = Array.from(this.host.nativeElement.querySelectorAll<HTMLElement>('[data-row-id]'));
    rowElements.find((element) => element.dataset['rowId'] === closedRowId)?.focus();
  }

  private currentScope(): StoreScope | null {
    const projectId = this.activeProjectId();
    const storeId = this.activeStoreId();
    return projectId && storeId ? { projectId, storeId } : null;
  }

  private async writeThenReload(name: string, write: (scope: StoreScope) => Promise<unknown>): Promise<void> {
    const scope = this.currentScope();
    if (!scope) return;
    await this.runAction(name, async () => {
      try {
        await write(scope);
      } catch (error) {
        if (this.hasLeft(scope)) return;
        throw error;
      }
      if (this.hasLeft(scope)) return;
      await this.loadTable(scope, { reloadsOpenTable: true });
    });
  }

  private hasLeft({ projectId, storeId }: StoreScope): boolean {
    return this.activeProjectId() !== projectId || this.activeStoreId() !== storeId;
  }

  private async runAction(name: string, action: () => Promise<void>, failureMessage = 'That change could not be saved.'): Promise<void> {
    if (this.actionsInFlight.has(name)) return;
    this.actionsInFlight.add(name);
    this.actionError.set(null);
    try {
      await action();
    } catch (error) {
      this.actionError.set(`${failureMessage} ${copyFor(error, { action: 'generic' }).text}`);
    } finally {
      this.actionsInFlight.delete(name);
    }
  }

  private async loadProjects(): Promise<void> {
    this.clearFailureOf('projects');
    try {
      const { items } = await this.api.listProjects();
      this.projects.set(items);
      this.hasLoadedProjects.set(true);
    } catch (error) {
      this.recordFailure('projects', error);
    }
  }

  private recordFailure(target: LoadTarget, error: unknown): void {
    this.loadFailures.update((failures) => ({ ...failures, [target]: describeFailure(error) }));
  }

  private clearFailureOf(...targets: LoadTarget[]): void {
    this.loadFailures.update((failures) => {
      const remaining = { ...failures };
      for (const target of targets) delete remaining[target];
      return remaining;
    });
  }

  private async loadStores(projectId: string): Promise<void> {
    this.closeEditor();
    this.latestHistoryRequest++;
    const request = ++this.latestStoresRequest;
    this.latestTableRequest++;
    this.clearFailureOf('stores', 'table');
    this.isLinkedStoreMissing.set(false);
    this.hasLoadedStores.set(false);
    this.stores.set([]);
    this.actionError.set(null);
    this.isLoadingTable.set(true);
    this.activeStoreId.set(null);
    this.selectedRowId.set(null);
    try {
      const { items } = await this.api.listDataStores(projectId);
      if (request !== this.latestStoresRequest) return;
      const createdWhileListing = this.stores().filter((store) => !items.some((item) => item.id === store.id));
      this.stores.set([...items, ...createdWhileListing]);
      this.hasLoadedStores.set(true);
      const hasOpenedATableMeanwhile = this.activeStoreId() !== null;
      if (hasOpenedATableMeanwhile) return;
      const requestedStore = items.find((store) => store.id === this.storeId());
      const isLinkFollowed = this.storeId() !== undefined && !this.isLinkSetAside();
      if (isLinkFollowed && !requestedStore) {
        await this.reloadStoresThenOpen(this.storeId()!);
        return;
      }
      const storeToOpen = requestedStore ?? items[0];
      if (storeToOpen) await this.loadTable({ projectId, storeId: storeToOpen.id });
    } catch (error) {
      if (request === this.latestStoresRequest) this.recordFailure('stores', error);
    }
  }

  private async loadTable({ projectId, storeId }: StoreScope, { reloadsOpenTable = false }: TableLoadOptions = {}): Promise<void> {
    this.closeEditor();
    this.latestHistoryRequest++;
    const request = ++this.latestTableRequest;
    this.isLinkedStoreMissing.set(false);
    this.activeStoreId.set(storeId);
    this.isLoadingTable.set(true);
    this.clearFailureOf('table');
    if (!reloadsOpenTable) {
      this.ignoresMismatches.set(false);
      this.selectedRowId.set(null);
    }
    try {
      const [detail, rowPage, viewList] = await Promise.all([
        this.api.getDataStore({ projectId, storeId }),
        this.api.queryDataStore({ projectId, storeId, where: this.activeFilter()?.where, limit: ROWS_PAGE_LIMIT }),
        this.api.listViews({ projectId, storeId }),
      ]);
      if (request !== this.latestTableRequest) return;
      this.columns.set(detail.columns);
      this.rows.set(rowPage.items);
      this.rowTotal.set(rowPage.total);
      this.views.set(viewList.items);
      this.isLoadingTable.set(false);
    } catch (error) {
      if (request === this.latestTableRequest) this.recordFailure('table', error);
    }
  }
}
