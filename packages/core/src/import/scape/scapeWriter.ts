import type { DatabaseSync } from 'node:sqlite';
import { inTransaction } from '../../db/transaction.js';
import { addColumnNotImported, addNameKept, addRowsNotWritten, countOutcome, type EntityName,type ImportReport } from './importReport.js';
import { ACTOR_LABEL_PREFIX, currentVersionIdPatternOf, IMPORT_AUTHOR } from './scapeMappers.js';
import { renumberPlannedVersionsAfterStoredOnes } from './scapeNoteRevisions.js';
import type { ImportPlan, PlannedRecord } from './scapePlan.js';
import { writeManagers } from './scapeManagersWriter.js';
import { writeLaws } from './scapeLawsWriter.js';
import { writeMemories, type MemoryWriteContext } from './scapeMemoriesWriter.js';
import { writeWorkingStates } from './scapeWorkingStatesWriter.js';
import { ImportLedger, type LedgerKind } from './scapeLedger.js';
import { reportRemovedInScape } from './scapeRemovals.js';
import { DATA_STORE_WRITE_POLICY, isDataStoreAsLastImported, isLeftAlone, upsertRecord,type RecordValues, type UpsertOutcome, type WritePolicy } from './scapeTarget.js';
import { writeNativePlaybooks } from './nativePlaybooks.js';
import { writePlaybookArchives } from './playbookArchive.js';
import { maskedLiteralCredentials } from './literalCredentials.js';

interface FamilyInput<Extra> {
  db: DatabaseSync;
  ledger: ImportLedger;
  entity: EntityName;
  kind: LedgerKind;
  table: string;
  planned: PlannedRecord<Extra>[];
  report: ImportReport;
  policyOf?: (planned: PlannedRecord<Extra>) => WritePolicy;
  recordOf?: (planned: PlannedRecord<Extra>) => RecordValues;
  isNotConverted?: (extra: Extra) => boolean;
}

function writeEntities<Extra>(input: FamilyInput<Extra>): Map<string, UpsertOutcome> {
  const counts = input.report.counts[input.entity];
  const outcomes = new Map<string, UpsertOutcome>();
  for (const planned of input.planned) {
    counts.expected++;
    const outcome = upsertRecord(input.db, { table: input.table, kind: input.kind, id: planned.id, record: input.recordOf?.(planned) ?? planned.record, policy: input.policyOf?.(planned), ledger: input.ledger });
    outcomes.set(planned.id, outcome);
    countOutcome(counts, outcome);
    if (input.isNotConverted?.(planned.extra)) counts.notConverted++;
  }
  return outcomes;
}

const hasUnconvertedContent = (extra: { unconvertedContent: string[] }) => extra.unconvertedContent.length > 0;

// The prefix is compared by position, so the match is case sensitive (LIKE would ignore case).
const NOT_WRITTEN_BY_THE_IMPORTER = `substr(actor_label, 1, ${ACTOR_LABEL_PREFIX.length}) <> ?`;

function hasOpenFleetSideVersion(db: DatabaseSync, noteId: string): boolean {
  return db.prepare('SELECT 1 FROM note_versions WHERE note_id = ? AND author <> ? LIMIT 1').get(noteId, IMPORT_AUTHOR) !== undefined;
}

function hasHistoryFromOpenFleet(db: DatabaseSync, rowId: string): boolean {
  return db.prepare(`SELECT 1 FROM ds_row_history WHERE row_id = ? AND ${NOT_WRITTEN_BY_THE_IMPORTER} LIMIT 1`).get(rowId, ACTOR_LABEL_PREFIX) !== undefined;
}

function hasRowDeletedInOpenFleet(db: DatabaseSync, rowId: string): boolean {
  const deletion = db
    .prepare(`SELECT 1 FROM ds_row_history WHERE row_id = ? AND ${NOT_WRITTEN_BY_THE_IMPORTER} AND json_extract(change_json, '$.kind') = 'delete' LIMIT 1`)
    .get(rowId, ACTOR_LABEL_PREFIX);
  return deletion !== undefined;
}

