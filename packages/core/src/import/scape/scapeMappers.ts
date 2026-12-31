import { convertLexicalToMarkdown, type LexicalConversionOptions } from '../lexicalToMarkdown.js';
import { COLUMN_TYPE_BY_FORMAT, ColumnFormatSchema, type ColumnFormat, type DsViewConfig, type OrderTerm } from '@openfleet/shared';
import { inlineMarkdownText } from './importReport.js';
import { ScapeImportError } from './scapeImportError.js';
import { hexOfOptionColor, settingsOfScapeColumn, type ColumnSettings, type DroppedSetting } from './scapeColumnSettings.js';
import { cellKeyOf, type ScapeColumn, type ScapeNote, type ScapeNoteVersion, type ScapeRow, type ScapeRowChange, type ScapeView } from './scapeSource.js';
import { scapeNotesDateToIso, unixSecondsToIso } from './scapeTime.js';

export const IMPORT_AUTHOR = 'scape-import';
export const ACTOR_LABEL_PREFIX = 'scape-import:';
const EMPTY_LEXICAL_DOCUMENT = '{}';
const PLAN_NOTE_TITLE = /^Plan CCM-/;
const FORGE_REPORT_NOTE_TITLE = /^Forge report/;

type SelectOption = { id: string; label: string; color?: string };
type OpenFleetColumnType = 'text' | 'number' | 'date' | 'select';
const NATIVE_FORMAT_BY_COLUMN_TYPE: Record<OpenFleetColumnType, string> = {
  text: 'singleLine', number: 'number', date: 'date', select: 'singleSelect',
};

export interface MappedColumn {
  id: string;
  storeId: string;
  displayName: string;
  columnType: OpenFleetColumnType;
  format: ColumnFormat | null;
  options: SelectOption[] | null;
  sortOrder: number;
  droppedFormat: string | null;
  settings: ColumnSettings;
  droppedSettings: DroppedSetting[];
  droppedOptionColors: DroppedOptionColor[];
}

export interface DroppedOptionColor { optionId: string; color: string }

export type ColumnsByCellKey = Map<string, MappedColumn>;

/** A row value that is one of the options of its select column in Scape. */
export interface SelectedOption { columnId: string; optionId: string }

function parseJson<T>(text: string, whatIsParsed: string): T {
  try {
    return JSON.parse(text) as T;
  } catch (cause) {
    throw new ScapeImportError({ code: 'SCAPE_SOURCE_UNREADABLE', message: `${whatIsParsed} is not valid JSON`, cause });
  }
}

const convertLexical = (content: string, options: LexicalConversionOptions) => {
  try {
    const { markdown, unconvertedContent } = convertLexicalToMarkdown(content, options);
    return { markdown, unconvertedContent };
  } catch (cause) {
    throw new ScapeImportError({ code: 'SCAPE_SOURCE_UNREADABLE', message: `a lexical document cannot be read: ${(cause as Error).message}`, cause });
  }
};

const bodyMarkdownOf = (input: { content: string; contentFormat: string }, options: LexicalConversionOptions): { markdown: string; unconvertedContent: string[] } => {
  const looksLikeLexicalJson = input.content.trimStart().startsWith('{');
  const isLexical = input.contentFormat === 'lexical' && looksLikeLexicalJson;
  if (!isLexical) return { markdown: input.content, unconvertedContent: [] };
  const isEmptyDocument = input.content.trim() === EMPTY_LEXICAL_DOCUMENT;
  if (isEmptyDocument) return { markdown: '', unconvertedContent: [] };
  return convertLexical(input.content, options);
};

const CURRENT_VERSION_MARK = '@rev';
export const currentVersionIdOf = (noteId: string, rev: number) => `${noteId}${CURRENT_VERSION_MARK}${rev}`;
/** The SQL LIKE pattern of the ids a note's current-body row takes. */
export const currentVersionIdPatternOf = (noteId: string) => `${noteId}${CURRENT_VERSION_MARK}%`;
export const noteIdOfCurrentVersion = (versionId: string): string | undefined =>
  versionId.includes(CURRENT_VERSION_MARK) ? versionId.slice(0, versionId.indexOf(CURRENT_VERSION_MARK)) : undefined;

const folderOf = (title: string): 'plans' | 'reports' | null => {
  if (PLAN_NOTE_TITLE.test(title)) return 'plans';
  if (FORGE_REPORT_NOTE_TITLE.test(title)) return 'reports';
  return null;
};

