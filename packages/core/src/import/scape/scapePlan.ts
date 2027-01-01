import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { columnsByCellKey, hasConvertibleColumnType, mapChange, mapColumn, mapNote, mapRow, mapVersions, mapView, type MappedColumn, type SelectedOption } from './scapeMappers.js';
import type { MentionTargetIds, RecordValues, StoredPlanInputs, StoredPlaybookInputs } from './scapeTarget.js';
import type { MentionTarget } from '../lexicalNode.js';
import { withValidDisplayColumns } from './scapeColumnSettings.js';
import { ScapeImportError } from './scapeImportError.js';
import { planManagers, type PlannedManager } from './scapeManagers.js';
import type { ScapeProject, ScapeSource } from './scapeSource.js';
import { scapeNotesDateToIso } from './scapeTime.js';
import { planPlaybookArchive, type PlannedPlaybookArchive } from './playbookArchive.js';
import { planMemories, type MemorySource, type PlannedMemory } from './scapeMemories.js';
import { planWorkingStates, type PlannedWorkingState } from './scapeWorkingStates.js';
import { emptyPlaybookImportTally, emptySourceLosses, type PlaybookImportTally, type SourceLosses } from './importReport.js';
import { convertiblePlaybooksOf, planNativePlaybooks, type PlannedNativePlaybook } from './nativePlaybooks.js';
import type { ImportedTables } from './playbookConversion.js';
import { emptyLawsReport, planLaws, type LawsReport, type PlannedLaw } from './scapeLaws.js';

export interface PlannedRecord<Extra = object> { id: string; record: RecordValues; extra: Extra }

/** Everything a run intends to write, computed from the Scape sources before any write. */
export interface ImportPlan {
  sourceLosses: SourceLosses;
  playbookArchives: PlannedPlaybookArchive[];
  nativePlaybooks: PlannedNativePlaybook[];
  /** Every playbook Scape holds, converted or not. */
  scapePlaybookIds: string[];
  playbookImport: PlaybookImportTally;
  projects: PlannedRecord<{ projectName: string; hasDocsFolder: boolean }>[];
  notes: PlannedRecord<{ unconvertedContent: string[]; currentVersionId: string }>[];
  noteVersions: PlannedRecord<{ unconvertedContent: string[] }>[];
  dataStores: PlannedRecord[];
  columns: PlannedRecord<{ hasUnconvertedPart: boolean }>[];
  views: PlannedRecord<{ hasDroppedFields: boolean }>[];
  skippedViewCount: number;
  rows: PlannedRecord<{ hasStaleSelectValue: boolean; selectedOptions: SelectedOption[] }>[];
  history: PlannedRecord[];
  skippedHistoryCount: number;
  managers: PlannedManager[];
  skippedManagerCount: number;
  workingStates: PlannedWorkingState[];
  laws: PlannedLaw[];
  /** What planning the laws left out, counted; the writer adds what each manager's laws came to. */
  lawsReport: LawsReport;
  /** Undefined when the run does not cover the Claude memory. */
  memories: PlannedMemory[] | undefined;
}

export interface PlanOptions extends StoredPlanInputs { projectName: string | undefined; superpowersRoot: string; managersRoot: string; stateDir: string | undefined; stateRoot: string | undefined; memorySource?: MemorySource; isArchivingPlaybooks: boolean }

const directoryNamesIn = (root: string): string[] =>
  existsSync(root) ? readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name) : [];

/** The existing docs folder for a project: the on-disk name equal to the project name, else equal ignoring case. Nothing is ever created. */
export function resolveDocsFolder(input: { superpowersRoot: string; projectName: string }): string | undefined {
  const names = directoryNamesIn(input.superpowersRoot);
  const exactName = names.find((name) => name === input.projectName);
  const folderName = exactName ?? names.find((name) => name.toLowerCase() === input.projectName.toLowerCase());
  return folderName === undefined ? undefined : join(input.superpowersRoot, folderName);
}

function selectProjects(source: ScapeSource, projectName: string | undefined): ScapeProject[] {
  const allProjects = source.projects();
  if (projectName === undefined) return allProjects;
  const selected = allProjects.filter((project) => project.name.toLowerCase() === projectName.toLowerCase());
  if (selected.length === 0) throw new ScapeImportError({ code: 'UNKNOWN_PROJECT', message: `no Scape project named "${projectName}"` });
  return selected;
}