const isStored = (db: DatabaseSync, table: string, id: string) => db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id) !== undefined;

/** The docs folder of a project is OpenFleet's to set: the stored one is kept and takes no part in the compare. */
function writeProjects(input: { db: DatabaseSync; ledger: ImportLedger; plan: ImportPlan; report: ImportReport }): void {
  const { db, plan } = input;
  const keepingAnExistingDocsFolder = plan.projects.map((project) => {
    const stored = db.prepare('SELECT docs_folder_path FROM projects WHERE id = ?').get(project.id) as { docs_folder_path: string | null } | undefined;
    const docsFolderPath = stored?.docs_folder_path ?? project.record.docs_folder_path ?? null;
    return { ...project, record: { ...project.record, docs_folder_path: docsFolderPath } };
  });
  writeEntities({ ...input, entity: 'projects', kind: 'project', table: 'projects', planned: keepingAnExistingDocsFolder, policyOf: () => ({ ignoredColumns: ['docs_folder_path'] }) });
  input.report.projectsWithoutDocsFolder = keepingAnExistingDocsFolder.filter((project) => project.record.docs_folder_path === null).map((project) => maskedLiteralCredentials(project.extra.projectName));
}

function removeStaleCurrentVersions(input: { db: DatabaseSync; ledger: ImportLedger; note: PlannedRecord<{ currentVersionId: string }> }): void {
  const { db, ledger, note } = input;
  const staleVersionIds = (db
    .prepare(`SELECT id FROM note_versions WHERE note_id = ? AND author = ? AND id LIKE ? AND id <> ?`)
    .all(note.id, IMPORT_AUTHOR, currentVersionIdPatternOf(note.id), note.extra.currentVersionId) as { id: string }[]).map((version) => version.id);
  for (const versionId of staleVersionIds) {
    db.prepare('DELETE FROM note_versions WHERE id = ?').run(versionId);
    ledger.forget('note_version', versionId);
  }
}

function writeNotes(input: { db: DatabaseSync; ledger: ImportLedger; plan: ImportPlan; report: ImportReport }): void {
  const { db, ledger, plan, report } = input;
  renumberPlannedVersionsAfterStoredOnes(db, plan);
  const noteOutcomes = writeEntities({
    db, ledger, report, entity: 'notes', kind: 'note', table: 'notes', planned: plan.notes, isNotConverted: hasUnconvertedContent,
    policyOf: (note) => ({ canUpdate: () => !hasOpenFleetSideVersion(db, note.id) }),
  });
  plan.notes.filter((note) => noteOutcomes.get(note.id) === 'updated').forEach((note) => removeStaleCurrentVersions({ db, ledger, note }));

  const versionsOfNotesLeftAlone = plan.noteVersions.filter((version) => noteOutcomes.get(String(version.record.note_id)) === 'conflict');
  const versionsToWrite = plan.noteVersions.filter((version) => !versionsOfNotesLeftAlone.includes(version));
  const versionCounts = report.counts.noteVersions;
  versionCounts.expected += versionsOfNotesLeftAlone.length;
  versionCounts.conflict += versionsOfNotesLeftAlone.length;
  writeEntities({
    db, ledger, report, entity: 'noteVersions', kind: 'note_version', table: 'note_versions', planned: versionsToWrite, isNotConverted: hasUnconvertedContent,
    policyOf: (version) => ({ canInsert: () => isStored(db, 'notes', String(version.record.note_id)) }),
  });
  for (const note of plan.notes) {
    for (const loss of note.extra.unconvertedContent) report.unconvertedNodeTypes[loss] = (report.unconvertedNodeTypes[loss] ?? 0) + 1;
  }
  const noteTitleById = new Map(plan.notes.map((note) => [note.id, String(note.record.title)]));
  for (const version of plan.noteVersions.filter((planned) => hasUnconvertedContent(planned.extra))) {
    const noteTitle = noteTitleById.get(String(version.record.note_id)) ?? '';
    report.unconvertedNoteVersions.push({ noteTitle: maskedLiteralCredentials(noteTitle), rev: Number(version.record.rev), nodeTypes: version.extra.unconvertedContent });
  }
}

