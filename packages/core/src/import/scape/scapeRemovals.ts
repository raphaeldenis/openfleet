import type { ImportReport } from './importReport.js';
import { ENTITY_OF_LEDGER_KIND, LEDGER_KINDS, type ImportLedger, type LedgerKind } from './scapeLedger.js';
import { playbookArchiveVersionIdOf } from './playbookArchive.js';
import { noteIdOfCurrentVersion } from './scapeMappers.js';
import { memoryFileIdOf } from './scapeMemories.js';
import type { ImportPlan } from './scapePlan.js';

function plannedIdsByKind(plan: ImportPlan): Record<LedgerKind, Set<string>> {
  const ids = (records: { id: string }[]) => new Set(records.map((record) => record.id));
  return {
    project: ids(plan.projects),
    note: ids(plan.notes),
    note_version: new Set([...plan.noteVersions.map((version) => version.id), ...plan.playbookArchives.map((archive) => playbookArchiveVersionIdOf(archive.id))]),
    playbook_archive: ids(plan.playbookArchives),
    // A playbook still in Scape is not removed, even when it has no native form any more.
    playbook: new Set(plan.scapePlaybookIds),
    data_store: ids(plan.dataStores),
    column: ids(plan.columns),
    view: ids(plan.views),
    row: ids(plan.rows),
    history: ids(plan.history),
    manager: ids(plan.managers),
    working_state: new Set(plan.workingStates.map((state) => state.managerId)),
    memory_file: new Set((plan.memories ?? []).flatMap((memory) => memory.files.map((file) => memoryFileIdOf({ managerId: memory.managerId, fileName: file.name })))),
    law: new Set(plan.laws.map((law) => law.key)),
  };
}

/** The current-body row of a note still planned is the import's own, not a Scape record: its id changing is no removal. */
const isCurrentVersionOfAPlannedNote = (versionId: string, plannedNoteIds: Set<string>) => plannedNoteIds.has(noteIdOfCurrentVersion(versionId) ?? '');

/** Counts what the last import wrote and the plan no longer holds. Nothing is deleted, and the ledger keeps the entries, so each run reports them again. */
export function reportRemovedInScape(input: { ledger: ImportLedger; plan: ImportPlan; report: ImportReport }): void {
  const plannedIds = plannedIdsByKind(input.plan);
  const isMemoryOutOfThisRun = input.plan.memories === undefined;
  for (const kind of LEDGER_KINDS) {
    if (kind === 'memory_file' && isMemoryOutOfThisRun) continue;
    const unplannedIds = input.ledger.idsOf(kind).filter((id) => !plannedIds[kind].has(id));
    const removedIds = kind === 'note_version' ? unplannedIds.filter((id) => !isCurrentVersionOfAPlannedNote(id, plannedIds.note)) : unplannedIds;
    input.report.counts[ENTITY_OF_LEDGER_KIND[kind]].removedInScape += removedIds.length;
  }
}
