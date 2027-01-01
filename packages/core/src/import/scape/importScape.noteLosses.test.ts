import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { importScape, type ImportScapeOptions } from './importScape.js';
import { addPlaybook, aManualStep, aStep, buildPlaybookFixture, withTarget } from './nativePlaybooks.testkit.js';
import { aGrant, anArgus, writeArguses } from './scapeArguses.testkit.js';
import { BACKLOG_STORE_ID, buildScapeFixture, CCM_PROJECT_ID, createTableInOpenFleet as createTableInHome, editScapeNotes, LEXICAL_NOTE_ID, MARKDOWN_NOTE_ID, OPENFLEET_NOTE_ID, OPENFLEET_PROJECT_ID, renameScapeTable as renameTableInScape, type ScapeFixture } from './scapeFixture.testkit.js';

const UNKNOWN_NOTE_ID = 'N0000099-0000-0000-0000-000000000099';

const mentionOf = (noteId: string, label: string) => ({ type: 'mention', mentionKind: 'note', mentionNoteID: noteId, text: label });
const lexicalDocumentOf = (...inline: object[]) => JSON.stringify({ root: { type: 'root', children: [{ type: 'paragraph', children: inline }] } });

const plainImport = () => {
  const fixture = buildScapeFixture();
  const options = { scapeDir: fixture.scapeDir, home: join(fixture.workDir, 'target'), superpowersRoot: join(fixture.workDir, 'specs') };
  return { fixture, options };
};

function setup({ fixture, options: importOptions }: { fixture: ScapeFixture; options: ImportScapeOptions } = plainImport()) {
  const { home } = importOptions;
  const run = (options: { projectName?: string; dryRun?: boolean } = {}) => importScape({ ...importOptions, ...options });
  const writeMissionNote = (...inline: object[]) => editScapeNotes(fixture, (db) => {
    db.prepare('UPDATE notes SET content = ? WHERE id = ?').run(lexicalDocumentOf(...inline), LEXICAL_NOTE_ID);
  });
  const archiveNote = (noteId: string) => editScapeNotes(fixture, (db) => {
    db.prepare('UPDATE notes SET isArchived = 1 WHERE id = ?').run(noteId);
  });
  const storedMissionBody = () => {
    const db = new DatabaseSync(join(home, 'openfleet.db'), { readOnly: true });
    try {
      return (db.prepare('SELECT body_md AS body FROM notes WHERE id = ?').get(LEXICAL_NOTE_ID) as { body: string }).body;
    } finally {
      db.close();
    }
  };
  const reportText = () => readFileSync(join(home, 'import-report.md'), 'utf8');
  const deleteNoteInOpenFleet = (noteId: string) => {
    const db = new DatabaseSync(join(home, 'openfleet.db'));
    try {
      db.prepare('DELETE FROM notes WHERE id = ?').run(noteId);
    } finally {
      db.close();
    }
  };
  return { run, writeMissionNote, archiveNote, deleteNoteInOpenFleet, storedMissionBody, reportText };
}

describe('a mention in an imported note', () => {
  it('becomes its label and is counted when the target is not imported', () => {
    const context = setup();
    context.writeMissionNote(mentionOf(UNKNOWN_NOTE_ID, 'Secret plan'));

    const report = context.run();

    expect(context.storedMissionBody()).toBe('Secret plan');
    expect(report.unconvertedNodeTypes).toEqual({ 'mention:note-not-imported': 1 });
    expect(report.counts.notes.notConverted).toBe(1);
    expect(context.reportText()).toContain('mention:note-not-imported: 1');
    expect(context.reportText()).not.toContain('Secret plan');
  });

  it('points at a note of another project, even when the run is limited to one project', () => {
    const context = setup();
    context.writeMissionNote(mentionOf(OPENFLEET_NOTE_ID, 'Of note'));

    const report = context.run({ projectName: 'ccm-project' });

    expect(context.storedMissionBody()).toBe(`@note:${OPENFLEET_NOTE_ID}`);
    expect(report.unconvertedNodeTypes).toEqual({});
  });

  it('becomes its label and is counted when the target was deleted in OpenFleet', () => {
    const context = setup();
    context.writeMissionNote(mentionOf(MARKDOWN_NOTE_ID, 'House rules'));
    context.run();
    context.deleteNoteInOpenFleet(MARKDOWN_NOTE_ID);

    const report = context.run();

    expect(context.storedMissionBody()).toBe('House rules');
    expect(report.unconvertedNodeTypes).toEqual({ 'mention:note-not-imported': 1 });
  });

  it('keeps pointing at a note the home holds after Scape archives it', () => {
    const context = setup();
    context.writeMissionNote(mentionOf(MARKDOWN_NOTE_ID, 'House rules'));
    context.run();
    context.archiveNote(MARKDOWN_NOTE_ID);

    const report = context.run();

    expect(context.storedMissionBody()).toBe(`@note:${MARKDOWN_NOTE_ID}`);
    expect(report.unconvertedNodeTypes).toEqual({});
  });
});