/** What OpenFleet lacks of the planned table definitions, and what that means for their rows. */
interface DefinitionGaps {
  /** The stores nothing may hang on. */
  blockedStores: Set<string>;
  /** The blocked stores whose only obstacle is a natural key column that is missing. */
  storesBlockedByTheirKeyOnly: Set<string>;
  /** Among those, the stores edited in OpenFleet whose stored key column is missing: only a change in OpenFleet releases them. */
  storesHeldByTheirOpenFleetKey: Set<string>;
  /** The columns deleted in OpenFleet whose stores are written: rows leave their cells out. */
  leftOutColumnIds: Set<string>;
}

const storedNaturalKeyColumnIdOf = (db: DatabaseSync, storeId: string): string | null =>
  (db.prepare('SELECT natural_key_column_id AS id FROM data_stores WHERE id = ?').get(storeId) as { id: string | null } | undefined)?.id ?? null;

const plannedNaturalKeyColumnIdOf = (store: PlannedRecord): string | null =>
  typeof store.record.natural_key_column_id === 'string' ? store.record.natural_key_column_id : null;

function isStoreEditedInOpenFleet(input: { db: DatabaseSync; ledger: ImportLedger; store: PlannedRecord }): boolean {
  const { db, ledger, store } = input;
  const stored = db.prepare(`SELECT ${Object.keys(store.record).join(', ')} FROM data_stores WHERE id = ?`).get(store.id) as RecordValues | undefined;
  return stored !== undefined && !isDataStoreAsLastImported(ledger, { id: store.id, stored });
}

/**
 * The planned stores whose natural key column OpenFleet does not hold yet, each with the record to write meanwhile: it keeps
 * the stored key. A store edited in OpenFleet is not among them: its planned record is a conflict as a whole, and the key it
 * has in Scape holds no row back.
 */
function recordsWithholdingTheKey(input: { db: DatabaseSync; ledger: ImportLedger; stores: PlannedRecord[] }): Map<string, RecordValues> {
  const { db, ledger } = input;
  const withheld = new Map<string, RecordValues>();
  for (const store of input.stores) {
    const plannedKey = plannedNaturalKeyColumnIdOf(store);
    if (plannedKey === null || isStored(db, 'ds_columns', plannedKey)) continue;
    if (isStoreEditedInOpenFleet({ db, ledger, store })) continue;
    withheld.set(store.id, { ...store.record, natural_key_column_id: storedNaturalKeyColumnIdOf(db, store.id) });
  }
  return withheld;
}

/** Writes the withheld keys whose column the table holds once the columns are written; a store counts once. */
function writeKeysNowHeld(input: { db: DatabaseSync; ledger: ImportLedger; report: ImportReport; stores: PlannedRecord[]; storeOutcomes: Map<string, UpsertOutcome> }): void {
  const { db, ledger, storeOutcomes } = input;
  const counts = input.report.counts.dataStores;
  for (const store of input.stores) {
    const outcome = storeOutcomes.get(store.id)!;
    if (isLeftAlone(outcome) || !isStored(db, 'ds_columns', plannedNaturalKeyColumnIdOf(store)!)) continue;
    const keyOutcome = upsertRecord(db, { table: 'data_stores', kind: 'data_store', id: store.id, record: store.record, policy: DATA_STORE_WRITE_POLICY, ledger });
    if (outcome !== 'alreadyPresent' || keyOutcome !== 'updated') continue;
    counts.alreadyPresent--;
    counts.updated++;
  }
}

