import type { DatabaseSync } from 'node:sqlite';
import { currentVersionIdOf, IMPORT_AUTHOR } from './scapeMappers.js';
import type { ImportPlan } from './scapePlan.js';

/** The revision of each past version of a note the import has stored, by version id. */
function storedRevisionsOf(db: DatabaseSync, noteId: string): Map<string, number> {
  const rows = db
    .prepare('SELECT id, rev FROM note_versions WHERE note_id = ? AND author = ? AND id NOT LIKE ?')
    .all(noteId, IMPORT_AUTHOR, `${noteId}@rev%`) as { id: string; rev: number }[];
  return new Map(rows.map((row) => [row.id, row.rev]));
}

function versionsByNoteId(versions: ImportPlan['noteVersions']): Map<string, ImportPlan['noteVersions']> {
  const grouped = new Map<string, ImportPlan['noteVersions']>();
  for (const version of versions) {
    const noteId = String(version.record.note_id);
    const versionsOfNote = grouped.get(noteId);
    if (versionsOfNote) versionsOfNote.push(version);
    else grouped.set(noteId, [version]);
  }
  return grouped;
}

/**
 * Keeps every stored revision in place: a stored version keeps its own, the others follow the highest one in the
 * order of the plan, and the current body comes last.
 */
export function numberAfterStoredRevisions(db: DatabaseSync, plan: ImportPlan): void {
  const plannedVersionsByNoteId = versionsByNoteId(plan.noteVersions);
  for (const note of plan.notes) {
    const storedRevisions = storedRevisionsOf(db, note.id);
    let highestRevision = Math.max(0, ...storedRevisions.values());
    const plannedVersions = plannedVersionsByNoteId.get(note.id)!;
    const currentVersion = plannedVersions.find((version) => version.id === note.extra.currentVersionId)!;
    for (const pastVersion of plannedVersions.filter((version) => version !== currentVersion)) {
      pastVersion.record.rev = storedRevisions.get(pastVersion.id) ?? ++highestRevision;
    }
    const currentRevision = highestRevision + 1;
    currentVersion.id = currentVersionIdOf(note.id, currentRevision);
    currentVersion.record.rev = currentRevision;
    note.record.rev = currentRevision;
    note.extra.currentVersionId = currentVersion.id;
  }
}