/** Every playbook id, whatever the run is limited to: a note can mention a playbook of any project. */
export const playbookIdsOf = (source: ScapeSource): string[] =>
  source.projects().flatMap((project) => source.playbooksOf(project.id).map((playbook) => playbook.id));

const emptyPlan = (): ImportPlan => ({ sourceLosses: emptySourceLosses(), playbookArchives: [], nativePlaybooks: [], scapePlaybookIds: [], playbookImport: emptyPlaybookImportTally(), projects: [], notes: [], noteVersions: [], dataStores: [], columns: [], views: [], skippedViewCount: 0, rows: [], history: [], skippedHistoryCount: 0, managers: [], skippedManagerCount: 0, workingStates: [], laws: [], lawsReport: emptyLawsReport(), memories: undefined });

/** The tables of one project a playbook can reach, with their columns: a table refused for its name is never written, so it is none of them. */
function convertibleTablesOf(source: ScapeSource, input: { projectId: string; refusedTableIds: ReadonlySet<string> }): ImportedTables {
  const writtenStores = source.storesOf(input.projectId).filter((store) => !input.refusedTableIds.has(store.id));
  return new Map(writtenStores.map((store) => [store.id, new Set(source.columnsOf(store.id).filter(hasConvertibleColumnType).map((column) => column.id))]));
}

/** A table name is taken per project; like the NOCASE index, only ASCII letters ignore case. */
const tableNameKey = (projectId: string, name: string): string => `${projectId}/${name.replace(/[A-Z]/g, (letter) => letter.toLowerCase())}`;

/**
 * The Scape tables whose insert the unique table name refuses. Stores are walked in the order the writer takes them:
 * a stored table OpenFleet left alone trades its name for the Scape one at its turn when that one is free, else keeps it
 * (and is still imported), and a new table needs a name free at its turn.
 */
function tableIdsRefusedForTheirName(source: ScapeSource, options: PlanOptions): Set<string> {
  const { storedTables, deletedTargetIds } = options;
  const storedById = new Map(storedTables.map((table) => [table.id, table]));
  const takenNames = new Set(storedTables.map((table) => tableNameKey(table.projectId, table.name)));
  const refusedIds = new Set<string>();
  for (const store of source.projects().flatMap((project) => source.storesOf(project.id))) {
    if (deletedTargetIds.table.has(store.id)) continue;
    const scapeName = tableNameKey(store.projectId, store.displayName);
    const stored = storedById.get(store.id);
    if (stored === undefined) {
      if (takenNames.has(scapeName)) refusedIds.add(store.id);
      takenNames.add(scapeName);
    } else if (stored.isUntouched) {
      const storedName = tableNameKey(stored.projectId, stored.name);
      const isRenameRefused = scapeName !== storedName && takenNames.has(scapeName);
      if (isRenameRefused) continue;
      takenNames.delete(storedName);
      takenNames.add(scapeName);
    }
  }
  return refusedIds;
}

/** The items a run over every project brings over, by mention kind. */
function carriedTargetIdsOf(source: ScapeSource, input: { storedPlaybookInputs: StoredPlaybookInputs; refusedTableIds: ReadonlySet<string> }): MentionTargetIds {
  const { storedPlaybookInputs, refusedTableIds } = input;
  const projects = source.projects();
  const tableIds = projects.flatMap((project) => source.storesOf(project.id).map((store) => store.id));
  const convertiblePlaybooks = projects.flatMap((project) =>
    convertiblePlaybooksOf({ playbooks: source.playbooksOf(project.id), tables: convertibleTablesOf(source, { projectId: project.id, refusedTableIds }), storedInputs: storedPlaybookInputs, tally: emptyPlaybookImportTally() }));
  return {
    note: new Set(projects.flatMap((project) => source.notesOf(project.id).map((note) => note.id))),
    table: new Set(tableIds.filter((id) => !refusedTableIds.has(id))),
    playbook: new Set(convertiblePlaybooks.map(({ playbook }) => playbook.id)),
  };
}

/**
 * A mention can point at an item the home holds or a full import carries, so a run limited to one project writes the same bodies as a full one.
 * An item deleted in OpenFleet is never written again, so nothing can point at it.
 */