function definitionGapsOf(input: { db: DatabaseSync; ledger: ImportLedger; plan: ImportPlan; columnOutcomes: Map<string, UpsertOutcome>; storesWithAWithheldKey: PlannedRecord[] }): DefinitionGaps {
  const { db, ledger, plan, columnOutcomes } = input;
  const storeIdOf = (column: PlannedRecord) => String(column.record.store_id);
  const missingColumns = plan.columns.filter((column) => !isStored(db, 'ds_columns', column.id));
  const isDeletedInOpenFleet = (column: PlannedRecord) => columnOutcomes.get(column.id) === 'deletedInOpenFleet';
  const missingStores = plan.dataStores.filter((store) => !isStored(db, 'data_stores', store.id)).map((store) => store.id);
  const storesWithARefusedColumn = missingColumns.filter((column) => !isDeletedInOpenFleet(column)).map(storeIdOf);
  const missingColumnIds = new Set(missingColumns.map((column) => column.id));
  const withheldKeys = new Map(input.storesWithAWithheldKey.map((store) => [store.id, plannedNaturalKeyColumnIdOf(store)!]));
  const isKeyedOnAMissingColumn = (storeId: string) =>
    [storedNaturalKeyColumnIdOf(db, storeId), withheldKeys.get(storeId)].some((key) => missingColumnIds.has(key ?? ''));
  const storesKeyedOnAMissingColumn = plan.dataStores.map((store) => store.id).filter(isKeyedOnAMissingColumn);

  const storesBlockedWhateverTheirKey = new Set([...missingStores, ...storesWithARefusedColumn]);
  const blockedStores = new Set([...storesBlockedWhateverTheirKey, ...storesKeyedOnAMissingColumn]);
  const storesBlockedByTheirKeyOnly = new Set(storesKeyedOnAMissingColumn.filter((storeId) => !storesBlockedWhateverTheirKey.has(storeId)));
  const isHeldByItsOpenFleetKey = (store: PlannedRecord) =>
    storesBlockedByTheirKeyOnly.has(store.id) && missingColumnIds.has(storedNaturalKeyColumnIdOf(db, store.id) ?? '') && isStoreEditedInOpenFleet({ db, ledger, store });
  const storesHeldByTheirOpenFleetKey = new Set(plan.dataStores.filter(isHeldByItsOpenFleetKey).map((store) => store.id));
  const leftOutColumnIds = new Set(missingColumns.filter((column) => !blockedStores.has(storeIdOf(column))).map((column) => column.id));
  return { blockedStores, storesBlockedByTheirKeyOnly, storesHeldByTheirOpenFleetKey, leftOutColumnIds };
}

const COLUMN_COLUMNS_ADDED_AFTER_FIRST_IMPORTS = ['column_format', 'required', 'display_column_id', 'config_json', 'display_width', 'wrap_mode', 'wrap_max_lines'];

const storedDisplayColumnIdOf = (db: DatabaseSync, columnId: string): string | null =>
  (db.prepare('SELECT display_column_id AS id FROM ds_columns WHERE id = ?').get(columnId) as { id: string | null } | undefined)?.id ?? null;

/** Whether following the stored display columns from `from` reaches `columnId`; a stored cycle that does not contain it ends the walk. */
function storedDisplayColumnsLeadTo(db: DatabaseSync, input: { from: string; columnId: string }): boolean {
  const visited = new Set<string>();
  for (let followed: string | null = input.from; followed !== null && !visited.has(followed); followed = storedDisplayColumnIdOf(db, followed)) {
    if (followed === input.columnId) return true;
    visited.add(followed);
  }
  return false;
}

