import { AggregateSchema, MANAGER_ROLE, ScapeAggregateSchema, AutoValueSchema, ColumnConfigSchema, ColumnFormatSchema, ColumnTypeSchema, DisplayWidthSchema, MAX_DISPLAY_WIDTH, MAX_SELECT_OPTIONS, MAX_WRAP_LINES, MIN_DISPLAY_WIDTH, OptionReplacementSchema, SelectOptionSchema, WrapMaxLinesSchema, WrapModeSchema, type Aggregate, type ColumnChanges, type ScapeAggregate, type DataStore, type DsColumn, type Session } from '@openfleet/shared';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { RowNotFoundError, UnknownColumnReferenceError, type DataStoreRepository, type RowActor } from '../stores/dataStoreRepository.js';
import { InvalidColumnDefinitionError, MAX_ROWS_PER_REORDER, SAVE_MODES, type DataStoreService } from '../stores/dataStoreService.js';
import { agentLabelOf } from '../sessions/agentLabel.js';
import { guardedFor, refusalReasonOf, refuse } from './toolResults.js';
import { ownStoreOf as ownStoreOfCaller } from './ownStore.js';
import { queryPage } from './queryPage.js';
import { storePage } from './storePage.js';
import { cellsKeyedByColumnId, coerceFilterValue, columnLookupFor, requireColumn } from './rowValues.js';
import { writeRowByRow, type RowBatchReport } from './rowBatch.js';
import { aggregatedRows } from './queryAggregation.js';
import { orderTermsOf, QueryOrderTermSchema, QueryWhereClauseSchema, whereClausesOf } from './queryArguments.js';
import { cellReaderFor, columnarRowView, columnView, rowView, storeView } from './toolViews.js';

const MAX_BATCH_ROWS = 500;
const MAX_QUERY_LIMIT = 1000;
const DEFAULT_QUERY_LIMIT = 100;
const MAX_QUERY_RESULT_BYTES = 1024 * 1024;

export interface RegisterTableToolsDeps {
  stores: DataStoreService;
  storeRepo: DataStoreRepository;
  caller: Session;
}

const agentActor = (caller: Session): RowActor => ({ kind: 'agent', label: agentLabelOf(caller) });

