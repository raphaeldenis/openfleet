import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../../db/database.js';

const SHIMS_DOC = new URL('../../../../../docs/playbook-shims.md', import.meta.url);
const DOCUMENTED_REMOVAL = /sqlite3 <home>\/openfleet\.db "(PRAGMA secure_delete[^"]*)"/;
const ARCHIVED_MARKER = 'inventedarchivedvalue';
const KEPT_MARKER = 'inventedkeptvalue';
const CREATED_AT = '2026-12-01T00:00:00.000Z';

/** Each decoy misses one condition of the removal: the exact id of its own project's archive, or the ledger entry. */
const DECOYS = [
  { id: 'meeting@scape-playbooks', projectId: 'project-1', isInTheLedger: true },
  { id: 'project-1@Scape-Playbooks', projectId: 'project-1', isInTheLedger: true },
  { id: 'PROJECT-1@scape-playbooks', projectId: 'project-1', isInTheLedger: true },
  { id: 'project-2@scape-playbooks', projectId: 'project-2', isInTheLedger: false },
  { id: 'note-kept', projectId: 'project-1', isInTheLedger: false },
];

const workDirectories: string[] = [];
afterEach(() => workDirectories.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true })));

function addNoteWithAVersion(db: DatabaseSync, note: { id: string; projectId: string; body: string; isInTheLedger: boolean }): void {
  db.prepare("INSERT INTO notes (id, project_id, title, body_md, created_at, updated_at) VALUES (?, ?, 'Playbooks (ex-Scape)', ?, ?, ?)").run(note.id, note.projectId, note.body, CREATED_AT, CREATED_AT);
  db.prepare("INSERT INTO note_versions (id, note_id, rev, body_md, author, created_at) VALUES (?, ?, 1, ?, 'import', ?)").run(`${note.id}@rev1`, note.id, note.body, CREATED_AT);
  if (!note.isInTheLedger) return;
  db.prepare("INSERT INTO scape_import_ledger (kind, id, record_hash, imported_at) VALUES ('playbook_archive', ?, ?, ?)").run(note.id, 'a'.repeat(64), CREATED_AT);
}

function migratedDatabaseWithAnArchive(): string {
  const home = mkdtempSync(join(tmpdir(), 'openfleet-archive-removal-'));
  workDirectories.push(home);
  const databasePath = join(home, 'openfleet.db');
  const db = openDatabase(databasePath);
  for (const projectId of ['project-1', 'project-2']) db.prepare('INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)').run(projectId, projectId, CREATED_AT);
  addNoteWithAVersion(db, { id: 'project-1@scape-playbooks', projectId: 'project-1', body: ARCHIVED_MARKER, isInTheLedger: true });
  for (const decoy of DECOYS) addNoteWithAVersion(db, { ...decoy, body: KEPT_MARKER });
  db.close();
  return databasePath;
}

const bytesOf = (databasePath: string) =>
  [databasePath, `${databasePath}-wal`].filter(existsSync).map((path) => readFileSync(path).toString('latin1')).join('');

describe('the documented removal of a playbook archive', () => {
  it('removes only the archive the import wrote, with its version and its search entry', () => {
    const databasePath = migratedDatabaseWithAnArchive();
    const removal = DOCUMENTED_REMOVAL.exec(readFileSync(SHIMS_DOC, 'utf8'))![1]!;
    const db = openDatabase(databasePath);
    db.exec('PRAGMA foreign_keys = OFF');

    db.exec(removal);

    const keptIds = DECOYS.map((decoy) => decoy.id).sort();
    const idsIn = (query: string) => db.prepare(query).all().map((row) => String(row.id)).sort();
    expect(idsIn('SELECT id FROM notes')).toEqual(keptIds);
    expect(idsIn('SELECT note_id AS id FROM note_versions')).toEqual(keptIds);
    expect(idsIn('SELECT note_id AS id FROM note_fts')).toEqual(keptIds);
    db.close();
    expect(bytesOf(databasePath)).not.toContain(ARCHIVED_MARKER);
    expect(bytesOf(databasePath)).toContain(KEPT_MARKER);
  });
});