/** The planned column, its Scape display column replaced by the stored one when the Scape one would close a cycle with the stored display columns. */
function columnRecordWithoutStoredCycle(db: DatabaseSync, input: { column: PlannedRecord; report: ImportReport }): RecordValues {
  const { column, report } = input;
  const scapeDisplayColumnId = column.record.display_column_id;
  if (typeof scapeDisplayColumnId !== 'string') return column.record;
  const closesCycleWithStoredColumns = storedDisplayColumnsLeadTo(db, { from: scapeDisplayColumnId, columnId: column.id });
  if (!closesCycleWithStoredColumns) return column.record;
  report.droppedColumnMetadata.push({ columnId: column.id, field: 'displayColumnID', value: scapeDisplayColumnId });
  return { ...column.record, display_column_id: storedDisplayColumnIdOf(db, column.id) };
}

const storedTableNameOf = (db: DatabaseSync, storeId: string): string =>
  (db.prepare('SELECT display_name AS name FROM data_stores WHERE id = ?').get(storeId) as { name: string }).name;

/** Reports the record that keeps its old name when the Scape one is taken. */
const reportingTheNameKept = (input: { db: DatabaseSync; report: ImportReport; kind: 'table' | 'column' | 'view'; planned: PlannedRecord<unknown> }): Pick<WritePolicy, 'onUpdateRefusedForTakenName'> => ({
  onUpdateRefusedForTakenName: ({ stored }) => {
    const { db, report, kind, planned } = input;
    const tableName = kind === 'table' ? undefined : storedTableNameOf(db, String(planned.record.store_id));
    addNameKept(report, { kind, oldName: String(stored.display_name), scapeName: String(planned.record.display_name), tableName });
  },
});

function reportColumnsNotImported(input: { db: DatabaseSync; report: ImportReport; columns: PlannedRecord[]; columnOutcomes: Map<string, UpsertOutcome>; leftOutColumnIds: Set<string> }): void {
  const { db, report, columnOutcomes } = input;
  for (const column of input.columns) {
    const storeId = String(column.record.store_id);
    const isMissingFromAStoredTable = !isStored(db, 'ds_columns', column.id) && isStored(db, 'data_stores', storeId);
    const outcome = columnOutcomes.get(column.id);
    if (!isMissingFromAStoredTable || (outcome !== 'conflict' && outcome !== 'deletedInOpenFleet')) continue;
    const reason = input.leftOutColumnIds.has(column.id) ? 'leftOutOfRows' : outcome;
    addColumnNotImported(report, { columnName: String(column.record.display_name), tableName: storedTableNameOf(db, storeId), reason });
  }
}

function writeDataStoreDefinitions(input: { db: DatabaseSync; ledger: ImportLedger; plan: ImportPlan; report: ImportReport }): DefinitionGaps {
  const { db, plan, report } = input;
  const withheldKeyRecords = recordsWithholdingTheKey({ db, ledger: input.ledger, stores: plan.dataStores });
  const storesWithAWithheldKey = plan.dataStores.filter((store) => withheldKeyRecords.has(store.id));
  const storeOutcomes = writeEntities({
    ...input, entity: 'dataStores', kind: 'data_store', table: 'data_stores', planned: plan.dataStores,
    recordOf: (store) => withheldKeyRecords.get(store.id) ?? store.record,
    policyOf: (store) => ({ ...DATA_STORE_WRITE_POLICY, ...reportingTheNameKept({ db, report, kind: 'table', planned: store }) }),
  });
  const storesWithoutRecord = new Set(plan.dataStores.filter((store) => !isStored(db, 'data_stores', store.id)).map((store) => store.id));
  const onlyWhereTheStoreExists = (planned: PlannedRecord): WritePolicy => ({ canInsert: () => !storesWithoutRecord.has(String(planned.record.store_id)) });
  const columnOutcomes = writeEntities({
    ...input, entity: 'columns', kind: 'column', table: 'ds_columns', planned: plan.columns,
    recordOf: (column) => columnRecordWithoutStoredCycle(db, { column, report }),
    policyOf: (column) => ({ ...onlyWhereTheStoreExists(column), ...reportingTheNameKept({ db, report, kind: 'column', planned: column }), columnsOmittedFromHashWhenEmpty: COLUMN_COLUMNS_ADDED_AFTER_FIRST_IMPORTS }),
    isNotConverted: (extra) => extra.hasUnconvertedPart,
  });
  writeKeysNowHeld({ db, ledger: input.ledger, report, stores: storesWithAWithheldKey, storeOutcomes });
  const gaps = definitionGapsOf({ db, ledger: input.ledger, plan, columnOutcomes, storesWithAWithheldKey });
  reportColumnsNotImported({ db, report, columns: plan.columns, columnOutcomes, leftOutColumnIds: gaps.leftOutColumnIds });
  writeEntities({ ...input, entity: 'views', kind: 'view', table: 'ds_views', planned: plan.views, policyOf: (view) => ({ ...onlyWhereTheStoreExists(view), ...reportingTheNameKept({ db, report, kind: 'view', planned: view }) }),isNotConverted: (extra) => extra.hasDroppedFields });
  report.counts.views.expected += plan.skippedViewCount;
  report.counts.views.notConverted += plan.skippedViewCount;
  return gaps;
}