export function registerTableTools(server: McpServer, deps: RegisterTableToolsDeps): void {
  const { stores, storeRepo, caller } = deps;
  const guarded = guardedFor(caller);
  const callerIsManager = caller.role === MANAGER_ROLE;

  function requireProject(): { projectId: string } | undefined {
    return caller.projectId ? { projectId: caller.projectId } : undefined;
  }

  const ownStoreOf = (reference: string, scope: { projectId: string }): DataStore => ownStoreOfCaller(storeRepo, reference, scope);

  server.registerTool('create_data_store', {
    description: 'Create a new data store (table) in your project',
    inputSchema: { display_name: z.string().min(1) },
  }, async ({ display_name }) => {
    const scope = requireProject();
    if (!scope) return refuse('project_not_found', 'this session has no project');
    return guarded(() => storeView(stores.createStore({ ...scope, displayName: display_name })));
  });

  server.registerTool('describe_data_store', {
    description: 'Describe a store schema, natural key and rowCount. Without store, discover every store with its schema in the caller project; optional project must be the caller project id.',
    inputSchema: { store: z.string().min(1).optional(), project: z.string().min(1).optional() },
  }, async ({ store, project }) => {
    const scope = requireProject();
    if (!scope) return refuse('project_not_found', 'this session has no project');
    if (project !== undefined && project !== scope.projectId) return refuse('project_not_found', 'this session cannot describe another project');
    return guarded(() => {
      const describeStore = (dataStore: DataStore) => ({
        ...storeView(dataStore), columns: storeRepo.listColumns(dataStore.id).map(columnView), rowCount: storeRepo.countRows(dataStore.id),
      });
      if (store === undefined) return { stores: storeRepo.listStores(scope.projectId).map(describeStore) };
      return describeStore(ownStoreOf(store, scope));
    });
  });

  server.registerTool('get_data_store', {
    description: 'Read schema and one page of rows from a store by id or display name. columns selects ids or case-insensitive display names (duplicates removed; [] keeps no cells). Rows are {id, data keyed by column id, rev, updatedAt}, newest updatedAt first then binary id ascending; rev is the row revision to send back as expected_rev; select values use option labels. limit defaults to 100, max 1000; offset defaults to 0. Returns columns, rows, totalRowCount, returned, offset, next_offset (null when exhausted), truncated (only when the 1 MiB JSON output budget cuts the page). An oversized schema or first row is refused with invalid_body; select fewer columns or a smaller limit.',
    inputSchema: { store: z.string().min(1), columns: z.array(z.string().min(1)).optional(), limit: z.number().int().min(1).max(MAX_QUERY_LIMIT).optional(), offset: z.number().int().min(0).optional() },
  }, async ({ store, columns, limit, offset }) => {
    const scope = requireProject();
    if (!scope) return refuse('project_not_found', 'this session has no project');
    return guarded(() => {
      const ownStore = ownStoreOf(store, scope);
      const projectedColumns = resolveColumns(ownStore.id, columns);
      const pageOffset = offset ?? 0;
      const pageLimit = limit ?? DEFAULT_QUERY_LIMIT;
      const page = stores.pageRows(ownStore.id, { ...scope, offset: pageOffset, limit: pageLimit });
      return storePage({
        columns: projectedColumns.map(columnView), rows: page.rows, totalRowCount: page.totalRowCount,
        offset: pageOffset, maxBytes: MAX_QUERY_RESULT_BYTES,
        projection: { columnIds: projectedColumns.map(column => column.id), includeUpdatedAt: true, cellOf: cellReaderFor(projectedColumns) },
      });
    });
  });

  server.registerTool('add_data_store_column', {
    description: 'Add a typed column to a data store; optional format is datetime (date, ISO time with explicit offset), longText or url (text), or rank (number). '
      + 'natural_key true (text column only) makes it the column whose value names a row for update_data_store_row key; a select column needs at least one option; auto_value "created_at" (date column only) makes the daemon fill the column with its own clock at insert and refuse any update',
    inputSchema: { store: z.string().min(1), display_name: z.string().min(1), column_type: ColumnTypeSchema, format: ColumnFormatSchema.optional(), options: z.array(SelectOptionSchema).optional(), auto_value: AutoValueSchema.optional(), natural_key: z.boolean().optional() },
  }, async ({ store, display_name, column_type, format, options, auto_value, natural_key }) => {
    const scope = requireProject();
    if (!scope) return refuse('project_not_found', 'this session has no project');
    return guarded(() => {
      const isNaturalKeyOnNonText = natural_key === true && column_type !== 'text';
      if (isNaturalKeyOnNonText) throw new InvalidColumnDefinitionError('The natural key must be a text column of this data store');
      const column = stores.addColumn(store, { ...scope, displayName: display_name, columnType: column_type, format, options, autoValue: auto_value });
      if (natural_key === true) stores.setNaturalKey(store, { ...scope, columnId: column.id });
      return columnView(column);
    });
  });

  server.registerTool('set_data_store_natural_key', {
    description: 'Make a text column the natural key of a data store (store is its id or display name, column an id or display name in any case), or clear the key with column null. '
      + 'The natural key names a row: insert_data_store_rows modes create, upsert and update collide on it, update_data_store_row finds a row by key, and no two rows may hold the same value. '
      + 'Refused when the column is not text or when rows already share a value in it. Returns the store with its naturalKeyColumnId',
    inputSchema: { store: z.string().min(1), column: z.string().min(1).nullable() },
  }, async ({ store, column }) => {
    const scope = requireProject();
    if (!scope) return refuse('project_not_found', 'this session has no project');
    return guarded(() => {
      const ownStore = ownStoreOf(store, scope);
      const columnId = column === null ? null : requireColumn(storeRepo.listColumns(ownStore.id), column).id;
      stores.setNaturalKey(ownStore.id, { ...scope, columnId });
      return storeView(storeRepo.findStore(ownStore.id)!);
    });
  });

  server.registerTool('update_data_store_column', {
    description: 'Edit a column of a data store (store is its id or display name, column_id an id or display name in any case); its id and type never change. '
      + 'name renames it. natural_key true makes a text column the natural key of the store, false clears the key when this column holds it. '
      + 'options (select column only) replaces the whole option list: an entry keeps the id of the current option with the same id, else with the same label, otherwise it gets a new id; '
      + 'labels must be unique whatever their case, and labels and colors are taken from the replacement list only (a color left out is cleared, never kept from the old option); '
      + `it is refused while a row still holds an option that is dropped; at most ${MAX_SELECT_OPTIONS} options, each color #RGB, #RRGGBB or #RRGGBBAA. `
      + 'required marks the column required (stored and returned, not enforced on row writes). '
      + 'display_column_id (an id or display name of ANOTHER column of the same store) names the column that labels this one; clear_display_column_id true unsets it; a column used as display column cannot be deleted. '
      + 'format (datetime on a date column, longText or url on a text column, rank on a number column) sets the display format; clear_format true unsets it. '
      + 'config (number column only) is {symbol (max 8 characters), decimals (0-10), ratingMax (1-10), ratingIcon (max 32 characters)} and replaces the whole config; clear_config true unsets it. '
      + `display_width is the width in pixels (${MIN_DISPLAY_WIDTH}-${MAX_DISPLAY_WIDTH}); clear_display_width true unsets it. `
      + `wrap_mode "wrap" wraps cell text, with wrap_max_lines (1-${MAX_WRAP_LINES}) as an optional line cap; "truncate" resets the wrapping (and takes no wrap_max_lines). `
      + 'Each field is either set or cleared in one call, never both. Pass at least one change. All changes land together or none. Returns the column',
    inputSchema: {
      store: z.string().min(1), column_id: z.string().min(1), name: z.string().min(1).optional(), natural_key: z.boolean().optional(), options: z.array(OptionReplacementSchema).max(MAX_SELECT_OPTIONS).optional(),
      required: z.boolean().optional(),
      display_column_id: z.string().min(1).optional(), clear_display_column_id: z.boolean().optional(),
      format: ColumnFormatSchema.optional(), clear_format: z.boolean().optional(),
      config: ColumnConfigSchema.optional(), clear_config: z.boolean().optional(),
      display_width: DisplayWidthSchema.optional(), clear_display_width: z.boolean().optional(),
      wrap_mode: WrapModeSchema.optional(), wrap_max_lines: WrapMaxLinesSchema.optional(),
    },
  }, async ({ store, column_id, name, natural_key, options, required, display_column_id, clear_display_column_id, format, clear_format, config, clear_config, display_width, clear_display_width, wrap_mode, wrap_max_lines }) => {
    const scope = requireProject();
    if (!scope) return refuse('project_not_found', 'this session has no project');
    const setAndClearedTogether = [
      ['display_column_id', display_column_id, clear_display_column_id], ['format', format, clear_format], ['config', config, clear_config], ['display_width', display_width, clear_display_width],
    ].filter(([, value, cleared]) => value !== undefined && cleared === true).map(([field]) => field);
    if (setAndClearedTogether.length > 0) return refuse('invalid_body', `pass either ${setAndClearedTogether.join(', ')} or its clear_ flag, not both`);
    const hasWrapLinesWithoutWrap = wrap_max_lines !== undefined && wrap_mode !== 'wrap';
    if (hasWrapLinesWithoutWrap) return refuse('invalid_body', 'wrap_max_lines needs wrap_mode "wrap"');
    return guarded(() => {
      const ownStore = ownStoreOf(store, scope);
      const storeColumns = storeRepo.listColumns(ownStore.id);
      const column = requireColumn(storeColumns, column_id);
      const displayColumnId = clear_display_column_id === true ? null : display_column_id === undefined ? undefined : requireColumn(storeColumns, display_column_id).id;
      const changes: ColumnChanges = {
        name, naturalKey: natural_key, options, required, displayColumnId,
        format: clear_format === true ? null : format,
        config: clear_config === true ? null : config,
        displayWidth: clear_display_width === true ? null : display_width,
        wrap: wrap_mode === undefined ? undefined : { mode: wrap_mode, maxLines: wrap_max_lines },
      };
      return columnView(stores.updateColumn(ownStore.id, { ...scope, columnId: column.id, changes }));
    });
  });

  server.registerTool('delete_data_store_column', {
    description: 'Delete a column and its cells from a data store (store is its id or display name, column_id an id or display name). Each row that held a value records the cleared cell in its history. '
      + 'Refused for the natural key column (clear the key first with set_data_store_natural_key) and for a column a view uses. Returns {deleted: column id}',
    inputSchema: { store: z.string().min(1), column_id: z.string().min(1) },
  }, async ({ store, column_id }) => {
    const scope = requireProject();
    if (!scope) return refuse('project_not_found', 'this session has no project');
    return guarded(() => {
      const ownStore = ownStoreOf(store, scope);
      const column = requireColumn(storeRepo.listColumns(ownStore.id), column_id);
      stores.deleteColumn(ownStore.id, { ...scope, columnId: column.id, actor: agentActor(caller) });
      return { deleted: column.id };
    });
  });

  server.registerTool('reorder_data_store_columns', {
    description: 'Set the column order of a data store (store is its id or display name). column_ids must list every column id of the store exactly once; '
      + 'otherwise nothing changes and the refusal lists the missing, unknown and repeated ids. Returns the columns in their new order',
    inputSchema: { store: z.string().min(1), column_ids: z.array(z.string().min(1)) },
  }, async ({ store, column_ids }) => {
    const scope = requireProject();
    if (!scope) return refuse('project_not_found', 'this session has no project');
    return guarded(() => {
      const ownStore = ownStoreOf(store, scope);
      return { columns: stores.reorderColumns(ownStore.id, { ...scope, columnIds: column_ids }).map(columnView) };
    });
  });

  server.registerTool('insert_data_store_rows', {
    description: `Insert up to ${MAX_BATCH_ROWS} rows. store is its id or display name; each row is an object keyed by column id or display name (any case; a name shared by two columns is refused as ambiguous, use the id). `
      + 'A numeric string is read as a number; a select cell takes an option label (any case) or id, an unknown option is refused with the valid ones. '
      + 'mode says what a natural key collision does: "create" (default) fails the colliding row and leaves the existing row untouched, "upsert" inserts or overwrites the supplied columns, "update" overwrites only and fails an absent key; '
      + 'a store with no natural key inserts plainly in create and upsert, and refuses update. '
      + 'Each row is written on its own: a bad row fails alone, the good rows commit, and all the values of a row land or none. '
      + 'Returns {inserted, updated, failed, failures: ["row N: reason"] (N counts from 1), mode, ids (inserted row ids), updatedRowIDs, count}, not the rows themselves',
    inputSchema: { store: z.string().min(1), rows: z.array(z.record(z.string(), z.unknown())).max(MAX_BATCH_ROWS), mode: z.enum(SAVE_MODES).optional() },
  }, async ({ store, rows, mode }) => {
    const scope = requireProject();
    if (!scope) return refuse('project_not_found', 'this session has no project');
    const saveMode = mode ?? 'create';
    return guarded(() => {
      const ownStore = ownStoreOf(store, scope);
      const isUpdateWithoutNaturalKey = saveMode === 'update' && ownStore.naturalKeyColumnId === undefined;
      if (isUpdateWithoutNaturalKey) throw new InvalidColumnDefinitionError('The data store has no natural key, so mode "update" cannot find rows; set one with set_data_store_natural_key');
      const columns = storeRepo.listColumns(ownStore.id);
      const ignoredColumnIds = new Set<string>();
      const report = writeRowByRow(rows, {
        write: (row) => {
          const cells = cellsKeyedByColumnId(columns, row);
          const { outcome, row: written } = stores.saveRow(ownStore.id, { ...scope, data: cells, actor: agentActor(caller), callerIsManager, mode: saveMode });
          stores.ignoredDaemonSetColumnIds(ownStore.id, { ...scope, items: [cells] }).forEach((columnId) => ignoredColumnIds.add(columnId));
          return { outcome, rowId: written.id };
        },
        rejectionReasonOf: refusalReasonOf,
      });
      const ignored = [...ignoredColumnIds];
      return {
        inserted: report.insertedRowIDs.length, updated: report.updatedRowIDs.length, failed: report.failures.length, failures: report.failures, mode: saveMode,
        ids: report.insertedRowIDs, updatedRowIDs: report.updatedRowIDs, count: report.insertedRowIDs.length + report.updatedRowIDs.length,
        ...(ignored.length > 0 ? { ignored } : {}),
      };
    });
  });

  server.registerTool('update_data_store_rows', {
    description: 'Change cells of many rows, in exactly ONE of two modes per call. store is its id or display name; cells are keyed by column id or display name (any case), a numeric string is read as a number, a select cell takes an option label (any case) or id. '
      + `LIST mode: updates [{row_id, values, expected_rev?}] (up to ${MAX_BATCH_ROWS}; patch is accepted in place of values); each update is written on its own, a bad one fails alone and the others commit. `
      + 'expected_rev is the rev the row had when you read it (query_data_store and get_data_store rows carry it): when the row has changed since, that update fails with the current rev and nothing is written for it. Leave it out to overwrite whatever the row holds. '
      + 'FILTER mode: where {column: value, ...} and set {column: value, ...}; every row matching all the where equalities (ANDed; a select matches by option label or id, null matches an empty cell) gets the set cells. '
      + 'FILTER mode is all-or-nothing: an unknown column or an invalid value refuses the whole call, a failing write undoes the others, and matching no row succeeds with matched 0. '
      + 'A natural key value another row holds is refused, and so is setting the natural key through a filter matching several rows. '
      + 'Returns {updated, failed, failures: ["row N: reason"], updatedRowIDs, matched (filter mode), ids, count}, not the rows themselves',
    inputSchema: {
      store: z.string().min(1),
      updates: z.array(z.object({ row_id: z.string().min(1), values: z.record(z.string(), z.unknown()).optional(), patch: z.record(z.string(), z.unknown()).optional(), expected_rev: z.number().int().positive().optional() })).max(MAX_BATCH_ROWS).optional(),
      where: z.record(z.string(), z.unknown()).optional(),
      set: z.record(z.string(), z.unknown()).optional(),
    },
  }, async ({ store, updates, where, set }) => {
    const scope = requireProject();
    if (!scope) return refuse('project_not_found', 'this session has no project');
    const isListMode = updates !== undefined && where === undefined && set === undefined;
    const isFilterMode = updates === undefined && where !== undefined && set !== undefined;
    if (!isListMode && !isFilterMode) return refuse('invalid_body', 'pass exactly one mode: updates (list mode), or where together with set (filter mode)');
    return guarded(() => {
      const ownStore = ownStoreOf(store, scope);
      const report = isListMode ? updateRowsByIds(ownStore, scope, updates) : updateRowsByFilter(ownStore, scope, { where: where!, set: set! });
      return {
        updated: report.updatedRowIDs.length, failed: report.failures.length, failures: report.failures, updatedRowIDs: report.updatedRowIDs,
        ...(report.matched === undefined ? {} : { matched: report.matched }),
        ids: report.updatedRowIDs, count: report.updatedRowIDs.length,
      };
    });
  });

  server.registerTool('update_data_store_row', {
    description: 'Change cells of one row, addressed by exactly one of row_id (every queried row carries its id) or key (the value of the store\'s natural key column, see describe_data_store). '
      + 'store is its id or display name. values is keyed by column id or display name (any case); a select cell takes an option label (any case) or id. '
      + 'All-or-nothing: an unknown column or an invalid value changes nothing. expected_rev is the rev the row had when you read it: when the row has changed since, the call is refused with stale_revision and the current rev, and nothing is written. Leave it out to overwrite whatever the row holds. Returns the id of the row',
    inputSchema: { store: z.string().min(1), row_id: z.string().min(1).optional(), key: z.string().min(1).optional(), values: z.record(z.string(), z.unknown()), expected_rev: z.number().int().positive().optional() },
  }, async ({ store, row_id, key, values, expected_rev }) => {
    const scope = requireProject();
    if (!scope) return refuse('project_not_found', 'this session has no project');
    const isAddressedByExactlyOne = (row_id === undefined) !== (key === undefined);
    if (!isAddressedByExactlyOne) return refuse('invalid_body', 'pass exactly one of row_id or key');
    if (Object.keys(values).length === 0) return refuse('invalid_body', 'values must name at least one column');
    return guarded(() => {
      const ownStore = ownStoreOf(store, scope);
      const rowId = row_id ?? stores.findRowByNaturalKey(ownStore.id, { ...scope, key: key! }).id;
      const patch = cellsKeyedByColumnId(storeRepo.listColumns(ownStore.id), values);
      const [updated] = stores.updateRows(ownStore.id, { ...scope, items: [{ rowId, patch, expectedRev: expected_rev }], actor: agentActor(caller) });
      return { id: updated!.id };
    });
  });

  server.registerTool('delete_data_store_row', {
    description: 'Delete a row, keeping its change history as a tombstone',
    inputSchema: { row_id: z.string().min(1) },
  }, async ({ row_id }) => {
    const scope = requireProject();
    if (!scope) return refuse('project_not_found', 'this session has no project');
    return guarded(() => {
      const storeId = storeRepo.findRowStoreId(row_id);
      const owningStore = storeId ? storeRepo.findStore(storeId) : undefined;
      if (!storeId || owningStore?.projectId !== scope.projectId) throw new RowNotFoundError(row_id);
      stores.deleteRow(storeId, row_id, { ...scope, actor: agentActor(caller) });
      return { deleted: row_id };
    });
  });

  server.registerTool('reorder_data_store_row', {
    description: 'Move a row in the manual order of a data store (store is its id or display name): just before before_row_id, just after after_row_id, or to the end when neither is given. '
      + 'The order is held by the rank column (a number column of format rank), created by the first move that changes the order of a store that has none; read it with query_data_store order_by that column, ascending. '
      + 'The ranks are written like any row update and recorded in the row history; usually only the moved row is written, else the rows are numbered again from 1. '
      + `One call rewrites at most ${MAX_ROWS_PER_REORDER} rows: a move that needs more, such as the first move in a large table with no ranks, is refused and writes nothing. `
      + 'Returns {id, rankColumnId, rankColumnCreated, writtenRowIDs}: rankColumnCreated is true when this call creates the column, and rankColumnId is null while the store has none',
    inputSchema: { store: z.string().min(1), row_id: z.string().min(1), before_row_id: z.string().min(1).optional(), after_row_id: z.string().min(1).optional() },
  }, async ({ store, row_id, before_row_id, after_row_id }) => {
    const scope = requireProject();
    if (!scope) return refuse('project_not_found', 'this session has no project');
    const hasBothNeighbors = before_row_id !== undefined && after_row_id !== undefined;
    if (hasBothNeighbors) return refuse('invalid_body', 'pass at most one of before_row_id or after_row_id');
    const isOwnNeighbor = before_row_id === row_id || after_row_id === row_id;
    if (isOwnNeighbor) return refuse('invalid_body', 'a row cannot be placed next to itself');
    return guarded(() => {
      const ownStore = ownStoreOf(store, scope);
      const { rankColumnId, rankColumnCreated, writtenRowIds } = stores.reorderRow(ownStore.id, { ...scope, rowId: row_id, beforeRowId: before_row_id, afterRowId: after_row_id, actor: agentActor(caller) });
      return { id: row_id, rankColumnId, rankColumnCreated, writtenRowIDs: writtenRowIds };
    });
  });

  server.registerTool('query_data_store', {
    description: `Filter, sort and page a store's rows (limit ≤ ${MAX_QUERY_LIMIT}, default ${DEFAULT_QUERY_LIMIT}, offset default 0). Returns total matching rows or groups, next_offset for the next page, and truncated when the limit or ${MAX_QUERY_RESULT_BYTES}-byte budget cuts off results. `
      + 'By default each row is {id, data keyed by column id, rev, updatedAt}; rev is the row revision to send back as expected_rev when updating. format "columnar" returns {columns, names, rows: [[rowId, updatedAt, ...one cell per data column, rev]], truncated, count} instead (an empty cell is null): '
      + 'columns lists id, updatedAt (unless dropped), the data column ids then rev, names labels the same positions, so columns[k] and names[k] describe row[k]. '
      + 'columns (ids or display names, names match case-insensitively) keeps only those data columns in both formats: names resolve to ids, an id wins over a name, duplicates are dropped, order is preserved, and an empty list keeps NO data columns (columnar rows are [rowId, updatedAt] or [rowId] with include_updated_at false, rows format has data: {}); '
      + 'select accepts column names (another name for columns; pass one) or aggregate objects [{agg:"count", column?, as?}]. store is its id or display name. '
      + 'where [{column, op, value}] and order_by [{column, dir}] name a column by id or display name (any case; columnId stays accepted); op is eq, ne (or neq), gt, gte, lt, lte, contains, or in (value is a list). '
      + 'A select column compares by option label (any case) or id, a numeric string is read as a number, and a select cell is returned as its option label. '
      + 'group_by [column, ...] and aggregates [{op, column?, as?}] return one row per group instead of the rows: {group columns by display name, then each aggregate under its alias} '
      + '(op count, sum, avg, min, max; count without column counts the rows, count with a column its non-empty cells of any type; sum and avg need a number column; min/max need text, number or date; non-finite results are refused; the alias defaults to count or op_ColumnName; with no aggregate the rows are counted; limit and offset page groups; not combinable with format or a column projection). '
      + 'include_updated_at false drops updatedAt from every row. Unknown arguments are ignored',
    inputSchema: {
      store: z.string().min(1),
      where: z.array(QueryWhereClauseSchema).optional(),
      order_by: z.array(QueryOrderTermSchema).optional(),
      limit: z.number().int().min(0).max(MAX_QUERY_LIMIT).optional(),
      offset: z.number().int().min(0).optional(),
      format: z.enum(['rows', 'columnar']).optional(),
      columns: z.array(z.string().min(1)).optional(),
      select: z.union([z.array(z.string().min(1)), z.array(ScapeAggregateSchema)]).optional(),
      group_by: z.array(z.string().min(1)).optional(),
      aggregates: z.array(AggregateSchema).optional(),
      include_updated_at: z.boolean().optional(),
    },
  }, async ({ store, where, order_by, limit, offset, format, columns, select, group_by, aggregates, include_updated_at }) => {
    const scope = requireProject();
    if (!scope) return refuse('project_not_found', 'this session has no project');
    if (columns !== undefined && select !== undefined) return refuse('invalid_body', 'pass either select or columns, not both');
    const aggregateSelect = select?.filter((entry): entry is ScapeAggregate => typeof entry !== 'string');
    const hasAggregateSelect = aggregateSelect !== undefined && aggregateSelect.length > 0;
    if (hasAggregateSelect && aggregates !== undefined) return refuse('invalid_body', 'pass aggregate select or aggregates, not both');
    const selectedColumns = hasAggregateSelect ? undefined : select as string[] | undefined;
    const requestedColumns = columns ?? selectedColumns;
    const selectedAggregates: Aggregate[] | undefined = hasAggregateSelect ? aggregateSelect.map(({ agg, ...entry }) => ({ op: agg, ...entry })) : aggregates;
    const isAggregation = group_by !== undefined || selectedAggregates !== undefined;
    const shapesRowsItself = format !== undefined || requestedColumns !== undefined;
    if (isAggregation && shapesRowsItself) return refuse('invalid_body', 'group_by and aggregates return one row per group, so they cannot be combined with format, select or columns');
    return guarded(() => {
      const ownStore = ownStoreOf(store, scope);
      const storeColumns = storeRepo.listColumns(ownStore.id);
      const cellOf = cellReaderFor(storeColumns);
      const matchingRows = stores.query(ownStore.id, {
        ...scope, where: whereClausesOf(storeColumns, where ?? []), orderBy: orderTermsOf(storeColumns, order_by ?? []),
      });
      const pageOffset = offset ?? 0;
      const pageLimit = limit ?? DEFAULT_QUERY_LIMIT;
      if (isAggregation) {
        const allGroups = aggregatedRows({ columns: storeColumns, rows: matchingRows, groupBy: group_by ?? [], aggregates: selectedAggregates ?? [], cellOf });
        const groups = allGroups.slice(pageOffset, pageOffset + pageLimit);
        return queryPage({ rows: groups, total: allGroups.length, offset: pageOffset, maxBytes: MAX_QUERY_RESULT_BYTES });
      }
      const rows = matchingRows.slice(pageOffset, pageOffset + pageLimit);
      const includeUpdatedAt = include_updated_at ?? true;
      const isColumnar = format === 'columnar';
      if (isColumnar) {
        const dataColumns = resolveColumns(ownStore.id, requestedColumns);
        const columnIds = dataColumns.map((column) => column.id);
        const leadingHeaders = includeUpdatedAt ? ['id', 'updatedAt'] : ['id'];
        const header = { columns: [...leadingHeaders, ...columnIds, 'rev'], names: [...leadingHeaders, ...dataColumns.map((column) => column.displayName), 'rev'] };
        const columnarRows = rows.map((row) => columnarRowView(row, { columnIds, includeUpdatedAt, cellOf }));
        return queryPage({ rows: columnarRows, header, total: matchingRows.length, offset: pageOffset, maxBytes: MAX_QUERY_RESULT_BYTES });
      }
      const columnIds = requestedColumns ? resolveColumns(ownStore.id, requestedColumns).map((column) => column.id) : undefined;
      const resultRows = rows.map((row) => rowView(row, { columnIds, includeUpdatedAt, cellOf }));
      return queryPage({ rows: resultRows, total: matchingRows.length, offset: pageOffset, maxBytes: MAX_QUERY_RESULT_BYTES });
    });
  });

  function updateRowsByIds(ownStore: DataStore, scope: { projectId: string }, updates: { row_id: string; values?: Record<string, unknown> | undefined; patch?: Record<string, unknown> | undefined; expected_rev?: number | undefined }[]): RowBatchReport & { matched?: number } {
    const columns = storeRepo.listColumns(ownStore.id);
    return writeRowByRow(updates, {
      write: ({ row_id, values, patch, expected_rev }) => {
        const cells = cellsKeyedByColumnId(columns, values ?? patch ?? {});
        const [updated] = stores.updateRows(ownStore.id, { ...scope, items: [{ rowId: row_id, patch: cells, expectedRev: expected_rev }], actor: agentActor(caller) });
        return { outcome: 'updated', rowId: updated!.id };
      },
      rejectionReasonOf: refusalReasonOf,
    });
  }

  function updateRowsByFilter(ownStore: DataStore, scope: { projectId: string }, { where, set }: { where: Record<string, unknown>; set: Record<string, unknown> }): RowBatchReport & { matched: number } {
    const columns = storeRepo.listColumns(ownStore.id);
    const whereClauses = Object.entries(where).map(([reference, value]) => {
      const column = requireColumn(columns, reference);
      return { columnId: column.id, op: 'eq' as const, value: coerceFilterValue(column, value) };
    });
    const { matched, updated } = stores.updateRowsWhere(ownStore.id, { ...scope, where: whereClauses, set: cellsKeyedByColumnId(columns, set), actor: agentActor(caller) });
    return { insertedRowIDs: [], updatedRowIDs: updated.map((row) => row.id), failures: [], matched };
  }

  /** Turns requested column references (an id, else a display name in any case) into de-duplicated store columns; every store column when none are requested. */
  function resolveColumns(storeId: string, requested: string[] | undefined): DsColumn[] {
    const storeColumns = storeRepo.listColumns(storeId);
    if (!requested) return storeColumns;
    const columnFor = columnLookupFor(storeColumns);
    const unknownReferences = requested.filter((reference) => !columnFor(reference));
    if (unknownReferences.length > 0) throw new UnknownColumnReferenceError(unknownReferences);
    return [...new Set(requested.map((reference) => columnFor(reference)!))];
  }
}
