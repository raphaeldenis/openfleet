import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { importScape } from './importScape.js';
import { addPlaybook, aManualStep, aStep, buildPlaybookFixture, withTarget } from './nativePlaybooks.testkit.js';
import { BACKLOG_STORE_ID, buildScapeFixture, editScapeNotes, LEXICAL_NOTE_ID,MARKDOWN_NOTE_ID, OPENFLEET_NOTE_ID } from './scapeFixture.testkit.js';

const UNKNOWN_NOTE_ID = 'N0000099-0000-0000-0000-000000000099';

const mentionOf = (noteId: string, label: string) => ({ type: 'mention', mentionKind: 'note', mentionNoteID: noteId, text: label });
const lexicalDocumentOf = (...inline: object[]) => JSON.stringify({ root: { type: 'root', children: [{ type: 'paragraph', children: inline }] } });

function setup() {
  const fixture = buildScapeFixture();
  const home = join(fixture.workDir, 'target');
  const run = (options: { projectName?: string; dryRun?: boolean } = {}) =>
    importScape({ scapeDir: fixture.scapeDir, home, superpowersRoot: join(fixture.workDir, 'specs'), ...options });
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
  const tableMention = (id: string) => ({ type: 'mention', mentionKind: 'dataStore', mentionId: id, text: '@ledger' });
  const playbookMention = (id: string) => ({ type: 'mention', mentionKind: 'playbook', mentionId: id, text: '@verify' });

  function setupWithPlaybooks() {
    const { fixture, options } = buildPlaybookFixture();
    addPlaybook(fixture, { id: NATIVE_PLAYBOOK_ID, nodes: [aManualStep()] });
    addPlaybook(fixture, { id: UNCONVERTED_PLAYBOOK_ID, nodes: [aStep('bash', { command: 'ls' })] });
    const writeMissionNote = (...inline: object[]) => editScapeNotes(fixture, (db) => {
      db.prepare('UPDATE notes SET content = ? WHERE id = ?').run(lexicalDocumentOf(...inline), LEXICAL_NOTE_ID);
    });
    const run = (extra: { projectName?: string } = {}) => importScape({ ...options, ...extra });
    const storedMissionBody = () => withTarget(options.home, (db) => (db.prepare('SELECT body_md AS body FROM notes WHERE id = ?').get(LEXICAL_NOTE_ID) as { body: string }).body);
    const deleteInOpenFleet = (table: 'data_stores' | 'playbooks', id: string) => withTarget(options.home, (db) => {
      db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
    });
    return { writeMissionNote, run, storedMissionBody, deleteInOpenFleet };
  }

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