/**
 * The note and the version row holding its current body, as OpenFleet keeps one version per rev.
 * Both take rev n+1 (n Scape versions) until the write renumbers them after the stored revisions.
 */
export function mapNote(note: ScapeNote, { versionCount, ...options }: LexicalConversionOptions & { versionCount: number }) {
  const body = bodyMarkdownOf(note, options);
  const rev = versionCount + 1;
  const updatedAt = scapeNotesDateToIso(note.updatedAt);
  const record = {
    project_id: note.projectId,
    title: note.title,
    body_md: body.markdown,
    folder: folderOf(note.title),
    rev,
    shared: note.isShared ? 1 : 0,
    created_at: scapeNotesDateToIso(note.createdAt),
    updated_at: updatedAt,
  };
  const currentVersion = {
    id: currentVersionIdOf(note.id, rev),
    record: { note_id: note.id, rev, body_md: body.markdown, author: IMPORT_AUTHOR, change_summary: 'current', created_at: updatedAt },
  };
  return { record, currentVersion, unconvertedContent: body.unconvertedContent };
}

/**
 * Orders versions by creation date, those of the same instant as they come in, and numbers them 1..n
 * until the write renumbers them after the stored revisions.
 */
export function mapVersions(versions: ScapeNoteVersion[], options: LexicalConversionOptions) {
  const datedVersions = versions.map((version) => ({ ...version, createdAtIso: scapeNotesDateToIso(version.createdAt) }));
  const versionsInTimeOrder = datedVersions.sort((a, b) => a.createdAtIso.localeCompare(b.createdAtIso));
  return versionsInTimeOrder.map((version, index) => {
    const body = bodyMarkdownOf(version, options);
    return {
      id: version.id,
      unconvertedContent: body.unconvertedContent,
      record: {
        note_id: version.noteId,
        rev: index + 1,
        body_md: body.markdown,
        author: IMPORT_AUTHOR,
        change_summary: version.source,
        created_at: version.createdAtIso,
      },
    };
  });
}

function parseSelectOptions(rawOptions: string | null): { options: SelectOption[] | null; droppedColors: DroppedOptionColor[] } {
  if (rawOptions === null) return { options: null, droppedColors: [] };
  const parsed = parseJson<{ id: string; label: string; color?: unknown }[]>(rawOptions, 'a column options list');
  const droppedColors: DroppedOptionColor[] = [];
  const options = parsed.map(({ id, label, color }) => {
    const hasColor = color !== null && color !== undefined && color !== '';
    if (!hasColor) return { id, label };
    const hex = typeof color === 'string' ? hexOfOptionColor(color) : undefined;
    if (hex === undefined) droppedColors.push({ optionId: id, color: String(color) });
    return hex === undefined ? { id, label } : { id, label, color: hex };
  });
  return { options: options.length === 0 ? null : options, droppedColors };
}

const CONVERTIBLE_SCAPE_COLUMN_TYPES = ['text', 'number', 'date'];

export const hasConvertibleColumnType = (column: ScapeColumn): boolean => CONVERTIBLE_SCAPE_COLUMN_TYPES.includes(column.columnType);

/** Maps a column whose type satisfies hasConvertibleColumnType. */
export function mapColumn(column: ScapeColumn): MappedColumn {
  const { options, droppedColors } = parseSelectOptions(column.options);
  const isTextWithOptions = column.columnType === 'text' && options !== null;
  const columnType = isTextWithOptions ? 'select' : (column.columnType as OpenFleetColumnType);
  const parsedFormat = ColumnFormatSchema.safeParse(column.format);
  const isCompatibleFormat = parsedFormat.success && COLUMN_TYPE_BY_FORMAT[parsedFormat.data] === columnType;
  const format = isCompatibleFormat ? parsedFormat.data : null;
  const hasNativeFormat = column.format === NATIVE_FORMAT_BY_COLUMN_TYPE[columnType];
  const droppedFormat = hasNativeFormat || format !== null ? null : column.format || null;
  const { settings, dropped: droppedSettings } = settingsOfScapeColumn({ ...column, columnType });
  return {
    id: column.id, storeId: column.storeId, displayName: column.displayName, columnType, format, options: isTextWithOptions ? options : null, sortOrder: column.sortOrder, droppedFormat,
    settings, droppedSettings, droppedOptionColors: isTextWithOptions ? droppedColors : [],
  };
}