/** The option ids each select column holds in OpenFleet now, after the column definitions were written. */
function storedOptionIdsByColumn(db: DatabaseSync): Map<string, Set<string>> {
  const columns = db.prepare(`SELECT id, options_json FROM ds_columns WHERE column_type = 'select'`).all() as { id: string; options_json: string | null }[];
  return new Map(columns.map((column) => [column.id, new Set((JSON.parse(column.options_json ?? '[]') as { id: string }[]).map((option) => option.id))]));
}

function recordWithoutCells(record: RecordValues, columnIds: Set<string>): RecordValues {
  const cells = Object.entries(JSON.parse(String(record.data_json)) as Record<string, unknown>);
  const keptCells = cells.filter(([columnId]) => !columnIds.has(columnId));
  return { ...record, data_json: JSON.stringify(Object.fromEntries(keptCells)) };
}

function writeRows(input: { db: DatabaseSync; ledger: ImportLedger; plan: ImportPlan; report: ImportReport; gaps: DefinitionGaps }): Map<string, UpsertOutcome> {
  const { db } = input;
  const { blockedStores, storesBlockedByTheirKeyOnly, storesHeldByTheirOpenFleetKey, leftOutColumnIds } = input.gaps;
  const obstacleOf = (storeId: string) => {
    if (storesHeldByTheirOpenFleetKey.has(storeId)) return 'missingOpenFleetKey';
    return storesBlockedByTheirKeyOnly.has(storeId) ? 'missingNaturalKey' : 'missingColumn';
  };
  const storedOptionIds = storedOptionIdsByColumn(db);
  const storesHoldingARowBack = new Set<string>();
  const unlessTheStoreIsBlocked = (storeId: string, isOtherwiseAllowed: boolean): boolean => {
    const isBlocked = blockedStores.has(storeId);
    if (isOtherwiseAllowed && isBlocked) storesHoldingARowBack.add(storeId);
    return isOtherwiseAllowed && !isBlocked;
  };
  const rowOutcomes = writeEntities({
    ...input, entity: 'rows', kind: 'row', table: 'ds_rows', planned: input.plan.rows, isNotConverted: (extra) => extra.hasStaleSelectValue,
    recordOf: (row) => recordWithoutCells(row.record, leftOutColumnIds),
    policyOf: (row) => {
      const storeId = String(row.record.store_id);
      const usesAnOptionTheStoredColumnLacks = row.extra.selectedOptions.some(({ columnId, optionId }) => isStored(db, 'ds_columns', columnId) && !storedOptionIds.get(columnId)?.has(optionId));
      return {
        canInsert: () => unlessTheStoreIsBlocked(storeId, !usesAnOptionTheStoredColumnLacks && !hasRowDeletedInOpenFleet(db, row.id)),
        canUpdate: () => unlessTheStoreIsBlocked(storeId, !usesAnOptionTheStoredColumnLacks && !hasHistoryFromOpenFleet(db, row.id)),
      };
    },
  });
  // A blocked store that is stored lacks a column; one that is not stored lacks the whole table.
  for (const storeId of storesHoldingARowBack) {
    if (isStored(db, 'data_stores', storeId)) addRowsNotWritten(input.report, { tableName: storedTableNameOf(db, storeId), obstacle: obstacleOf(storeId) });
  }
  return rowOutcomes;
}

