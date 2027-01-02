import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderImportReport, type ImportReport } from './importReport.js';
import { importScape } from './importScape.js';
import { addPlaybook, aManualStep, buildPlaybookFixture, withTarget } from './nativePlaybooks.testkit.js';
import { anArgus, writeArguses } from './scapeArguses.testkit.js';
import { BACKLOG_STORE_ID, editScapeDatastore, editScapeNotes, LEXICAL_NOTE_ID, OPENFLEET_PROJECT_ID, renameScapeTable, scapeBacklogTable,STATUS_COLUMN_ID, TITLE_COLUMN_ID } from './scapeFixture.testkit.js';

const LITERAL = 'syntheticValue123';
const NAME_WITH_A_TOKEN = `sync https://tracker.example.test/issues?token=${LITERAL}`;

const everythingWritten = (report: ImportReport) => JSON.stringify(report) + renderImportReport(report);

describe('names written by the import report', () => {
  it.each([
    ['deleted in Scape', "DELETE FROM project_items WHERE id = 'pb-named'; DELETE FROM playbooks WHERE id = 'pb-named'", 'SELECT 1'],
    ['changed in OpenFleet', 'SELECT 1', "UPDATE playbooks SET policy_json = '{}'"],
  ])('masks the name of a playbook left approved and %s', (because, scapeChange, openFleetChange) => {
    const { fixture, options } = buildPlaybookFixture();
    addPlaybook(fixture, { id: 'pb-named', name: NAME_WITH_A_TOKEN, nodes: [aManualStep()] });
    importScape(options);
    withTarget(options.home, (db) => db.exec(`UPDATE playbooks SET approved_digest = 'digest', approved_by = 'human', approved_at = '2026-12-01T00:00:00.000Z';${openFleetChange}`));
    editScapeNotes(fixture, (db) => db.exec(scapeChange));

    const report = importScape(options);

    expect(report.playbooksStillApprovedOrArmed).toEqual([expect.stringContaining(`still approved: ${because}`)]);
    expect(everythingWritten(report)).not.toContain(LITERAL);
  });

  it.each([
    ['a credential', NAME_WITH_A_TOKEN, LITERAL],
    ['Markdown syntax', '**ledger** [x](y)', '**ledger**'],
  ])('keeps %s out of the line of a name kept', (_what, name, raw) => {
    const { fixture, options } = buildPlaybookFixture();
    const renameColumn = (columnId: string, newName: string) => editScapeNotes(fixture, (db) => {
      db.prepare('UPDATE data_store_column SET displayName = ? WHERE id = ?').run(newName, columnId);
    });
    renameScapeTable(fixture, BACKLOG_STORE_ID, `${name} table`);
    renameColumn(TITLE_COLUMN_ID, `${name} title`);
    renameColumn(STATUS_COLUMN_ID, `${name} status`);
    importScape(options);
    renameColumn(STATUS_COLUMN_ID, `${name} title`);

    const report = importScape(options);

    expect(report.keptUnderOldName).toEqual([expect.stringContaining('column "')]);
    expect(everythingWritten(report)).not.toContain(raw);
  });

  it.each([
    ['a credential', NAME_WITH_A_TOKEN, LITERAL],
    ['Markdown syntax', '**ledger** [x](y)', '**ledger**'],
  ])('keeps %s out of the lines of a missing column', (_what, name, raw) => {
    const { fixture, options } = buildPlaybookFixture();
    renameScapeTable(fixture, BACKLOG_STORE_ID, `${name} table`);
    editScapeNotes(fixture, (db) => db.prepare('UPDATE data_store_column SET displayName = ? WHERE id = ?').run(`${name} column`, TITLE_COLUMN_ID));
    importScape(options);
    editScapeNotes(fixture, (db) => db.prepare(`INSERT INTO data_store_column (id, storeID, displayName, columnType, sortOrder) VALUES ('new-column', ?, ?, 'text', 4)`).run(BACKLOG_STORE_ID, `${name} column`));
    editScapeDatastore(fixture, (db) => db.exec(`ALTER TABLE ${scapeBacklogTable} ADD COLUMN col_newcolumn TEXT; UPDATE ${scapeBacklogTable} SET col_newcolumn = 'zorbulax'`));

    const report = importScape(options);

    expect(report.missingColumnLines).toEqual([expect.stringContaining('column "'), expect.stringContaining('table "')]);
    expect(everythingWritten(report)).not.toContain(raw);
  });

  it('masks the names of a manager, a note and a project', () => {
    const { fixture, options } = buildPlaybookFixture();
    editScapeNotes(fixture, (db) => {
      const lexicalWithAnUnknownNode = JSON.stringify({ root: { type: 'root', children: [{ type: 'mystery-node', children: [] }] } });
      db.prepare('UPDATE notes SET title = ?, content = ? WHERE id = ?').run(NAME_WITH_A_TOKEN, lexicalWithAnUnknownNode, LEXICAL_NOTE_ID);
      db.prepare('UPDATE projects SET name = ? WHERE id = ?').run(NAME_WITH_A_TOKEN, OPENFLEET_PROJECT_ID);
    });
    writeArguses(fixture, [anArgus({ name: NAME_WITH_A_TOKEN, model: 'unheard-of' })]);

    const report = importScape({ ...options, managersRoot: join(fixture.workDir, 'managers') });

    expect([report.managerMissions.length, report.managerFindings.length, report.unconvertedNoteVersions.length > 0, report.projectsWithoutDocsFolder.length > 0]).toEqual([1, 1, true, true]);
    expect(everythingWritten(report)).not.toContain(LITERAL);
  });

  it('names no folder when the name it comes from holds a credential', () => {
    const { fixture, options } = buildPlaybookFixture();
    const managersRoot = join(fixture.workDir, 'managers');
    writeArguses(fixture, [anArgus()]);
    importScape({ ...options, managersRoot });
    writeArguses(fixture, [anArgus({ name: NAME_WITH_A_TOKEN })]);

    const report = importScape({ ...options, managersRoot });

    expect(report.managerFindings).toContainEqual(expect.stringContaining('folder kept as Alpha'));
    expect(everythingWritten(report)).not.toContain(LITERAL);
  });
});