export const columnsByCellKey = (columns: MappedColumn[]): ColumnsByCellKey => new Map(columns.map((column) => [cellKeyOf(column.id), column]));

function mapCell(value: unknown, column: MappedColumn): unknown {
  if (value === null || value === undefined) return undefined;
  const isDate = column.columnType === 'date' && typeof value === 'number';
  return isDate ? unixSecondsToIso(value) : value;
}

const isStaleSelectValue = (value: unknown, column: MappedColumn) => column.columnType === 'select' && !column.options!.some((option) => option.id === value);

export function mapRow(row: ScapeRow, columns: ColumnsByCellKey) {
  const data: Record<string, unknown> = {};
  const selectedOptions: SelectedOption[] = [];
  let hasStaleSelectValue = false;
  for (const [key, column] of [...columns.entries()].sort(([, a], [, b]) => a.id.localeCompare(b.id))) {
    const cell = mapCell(row.cells[key], column);
    if (cell === undefined) continue;
    data[column.id] = cell;
    const isStale = isStaleSelectValue(cell, column);
    hasStaleSelectValue ||= isStale;
    if (column.columnType === 'select' && !isStale) selectedOptions.push({ columnId: column.id, optionId: String(cell) });
  }
  const record = { data_json: JSON.stringify(data), created_at: unixSecondsToIso(row.createdAt), updated_at: unixSecondsToIso(row.updatedAt) };
  return { record, hasStaleSelectValue, selectedOptions };
}

const parseValues = (json: string | null): Record<string, unknown> => (json === null ? {} : parseJson<Record<string, unknown>>(json, 'a row change log value'));

function updateDiffOf(change: ScapeRowChange, columns: ColumnsByCellKey): Record<string, { from: unknown; to: unknown }> {
  const oldValues = parseValues(change.oldValues);
  const newValues = parseValues(change.newValues);
  const diff: Record<string, { from: unknown; to: unknown }> = {};
  for (const key of new Set([...Object.keys(oldValues), ...Object.keys(newValues)])) {
    const column = columns.get(key);
    const from = column ? (mapCell(oldValues[key], column) ?? null) : (oldValues[key] ?? null);
    const to = column ? (mapCell(newValues[key], column) ?? null) : (newValues[key] ?? null);
    const hasChanged = JSON.stringify(from) !== JSON.stringify(to);
    if (hasChanged) diff[column?.id ?? key] = { from, to };
  }
  return diff;
}

/** Returns undefined for an update that changed no value: it has nothing to tell. */
export function mapChange(change: ScapeRowChange, columns: ColumnsByCellKey) {
  const changeBody = change.kind === 'insert' ? { kind: 'create' } : change.kind === 'delete' ? { kind: 'delete' } : updateDiffOf(change, columns);
  const isUpdateWithoutChange = Object.keys(changeBody).length === 0;
  if (isUpdateWithoutChange) return undefined;
  return {
    id: `${change.storeId}#${change.seq}`,
    record: {
      store_id: change.storeId,
      row_id: change.rowId,
      actor_kind: 'agent',
      actor_label: `${ACTOR_LABEL_PREFIX}${change.source}`,
      change_json: JSON.stringify(changeBody),
      created_at: unixSecondsToIso(change.createdAt),
    },
  };
}

function importedReferenceList(input: { value: unknown; knownIds: Set<string> }): { ids?: string[]; hasLoss: boolean } {
  if (!Array.isArray(input.value)) return { hasLoss: true };
  const validIds = input.value.filter((id): id is string => typeof id === 'string' && input.knownIds.has(id));
  const ids = [...new Set(validIds)];
  return { ids, hasLoss: ids.length !== input.value.length };
}

const SORT_FIELDS = ['sortColumnID', 'sortDescending', 'sortMode'];
const isNotSortField = (key: string) => !SORT_FIELDS.includes(key);

function neutralLabelOfRawValue(value: unknown): string {
  if (typeof value === 'string') return inlineMarkdownText(value);
  if (Array.isArray(value)) return '(array)';
  if (typeof value === 'object' && value !== null) return '(object)';
  return String(value);
}

const isNullOrEmpty = (value: unknown) => value === null || value === undefined || value === '';