function importedTargetLookup(source: ScapeSource, options: PlanOptions & { refusedTableIds: ReadonlySet<string> }): (target: MentionTarget) => boolean {
  const carriedTargetIds = carriedTargetIdsOf(source, options);
  const { storedTargetIds, deletedTargetIds } = options;
  return ({ kind, id }) => !deletedTargetIds[kind].has(id) && (carriedTargetIds[kind].has(id) || storedTargetIds[kind].has(id));
}

function planNotes(input: { plan: ImportPlan; source: ScapeSource; project: ScapeProject; isImportedTarget: (target: MentionTarget) => boolean }): void {
  const { plan, source, project, isImportedTarget } = input;
  for (const note of source.notesOf(project.id)) {
    const versions = mapVersions(source.versionsOf(note.id), { isImportedTarget });
    const mapped = mapNote(note, { versionCount: versions.length, isImportedTarget });
    plan.notes.push({ id: note.id, record: mapped.record, extra: { unconvertedContent: mapped.unconvertedContent, currentVersionId: mapped.currentVersion.id } });
    for (const version of versions) {
      plan.noteVersions.push({ id: version.id, record: version.record, extra: { unconvertedContent: version.unconvertedContent } });
    }
    plan.noteVersions.push({ id: mapped.currentVersion.id, record: mapped.currentVersion.record, extra: { unconvertedContent: mapped.unconvertedContent } });
  }
}

function planStoreColumns(plan: ImportPlan, source: ScapeSource, store: { id: string; createdAt: string }): MappedColumn[] {
  const sourceColumns = source.columnsOf(store.id);
  for (const column of sourceColumns.filter((candidate) => !hasConvertibleColumnType(candidate))) {
    plan.sourceLosses.unconvertedColumns.push({ columnId: column.id, columnType: column.columnType, storeId: store.id });
  }
  const { columns, dropped: droppedDisplayColumns } = withValidDisplayColumns(sourceColumns.filter(hasConvertibleColumnType).map(mapColumn));
  for (const column of columns) {
    const { settings } = column;
    const record = {
      store_id: column.storeId,
      display_name: column.displayName,
      column_type: column.columnType,
      column_format: column.format,
      options_json: column.options === null ? null : JSON.stringify(column.options),
      sort_order: column.sortOrder,
      created_at: store.createdAt,
      required: settings.required,
      display_column_id: settings.displayColumnId,
      config_json: settings.configJson,
      display_width: settings.displayWidth,
      wrap_mode: settings.wrapMode,
      wrap_max_lines: settings.wrapMaxLines,
    };
    const droppedDisplayColumn = droppedDisplayColumns.filter((dropped) => dropped.columnId === column.id).map(({ setting }) => setting);
    const droppedSettings = [...column.droppedSettings, ...droppedDisplayColumn];
    const hasUnconvertedPart = column.droppedFormat !== null || droppedSettings.length > 0 || column.droppedOptionColors.length > 0;
    if (column.droppedFormat !== null) plan.sourceLosses.droppedColumnFormats.push({ columnId: column.id, format: column.droppedFormat });
    for (const { field, value } of droppedSettings) plan.sourceLosses.droppedColumnMetadata.push({ columnId: column.id, field, value });
    for (const { optionId, color } of column.droppedOptionColors) plan.sourceLosses.droppedOptionColors.push({ columnId: column.id, optionId, color });
    plan.columns.push({ id: column.id, record, extra: { hasUnconvertedPart } });
  }
  return columns;
}

