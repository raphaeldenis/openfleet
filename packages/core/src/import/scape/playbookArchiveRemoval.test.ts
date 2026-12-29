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

const workDirectories: string[] = [];
afterEach(() => workDirectories.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true })));

function addNoteWithAVersion(db: DatabaseSync, note: { id: string; title: string; body: string }): void {
  db.prepare("INSERT INTO notes (id, project_id, title, body_md, created_at, updated_at) VALUES (?, 'project-1', ?, ?, ?, ?)").run(note.id, note.title, note.body, CREATED_AT, CREATED_AT);
  db.prepare("INSERT INTO note_versions (id, note_id, rev, body_md, author, created_at) VALUES (?, ?, 1, ?, 'import', ?)").run(`${note.id}@rev1`, note.id, note.body, CREATED_AT);
}

function migratedDatabaseWithAnArchive(): string {
  const home = mkdtempSync(join(tmpdir(), 'openfleet-archive-removal-'));
  workDirectories.push(home);
  const databasePath = join(home, 'openfleet.db');
  const db = openDatabase(databasePath);
  db.prepare("INSERT INTO projects (id, name, created_at) VALUES ('project-1', 'Invented', ?)").run(CREATED_AT);
  addNoteWithAVersion(db, { id: 'project-1@scape-playbooks', title: 'Playbooks (ex-Scape)', body: ARCHIVED_MARKER });
  addNoteWithAVersion(db, { id: 'note-kept', title: 'Meeting', body: KEPT_MARKER });
  db.close();
  return databasePath;
}

const bytesOf = (databasePath: string) =>
  [databasePath, `${databasePath}-wal`].filter(existsSync).map((path) => readFileSync(path).toString('latin1')).join('');

describe('the documented removal of a playbook archive', () => {
  it('removes the archive note, its version and its search entry, and keeps the other note', () => {
    const databasePath = migratedDatabaseWithAnArchive();
    const removal = DOCUMENTED_REMOVAL.exec(readFileSync(SHIMS_DOC, 'utf8'))![1]!;
    const db = openDatabase(databasePath);
    db.exec('PRAGMA foreign_keys = OFF');

    db.exec(removal);

    expect(db.prepare('SELECT id FROM notes').all()).toEqual([{ id: 'note-kept' }]);
    expect(db.prepare('SELECT note_id FROM note_versions').all()).toEqual([{ note_id: 'note-kept' }]);
    expect(db.prepare('SELECT note_id FROM note_fts').all()).toEqual([{ note_id: 'note-kept' }]);
    db.close();
    expect(bytesOf(databasePath)).not.toContain(ARCHIVED_MARKER);
    expect(bytesOf(databasePath)).toContain(KEPT_MARKER);
  });
});