/** Maps the sort column and direction to orderBy; sortMode has no known meaning in Scape, so it is always listed with its raw value. */
function mapSort(source: Record<string, unknown>, columnIds: Set<string>): { orderBy?: OrderTerm[]; droppedFields: string[] } {
  const droppedFields: string[] = [];
  if (Object.hasOwn(source, 'sortMode')) droppedFields.push(`sortMode = ${neutralLabelOfRawValue(source.sortMode)}`);
  const hasDirection = Object.hasOwn(source, 'sortDescending');
  const sortColumnId = source.sortColumnID;
  const hasSortColumn = !isNullOrEmpty(sortColumnId);
  if (!hasSortColumn) return { droppedFields: hasDirection ? ['sortDescending', ...droppedFields] : droppedFields };

  const isKnownSortColumn = typeof sortColumnId === 'string' && columnIds.has(sortColumnId);
  if (!isKnownSortColumn) return { droppedFields: ['sortColumnID', ...droppedFields] };

  const hasValidDirection = typeof source.sortDescending === 'boolean';
  if (hasDirection && !hasValidDirection) droppedFields.unshift('sortDescending');
  const dir = source.sortDescending === true ? 'desc' : 'asc';
  return { orderBy: [{ columnId: sortColumnId, dir }], droppedFields };
}

function mapKanbanConfig(source: Record<string, unknown>, columns: MappedColumn[], groupColumn: MappedColumn): { config: DsViewConfig; droppedFields: string[] } {
  const config: DsViewConfig = { groupByColumnId: groupColumn.id };
  const supportedFields = new Set(['groupByColumnID', 'cardTitleColumnID', 'cardFieldColumnIDs', 'columnOrder', 'showUngrouped']);
  const droppedFields = Object.keys(source).filter((key) => !supportedFields.has(key) && isNotSortField(key));
  const columnIds = new Set(columns.map((column) => column.id));
  if (Object.hasOwn(source, 'cardTitleColumnID')) {
    const titleId = source.cardTitleColumnID;
    const isKnownTitle = typeof titleId === 'string' && columnIds.has(titleId);
    if (isKnownTitle) config.cardTitleColumnId = titleId;
    else droppedFields.push('cardTitleColumnID');
  }
  const referenceProperties = [
    { sourceKey: 'cardFieldColumnIDs', targetKey: 'cardFields', knownIds: columnIds },
    { sourceKey: 'columnOrder', targetKey: 'columnOrder', knownIds: new Set((groupColumn.options ?? []).map((option) => option.id)) },
  ] as const;
  for (const property of referenceProperties) {
    if (!Object.hasOwn(source, property.sourceKey)) continue;
    const mapped = importedReferenceList({ value: source[property.sourceKey], knownIds: property.knownIds });
    if (mapped.ids !== undefined) config[property.targetKey] = mapped.ids;
    if (mapped.hasLoss) droppedFields.push(property.sourceKey);
  }
  if (Object.hasOwn(source, 'showUngrouped')) {
    if (typeof source.showUngrouped === 'boolean') config.showUngrouped = source.showUngrouped;
    else droppedFields.push('showUngrouped');
  }
  return { config, droppedFields };
}

/** Returns undefined for a kanban view whose group-by column is not a select column of the store: it cannot be rendered. */
export function mapView(view: ScapeView, columns: MappedColumn[]) {
  const scapeConfig = parseJson<Record<string, unknown>>(view.config, `the config of view ${view.id}`);
  const isKanban = view.viewType === 'kanban';
  const groupByColumnId = typeof scapeConfig.groupByColumnID === 'string' ? scapeConfig.groupByColumnID : undefined;
  const groupByColumn = columns.find((column) => column.id === groupByColumnId);
  if (isKanban && groupByColumn?.columnType !== 'select') return undefined;

  const layout = isKanban && groupByColumn
    ? mapKanbanConfig(scapeConfig, columns, groupByColumn)
    : { config: {} as DsViewConfig, droppedFields: Object.keys(scapeConfig).filter(isNotSortField) };
  const sort = mapSort(scapeConfig, new Set(columns.map((column) => column.id)));
  const config: DsViewConfig = sort.orderBy ? { ...layout.config, orderBy: sort.orderBy } : layout.config;
  const droppedFields = [...layout.droppedFields, ...sort.droppedFields];
  const record = {
    store_id: view.storeId,
    display_name: view.name,
    view_type: isKanban ? 'kanban' : 'grid',
    config_json: JSON.stringify(config),
    sort_order: view.sortOrder,
    created_at: scapeNotesDateToIso(view.createdAt),
  };
  return { record, hasDroppedFields: droppedFields.length > 0, droppedFields };
}
