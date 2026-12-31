import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { importScape } from './importScape.js';
import { buildScapeFixture, editScapeNotes, MARKDOWN_NOTE_ID, type ScapeFixture } from './scapeFixture.testkit.js';

// The fixture's House rules note holds ver-a then ver-b, dated in Apple seconds (2026-09-14 in UTC).
const TEXT_DATE_BEFORE_EVERY_VERSION = '2026-01-01 00:00:00.000';
const TEXT_DATE_AFTER_EVERY_VERSION = '2026-12-01 00:00:00.000';
const APPLE_SECONDS_AFTER_EVERY_VERSION = 811_089_680;

describe('importScape numbering the versions of a note', () => {
  let fixture: ScapeFixture;
  let home: string;

  const runImport = () => importScape({ scapeDir: fixture.scapeDir, home, superpowersRoot: join(fixture.workDir, 'superpowers'), scratchRoot: fixture.workDir });
  const addScapeVersion = (version: { id: string; createdAt: string | number }) =>
    editScapeNotes(fixture, (db) =>
      db.prepare(`INSERT INTO note_versions (id, noteID, title, content, contentFormat, createdAt, source) VALUES (?, ?, 'House rules', '# Another', 'markdown', ?, 'user')`)
        .run(version.id, MARKDOWN_NOTE_ID, version.createdAt));
  const dropScapeVersion = (id: string) => editScapeNotes(fixture, (db) => db.prepare('DELETE FROM note_versions WHERE id = ?').run(id));
  const importedVersions = () => {
    const db = new DatabaseSync(join(home, 'openfleet.db'));
    try {
      const rows = db.prepare('SELECT id, rev FROM note_versions WHERE note_id = ? ORDER BY rev').all(MARKDOWN_NOTE_ID);
      return rows.map((row) => `${String(row.rev)}:${String(row.id).replace(MARKDOWN_NOTE_ID, 'current')}`);
    } finally {
      db.close();
    }
  };

  beforeEach(() => {
    fixture = buildScapeFixture();
    home = join(fixture.workDir, 'of-home');
    mkdirSync(join(fixture.workDir, 'superpowers', 'openfleet'), { recursive: true });
  });

  it('numbers a first import in time order when the dates are stored in different formats', () => {
    addScapeVersion({ id: 'ver-text', createdAt: TEXT_DATE_BEFORE_EVERY_VERSION });

    runImport();

    expect(importedVersions()).toEqual(['1:ver-text', '2:ver-a', '3:ver-b', '4:current@rev4']);
  });

  it('numbers a version added between two imports after the imported ones', () => {
    addScapeVersion({ id: 'ver-text', createdAt: TEXT_DATE_AFTER_EVERY_VERSION });
    runImport();
    addScapeVersion({ id: 'ver-new', createdAt: APPLE_SECONDS_AFTER_EVERY_VERSION });

    runImport();

    expect(importedVersions()).toEqual(['1:ver-a', '2:ver-b', '3:ver-text', '4:ver-new', '5:current@rev5']);
  });

  it('keeps the revisions of imported versions whose dates change order', () => {
    runImport();
    editScapeNotes(fixture, (db) => db.prepare(`UPDATE note_versions SET createdAt = ? WHERE id = 'ver-a'`).run(TEXT_DATE_AFTER_EVERY_VERSION));

    const report = runImport();

    expect(importedVersions()).toEqual(['1:ver-a', '2:ver-b', '3:current@rev3']);
    expect(report.counts.noteVersions.written).toBe(0);
  });

  it('keeps a version Scape drops and reports it as removed', () => {
    runImport();
    dropScapeVersion('ver-a');

    const report = runImport();

    expect(importedVersions()).toEqual(['1:ver-a', '2:ver-b', '3:current@rev3']);
    expect(report.counts.noteVersions.removedInScape).toBe(1);
  });

  it('does not report the current body of a note left in conflict as removed', () => {
    runImport();
    const db = new DatabaseSync(join(home, 'openfleet.db'));
    db.prepare(`UPDATE notes SET body_md = 'mine', rev = rev + 1 WHERE id = ?`).run(MARKDOWN_NOTE_ID);
    db.close();
    dropScapeVersion('ver-a');
    addScapeVersion({ id: 'ver-new', createdAt: APPLE_SECONDS_AFTER_EVERY_VERSION });

    const report = runImport();

    expect(report.counts.notes.conflict).toBe(1);
    expect(report.counts.noteVersions.removedInScape).toBe(1);
  });

  it('numbers a new version after the highest revision when Scape drops an older one', () => {
    runImport();
    dropScapeVersion('ver-a');
    addScapeVersion({ id: 'ver-new', createdAt: APPLE_SECONDS_AFTER_EVERY_VERSION });

    const report = runImport();

    expect(importedVersions()).toEqual(['1:ver-a', '2:ver-b', '3:ver-new', '4:current@rev4']);
    expect(report.counts.noteVersions.removedInScape).toBe(1);
  });
});