function planStores(plan: ImportPlan, source: ScapeSource, project: ScapeProject): void {
  for (const store of source.storesOf(project.id)) {
    if (!source.hasStoreTable(store)) plan.sourceLosses.storesWithoutTables.push(store.id);
    const createdAt = scapeNotesDateToIso(store.createdAt);
    plan.dataStores.push({
      id: store.id,
      record: {
        project_id: project.id, display_name: store.displayName, natural_key_column_id: store.naturalKeyColumnId,
        created_at: createdAt, updated_at: scapeNotesDateToIso(store.updatedAt),
      },
      extra: {},
    });
    const columns = planStoreColumns(plan, source, { id: store.id, createdAt });
    const cellColumns = columnsByCellKey(columns);

    for (const view of source.viewsOf(store.id)) {
      const mapped = mapView(view, columns);
      if (mapped === undefined) { plan.skippedViewCount++; continue; }
      if (mapped.hasDroppedFields) plan.sourceLosses.droppedViewFields.push({ viewId: view.id, fields: mapped.droppedFields });
      plan.views.push({ id: view.id, record: mapped.record, extra: { hasDroppedFields: mapped.hasDroppedFields } });
    }
    for (const row of source.rowsOf(store)) {
      const mapped = mapRow(row, cellColumns);
      plan.rows.push({ id: row.id, record: { store_id: store.id, ...mapped.record }, extra: { hasStaleSelectValue: mapped.hasStaleSelectValue, selectedOptions: mapped.selectedOptions } });
    }
    for (const change of source.changesOf(store)) {
      const mapped = mapChange(change, cellColumns);
      if (mapped === undefined) { plan.skippedHistoryCount++; continue; }
      plan.history.push({ id: mapped.id, record: mapped.record, extra: {} });
    }
  }
}

function planPlaybooks(input: { plan: ImportPlan; source: ScapeSource; project: ScapeProject; storedInputs: StoredPlaybookInputs; refusedTableIds: ReadonlySet<string> }): void {
  const { plan, source, project, storedInputs, refusedTableIds } = input;
  const playbooks = source.playbooksOf(project.id);
  const native = planNativePlaybooks({ project, playbooks, tables: convertibleTablesOf(source, { projectId: project.id, refusedTableIds }), storedInputs, tally: plan.playbookImport });
  plan.nativePlaybooks.push(...native);
  plan.scapePlaybookIds.push(...playbooks.map((playbook) => playbook.id));
  plan.playbookImport.triggersNotImported += source.triggerCountOf(project.id);
  const archive = planPlaybookArchive({ project, playbooks, secretNames: source.playbookSecretNames(), nativeIds: new Set(native.map((playbook) => playbook.id)) });
  if (archive !== undefined) plan.playbookArchives.push(archive);
}

export function buildImportPlan(source: ScapeSource, options: PlanOptions): ImportPlan {
  const plan = emptyPlan();
  plan.sourceLosses.orphanDatastoreFiles = source.orphanDatastoreFiles();
  const refusedTableIds = tableIdsRefusedForTheirName(source, options);
  const isImportedTarget = importedTargetLookup(source, { ...options, refusedTableIds });
  for (const project of selectProjects(source, options.projectName)) {
    const docsFolder = resolveDocsFolder({ superpowersRoot: options.superpowersRoot, projectName: project.name });
    plan.projects.push({
      id: project.id,
      record: { name: project.name, docs_folder_path: docsFolder ?? null, created_at: scapeNotesDateToIso(project.createdAt) },
      extra: { projectName: project.name, hasDocsFolder: docsFolder !== undefined },
    });
    planNotes({ plan, source, project, isImportedTarget });
    planStores(plan, source, project);
    planPlaybooks({ plan, source, project, storedInputs: options.storedPlaybookInputs, refusedTableIds });
  }
  const writtenTableIds = plan.dataStores.map((store) => store.id).filter((id) => !refusedTableIds.has(id));
  const availableResources = { noteIds: new Set(plan.notes.map((note) => note.id)), tableIds: new Set(writtenTableIds) };
  const arguses = source.arguses();
  const archivedProjectIds = new Set(options.isArchivingPlaybooks ? plan.playbookArchives.map((archive) => String(archive.record.project_id)) : []);
  const managersPlan = planManagers({ arguses, notes: plan.notes, availableResources, managersRoot: options.managersRoot, archivedProjectIds });
  plan.managers = managersPlan.managers;
  plan.skippedManagerCount = managersPlan.skippedCount;
  const lawsPlan = planLaws({ arguses, managers: plan.managers });
  plan.laws = lawsPlan.laws;
  plan.lawsReport = lawsPlan.report;
  plan.workingStates = planWorkingStates({ stateDir: options.stateDir, stateRoot: options.stateRoot, managers: plan.managers, allManagerNames: arguses.map((argus) => argus.name) });
  if (options.memorySource !== undefined) plan.memories = planMemories({ managers: plan.managers, source: options.memorySource });
  return plan;
}