function writeHistory(input: { db: DatabaseSync; ledger: ImportLedger; plan: ImportPlan; report: ImportReport; blockedStores: Set<string>; rowOutcomes: Map<string, UpsertOutcome> }): void {
  const { plan, report } = input;
  writeEntities({
    ...input, entity: 'history', kind: 'history', table: 'ds_row_history', planned: plan.history,
    policyOf: (entry) => {
      const isOfABlockedStore = input.blockedStores.has(String(entry.record.store_id));
      const isOfARowLeftAlone = isLeftAlone(input.rowOutcomes.get(String(entry.record.row_id)));
      return { canInsert: () => !isOfABlockedStore && !isOfARowLeftAlone };
    },
  });
  report.counts.history.expected += plan.skippedHistoryCount;
  report.counts.history.notConverted += plan.skippedHistoryCount;
}

export interface WritePlanOptions {
  /** True when the plan covers every Scape project: only then does a record missing from the plan mean it was removed in Scape. */
  coversEveryProject: boolean;
  /** Absent when the run does not cover the Claude memory. */
  memories?: MemoryWriteContext;
  isArchivingPlaybooks: boolean;
}

/** The whole write phase, ledger included, is one transaction, each entity family a savepoint inside it: any failure undoes the run. */
export function writePlan(db: DatabaseSync, plan: ImportPlan, report: ImportReport, options: WritePlanOptions, beforeCommit: (managerOutcomes: Map<string, UpsertOutcome>) => void): void {
  const ledger = new ImportLedger(db);
  inTransaction(db, 'importScape', () => {
    inTransaction(db, 'importScapeProjects', () => writeProjects({ db, ledger, plan, report }));
    inTransaction(db, 'importScapeNotes', () => writeNotes({ db, ledger, plan, report }));
    inTransaction(db, 'importScapePlaybooks', () => writePlaybookArchives({ db, ledger, archives: plan.playbookArchives, isArchiving: options.isArchivingPlaybooks, report }));
    inTransaction(db, 'importScapeNativePlaybooks', () => writeNativePlaybooks({ db, ledger, playbooks: plan.nativePlaybooks, scapePlaybookIds: plan.scapePlaybookIds, coversEveryProject: options.coversEveryProject, report }));
    const gaps = inTransaction(db, 'importScapeDataStores', () => writeDataStoreDefinitions({ db, ledger, plan, report }));
    const rowOutcomes = inTransaction(db, 'importScapeRows', () => writeRows({ db, ledger, plan, report, gaps }));
    inTransaction(db, 'importScapeHistory', () => writeHistory({ db, ledger, plan, report, blockedStores: gaps.blockedStores, rowOutcomes }));
    const managerOutcomes = inTransaction(db, 'importScapeManagers', () => writeManagers(db, plan, report));
    inTransaction(db, 'importScapeLaws', () => writeLaws(db, plan, report));
    inTransaction(db, 'importScapeWorkingStates', () => writeWorkingStates(db, plan, report, managerOutcomes));
    if (options.memories !== undefined) {
      const context = options.memories;
      inTransaction(db, 'importScapeMemories', () => writeMemories({ db, plan, report, managerOutcomes, context }));
    }
    if (options.coversEveryProject) reportRemovedInScape({ ledger, plan, report });
    beforeCommit(managerOutcomes);
  });
}