describe('a mention of a table or a playbook in an imported note', () => {
  const UNKNOWN_ID = 'X0000099-0000-0000-0000-000000000099';
  const NATIVE_PLAYBOOK_ID = 'P0000001-0000-0000-0000-000000000001';
  const UNCONVERTED_PLAYBOOK_ID = 'P0000002-0000-0000-0000-000000000002';
  const READING_PLAYBOOK_ID = 'P0000003-0000-0000-0000-000000000003';
  const tableMention = (id: string) => ({ type: 'mention', mentionKind: 'dataStore', mentionId: id, text: '@ledger' });
  const playbookMention = (id: string) => ({ type: 'mention', mentionKind: 'playbook', mentionId: id, text: '@verify' });

  function setupWithPlaybooks() {
    const { fixture, options } = buildPlaybookFixture();
    addPlaybook(fixture, { id: NATIVE_PLAYBOOK_ID, nodes: [aManualStep()] });
    addPlaybook(fixture, { id: UNCONVERTED_PLAYBOOK_ID, nodes: [aStep('bash', { command: 'ls' })] });
    const deleteInOpenFleet = (table: 'data_stores' | 'playbooks', id: string) => withTarget(options.home, (db) => {
      db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
    });
    const addScapeTable = (id: string, name: string, projectId = CCM_PROJECT_ID) => editScapeNotes(fixture, (db) => {
      db.prepare('INSERT INTO data_store_meta (id, projectID, displayName, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)').run(id, projectId, name, '2026-09-14 14:00:00.000', '2026-09-14 14:00:00.000');
    });
    const renameTableInOpenFleet = (id: string, name: string) => withTarget(options.home, (db) => {
      db.prepare('UPDATE data_stores SET display_name = ? WHERE id = ?').run(name, id);
    });
    const renameScapeTable = (id: string, name: string) => renameTableInScape(fixture, id, name);
    const createTableInOpenFleet = (name: string) => createTableInHome(options.home, name);
    const addReadingPlaybook = (storeId: string) => addPlaybook(fixture, { id: READING_PLAYBOOK_ID, projectId: CCM_PROJECT_ID, nodes: [aStep('readFromStore', { storeID: storeId })] });
    const grantTableToAManager = (storeId: string) => writeArguses(fixture, [anArgus({ resourceGrants: [aGrant({ resourceType: 'dataStore', resourceId: storeId, access: 'read' })] })]);
    const setUnreadablePlaybookDate = (id: string, dateColumn: string) => editScapeNotes(fixture, (db) => {
      db.prepare(`UPDATE playbooks SET ${dateColumn} = 'yesterday' WHERE id = ?`).run(id);
    });
    return { ...setup({ fixture, options }), deleteInOpenFleet, addScapeTable, renameScapeTable, renameTableInOpenFleet, createTableInOpenFleet, setUnreadablePlaybookDate, addReadingPlaybook, grantTableToAManager };
  }

  const SAME_NAME_STORE_ID = 'S0000009-0000-0000-0000-000000000009';

  it('keeps the label of a table refused because another Scape table has its name', () => {
    const context = setupWithPlaybooks();
    context.addScapeTable(SAME_NAME_STORE_ID, 'BACKLOG');
    // Tables are written in binary name order: BACKLOG takes the name before backlog asks for it.
    context.writeMissionNote(tableMention(BACKLOG_STORE_ID));

    const report = context.run();

    expect(report.counts.dataStores.conflict).toBe(1);
    expect(context.storedMissionBody()).toBe('@ledger');
    expect(report.unconvertedNodeTypes).toEqual({ 'mention:table-not-imported': 1 });
  });

  it('points at a table whose name differs from another only by the case of an accented letter', () => {
    const context = setupWithPlaybooks();
    // É sorts before é: é is the one asking for a name after another took it.
    context.addScapeTable('S0000008-0000-0000-0000-000000000008', 'É');
    context.addScapeTable(SAME_NAME_STORE_ID, 'é');
    context.writeMissionNote(tableMention(SAME_NAME_STORE_ID));

    const report = context.run();

    expect(report.counts.dataStores.conflict).toBe(0);
    expect(context.storedMissionBody()).toBe(`@table:${SAME_NAME_STORE_ID}`);
  });

  it('points at a new table taking the name a stored table gives up for one that sorts before it', () => {
    const context = setupWithPlaybooks();
    context.run();
    context.renameScapeTable(BACKLOG_STORE_ID, 'Archive');
    context.addScapeTable(SAME_NAME_STORE_ID, 'backlog');
    context.writeMissionNote(tableMention(SAME_NAME_STORE_ID));

    const report = context.run();

    expect(report.counts.dataStores.conflict).toBe(0);
    expect(context.storedMissionBody()).toBe(`@table:${SAME_NAME_STORE_ID}`);
    expect(report.unconvertedNodeTypes).toEqual({});
  });

  it('keeps the label of a new table whose name a stored table is renamed to first', () => {
    const context = setupWithPlaybooks();
    context.run();
    context.renameScapeTable(BACKLOG_STORE_ID, 'Ledger');
    context.addScapeTable(SAME_NAME_STORE_ID, 'ledger');
    context.writeMissionNote(tableMention(SAME_NAME_STORE_ID));

    const report = context.run();

    expect(report.counts.dataStores.conflict).toBe(1);
    expect(context.storedMissionBody()).toBe('@ledger');
    expect(report.unconvertedNodeTypes).toEqual({ 'mention:table-not-imported': 1 });
  });

  it('keeps the label of a new table whose name a table edited in OpenFleet does not give up', () => {
    const context = setupWithPlaybooks();
    context.run();
    context.renameTableInOpenFleet(BACKLOG_STORE_ID, 'Backlog');
    context.renameScapeTable(BACKLOG_STORE_ID, 'Archive');
    context.addScapeTable(SAME_NAME_STORE_ID, 'backlog');
    context.writeMissionNote(tableMention(SAME_NAME_STORE_ID));

    const report = context.run();

    expect(report.counts.dataStores.conflict).toBe(2);
    expect(context.storedMissionBody()).toBe('@ledger');
  });

  it('points at a table whose name a table of another project has', () => {
    const context = setupWithPlaybooks();
    context.addScapeTable(SAME_NAME_STORE_ID, 'backlog', OPENFLEET_PROJECT_ID);
    context.writeMissionNote(tableMention(SAME_NAME_STORE_ID), { type: 'text', text: ' ', format: 0 }, tableMention(BACKLOG_STORE_ID));

    const report = context.run();

    expect(report.counts.dataStores.conflict).toBe(0);
    expect(context.storedMissionBody()).toBe(`@table:${SAME_NAME_STORE_ID} @table:${BACKLOG_STORE_ID}`);
  });

  it('points at a table taking the name of a table deleted in OpenFleet', () => {
    const context = setupWithPlaybooks();
    context.run();
    context.deleteInOpenFleet('data_stores', BACKLOG_STORE_ID);
    context.addScapeTable(SAME_NAME_STORE_ID, 'backlog');
    context.writeMissionNote(tableMention(SAME_NAME_STORE_ID));

    const report = context.run();

    expect(report.counts.dataStores).toMatchObject({ written: 1, conflict: 1, deletedInOpenFleet: 1 });
    expect(context.storedMissionBody()).toBe(`@table:${SAME_NAME_STORE_ID}`);
  });

  it('keeps one mention of two tables of the same name, the one written', () => {
    const context = setupWithPlaybooks();
    context.addScapeTable(SAME_NAME_STORE_ID, 'BACKLOG');
    context.writeMissionNote(tableMention(SAME_NAME_STORE_ID), { type: 'text', text: ' ', format: 0 }, tableMention(BACKLOG_STORE_ID));

    const report = context.run();

    expect(context.storedMissionBody()).toBe(`@table:${SAME_NAME_STORE_ID} @ledger`);
    expect(report.unconvertedNodeTypes).toEqual({ 'mention:table-not-imported': 1 });
  });

  it('keeps the label of a table refused because a table made in OpenFleet has its name', () => {
    const context = setupWithPlaybooks();
    context.run();
    context.createTableInOpenFleet('Ledger');
    context.addScapeTable(SAME_NAME_STORE_ID, 'ledger');
    context.writeMissionNote(tableMention(SAME_NAME_STORE_ID));

    const report = context.run();

    expect(report.counts.dataStores.conflict).toBe(1);
    expect(context.storedMissionBody()).toBe('@ledger');
    expect(report.unconvertedNodeTypes).toEqual({ 'mention:table-not-imported': 1 });
  });

  it('keeps the label of a new table whose name a stored table keeps because its Scape rename is taken', () => {
    const context = setupWithPlaybooks();
    context.run();
    context.createTableInOpenFleet('Ledger');
    // Ledger sorts before backlog: the renamed table is walked first.
    context.renameScapeTable(BACKLOG_STORE_ID, 'Ledger');
    context.addScapeTable(SAME_NAME_STORE_ID, 'backlog');
    context.writeMissionNote(tableMention(SAME_NAME_STORE_ID));

    const report = context.run();

    expect(report.counts.dataStores.conflict).toBe(2);
    expect(context.storedMissionBody()).toBe('@ledger');
    expect(report.unconvertedNodeTypes).toEqual({ 'mention:table-not-imported': 1 });
  });

  function keepTheOldNameOfTheBacklog(context: ReturnType<typeof setupWithPlaybooks>) {
    context.run();
    context.createTableInOpenFleet('Ledger');
    context.renameScapeTable(BACKLOG_STORE_ID, 'Ledger');
  }

  it('converts a playbook reading a table that keeps its old name', () => {
    const context = setupWithPlaybooks();
    keepTheOldNameOfTheBacklog(context);
    context.addReadingPlaybook(BACKLOG_STORE_ID);

    const report = context.run();

    expect(report.playbookImport.notConvertedBecause).not.toHaveProperty('table not imported');
    expect(report.counts.nativePlaybooks.written).toBe(1);
  });

  it('grants a manager a table that keeps its old name', () => {
    const context = setupWithPlaybooks();
    keepTheOldNameOfTheBacklog(context);
    context.grantTableToAManager(BACKLOG_STORE_ID);

    const report = context.run();

    expect(report.counts.managers).toMatchObject({ written: 1, notConverted: 0 });
  });

  it.each(['createdAt', 'updatedAt'])('runs one project although a playbook of another has an unreadable %s', (dateColumn) => {
    const context = setupWithPlaybooks();
    context.setUnreadablePlaybookDate(NATIVE_PLAYBOOK_ID, dateColumn);
    context.writeMissionNote(playbookMention(NATIVE_PLAYBOOK_ID));

    context.run({ projectName: 'ccm-project' });

    expect(context.storedMissionBody()).toBe(`@playbook:${NATIVE_PLAYBOOK_ID}`);
  });

  it('points at a table and at a playbook of another project that the import carries', () => {
    const context = setupWithPlaybooks();
    context.writeMissionNote(tableMention(BACKLOG_STORE_ID), { type: 'text', text: ' ', format: 0 }, playbookMention(NATIVE_PLAYBOOK_ID));

    const report = context.run({ projectName: 'ccm-project' });

    expect(context.storedMissionBody()).toBe(`@table:${BACKLOG_STORE_ID} @playbook:${NATIVE_PLAYBOOK_ID}`);
    expect(report.unconvertedNodeTypes).toEqual({});
  });

  it.each([
    ['an unknown table', tableMention(UNKNOWN_ID), '@ledger', 'mention:table-not-imported'],
    ['a playbook with no native form', playbookMention(UNCONVERTED_PLAYBOOK_ID), '@verify', 'mention:playbook-not-imported'],
  ])('keeps the label of %s and counts it', (_target, node, label, loss) => {
    const context = setupWithPlaybooks();
    context.writeMissionNote(node);

    const report = context.run();

    expect(context.storedMissionBody()).toBe(label);
    expect(report.unconvertedNodeTypes).toEqual({ [loss]: 1 });
  });

  it.each([
    ['table', 'data_stores', tableMention(BACKLOG_STORE_ID), '@ledger'],
    ['playbook', 'playbooks', playbookMention(NATIVE_PLAYBOOK_ID), '@verify'],
  ] as const)('keeps the label of a %s deleted in OpenFleet', (_kind, table, node, label) => {
    const context = setupWithPlaybooks();
    context.writeMissionNote(node);
    context.run();
    context.deleteInOpenFleet(table, node.mentionId);

    context.run();

    expect(context.storedMissionBody()).toBe(label);
  });
});

it('counts each kind of silent loss once per note, without the note text', () => {
  const context = setup();
  context.writeMissionNote(
    { type: 'text', text: 'crimson words', format: 0, style: 'color: #dc143c;' },
    { type: 'text', text: ' more crimson', format: 0, style: 'color: #dc143c;' },
  );

  const report = context.run();

  expect(report.unconvertedNodeTypes).toEqual({ 'text-style': 1 });
  expect(context.reportText()).toContain('## Lexical content not converted');
  expect(context.reportText()).not.toContain('crimson');
  expect(context.reportText()).not.toContain('#dc143c');
});
