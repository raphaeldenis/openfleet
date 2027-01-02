import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DataStoreRepository } from '../../stores/dataStoreRepository.js';
import { DataStoreService } from '../../stores/dataStoreService.js';
import { importScape } from './importScape.js';
import {
  BACKLOG_ROW_ID, BACKLOG_STORE_ID, buildScapeFixture, CCM_PROJECT_ID, createTableInOpenFleet, editScapeDatastore, editScapeNotes, KANBAN_VIEW_ID, LEXICAL_NOTE_ID, LOG_STORE_ID, MARKDOWN_NOTE_ID,
  OPENFLEET_PROJECT_ID, PRIORITY_COLUMN_ID, renameScapeTable, scapeBacklogTable, scapeTitleCellKey, STATUS_COLUMN_ID, TITLE_COLUMN_ID, type ScapeFixture,
} from './scapeFixture.testkit.js';

const OPENFLEET_EDIT_TIME = '2030-01-01T00:00:00.000Z';
const sha256OfFile = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

describe('importScape on a home that already holds an import', () => {
  let fixture: ScapeFixture;
  let home: string;
  let superpowersRoot: string;
  const openConnections: DatabaseSync[] = [];

  const closeOpenConnections = () => openConnections.splice(0).forEach((db) => db.close());
  let scratchRoot: string;
  const run = (overrides: Partial<Parameters<typeof importScape>[0]> = {}) => {
    closeOpenConnections();
    return importScape({ scapeDir: fixture.scapeDir, home, superpowersRoot, scratchRoot, ...overrides });
  };
  const leftInScratchRoot = () => readdirSync(scratchRoot);
  const openTarget = () => {
    const db = new DatabaseSync(join(home, 'openfleet.db'));
    openConnections.push(db);
    return db;
  };
  const rowOf = <T>(sql: string, ...params: string[]) => openTarget().prepare(sql).get(...params) as T;
  const editTarget = (sql: string, ...params: (string | number)[]) => {
    closeOpenConnections();
    const db = new DatabaseSync(join(home, 'openfleet.db'));
    try {
      db.prepare(sql).run(...params);
    } finally {
      db.close();
    }
  };

  beforeEach(() => {
    fixture = buildScapeFixture();
    home = join(fixture.workDir, 'of-home');
    superpowersRoot = join(fixture.workDir, 'superpowers');
    scratchRoot = join(fixture.workDir, 'scratch');
    mkdirSync(join(superpowersRoot, 'openfleet'), { recursive: true });
    mkdirSync(scratchRoot);
  });

  afterEach(closeOpenConnections);

  describe('notes', () => {
    const changeMarkdownNoteInScape = () => editScapeNotes(fixture, (db) => db.prepare(`UPDATE notes SET content = '# Rules changed in Scape' WHERE id = ?`).run(MARKDOWN_NOTE_ID));

    it('never lowers the rev of a note OpenFleet moved forward, and counts the note as a conflict', () => {
      run();
      editTarget('UPDATE notes SET rev = 9 WHERE id = ?', MARKDOWN_NOTE_ID);
      changeMarkdownNoteInScape();

      const report = run();

      const note = rowOf<{ rev: number; body_md: string }>('SELECT rev, body_md FROM notes WHERE id = ?', MARKDOWN_NOTE_ID);
      expect(note).toEqual({ rev: 9, body_md: '# Rules\n\nbe kind' });
      expect(report.counts.notes).toMatchObject({ conflict: 1, updated: 0 });
    });

    it('leaves a note alone when one of its versions was written by someone else than the importer', () => {
      run();
      editTarget(`INSERT INTO note_versions (id, note_id, rev, body_md, author, created_at) VALUES ('edit-1', ?, 4, 'edited', 'human', ?)`, MARKDOWN_NOTE_ID, OPENFLEET_EDIT_TIME);
      changeMarkdownNoteInScape();

      const report = run();

      const note = rowOf<{ body_md: string }>('SELECT body_md FROM notes WHERE id = ?', MARKDOWN_NOTE_ID);
      const versionCount = rowOf<{ n: number }>('SELECT count(*) AS n FROM note_versions WHERE note_id = ?', MARKDOWN_NOTE_ID).n;
      expect(note.body_md).toBe('# Rules\n\nbe kind');
      expect(versionCount).toBe(4);
      expect(report.counts.notes.conflict).toBe(1);
      expect(report.counts.noteVersions.conflict).toBe(3);
    });

    it('updates a note changed only in Scape and replaces the stale current version by the new one', () => {
      run();
      changeMarkdownNoteInScape();
      editScapeNotes(fixture, (db) =>
        db.prepare(`INSERT INTO note_versions (id, noteID, title, content, contentFormat, createdAt, source) VALUES ('ver-c', ?, 'House rules', '# Rules v3', 'markdown', 811089680, 'user')`).run(MARKDOWN_NOTE_ID));

      const report = run();

      const note = rowOf<{ rev: number; body_md: string }>('SELECT rev, body_md FROM notes WHERE id = ?', MARKDOWN_NOTE_ID);
      const versionIds = openTarget().prepare('SELECT id FROM note_versions WHERE note_id = ? ORDER BY rev').all(MARKDOWN_NOTE_ID).map((v) => (v as { id: string }).id);
      expect(note).toEqual({ rev: 4, body_md: '# Rules changed in Scape' });
      expect(versionIds).toEqual(['ver-a', 'ver-b', 'ver-c', `${MARKDOWN_NOTE_ID}@rev4`]);
      expect(report.counts.notes).toMatchObject({ updated: 1, conflict: 0 });
    });
  });

  describe('rows', () => {
    const renameBacklogRowInScape = () =>
      editScapeDatastore(fixture, (db) => db.prepare(`UPDATE ${scapeBacklogTable} SET ${scapeTitleCellKey} = 'renamed in Scape', row_updated_at = row_updated_at + 1000 WHERE row_id = ?`).run(BACKLOG_ROW_ID));
    const titleOfBacklogRow = () => JSON.parse(rowOf<{ data_json: string }>('SELECT data_json FROM ds_rows WHERE id = ?', BACKLOG_ROW_ID).data_json)[TITLE_COLUMN_ID];

    it('keeps a row edited in OpenFleet after the Scape version and counts a conflict', () => {
      run();
      editTarget('UPDATE ds_rows SET data_json = ?, updated_at = ? WHERE id = ?', JSON.stringify({ [TITLE_COLUMN_ID]: 'edited in OpenFleet' }), OPENFLEET_EDIT_TIME, BACKLOG_ROW_ID);
      renameBacklogRowInScape();

      const report = run();

      expect(titleOfBacklogRow()).toBe('edited in OpenFleet');
      expect(report.counts.rows).toMatchObject({ conflict: 1, updated: 0 });
    });

    it('keeps a row that has a history entry written by someone else than the importer', () => {
      run();
      editTarget(
        `INSERT INTO ds_row_history (id, store_id, row_id, actor_kind, actor_label, change_json, created_at) VALUES ('h-of', ?, ?, 'human', 'raphael', '{}', ?)`,
        BACKLOG_STORE_ID, BACKLOG_ROW_ID, OPENFLEET_EDIT_TIME,
      );
      renameBacklogRowInScape();

      const report = run();

      expect(titleOfBacklogRow()).toBe('first task');
      expect(report.counts.rows.conflict).toBe(1);
    });

    it('does not bring back a row deleted in OpenFleet', () => {
      run();
      editTarget('DELETE FROM ds_rows WHERE id = ?', BACKLOG_ROW_ID);
      editTarget(
        `INSERT INTO ds_row_history (id, store_id, row_id, actor_kind, actor_label, change_json, created_at) VALUES ('h-del', ?, ?, 'agent', 'claude', '{"kind":"delete"}', ?)`,
        BACKLOG_STORE_ID, BACKLOG_ROW_ID, OPENFLEET_EDIT_TIME,
      );

      const report = run();

      expect(rowOf<{ n: number }>('SELECT count(*) AS n FROM ds_rows WHERE id = ?', BACKLOG_ROW_ID).n).toBe(0);
      expect(report.counts.rows).toMatchObject({ conflict: 1, written: 0 });
    });
  });

  describe('projects, stores, columns and views', () => {
    it('keeps what OpenFleet changed and counts each as a conflict', () => {
      run();
      editTarget(`UPDATE projects SET docs_folder_path = '/custom/docs' WHERE id = ?`, OPENFLEET_PROJECT_ID);
      editTarget(`UPDATE projects SET name = 'Renamed' WHERE id = ?`, CCM_PROJECT_ID);
      editTarget(`UPDATE data_stores SET display_name = 'Renamed store', updated_at = ? WHERE id = ?`, OPENFLEET_EDIT_TIME, BACKLOG_STORE_ID);
      editTarget(`UPDATE ds_views SET config_json = '{}' WHERE id = ?`, KANBAN_VIEW_ID);
      editTarget(`UPDATE ds_columns SET display_name = 'renamed column' WHERE id = ?`, STATUS_COLUMN_ID);

      const report = run();

      expect(rowOf<{ docs_folder_path: string }>('SELECT docs_folder_path FROM projects WHERE id = ?', OPENFLEET_PROJECT_ID).docs_folder_path).toBe('/custom/docs');
      expect(rowOf<{ name: string }>('SELECT name FROM projects WHERE id = ?', CCM_PROJECT_ID).name).toBe('Renamed');
      expect(rowOf<{ display_name: string }>('SELECT display_name FROM data_stores WHERE id = ?', BACKLOG_STORE_ID).display_name).toBe('Renamed store');
      expect(rowOf<{ config_json: string }>('SELECT config_json FROM ds_views WHERE id = ?', KANBAN_VIEW_ID).config_json).toBe('{}');
      expect(rowOf<{ display_name: string }>('SELECT display_name FROM ds_columns WHERE id = ?', STATUS_COLUMN_ID).display_name).toBe('renamed column');
      expect(report.counts).toMatchObject({
        projects: { conflict: 1, updated: 0 }, dataStores: { conflict: 1 }, views: { conflict: 1 }, columns: { conflict: 1 },
      });
    });
  });

  describe('a Scape rename to a name already taken', () => {
    const tableNameOf = (storeId: string) => rowOf<{ display_name: string }>('SELECT display_name FROM data_stores WHERE id = ?', storeId).display_name;

    it('keeps the old name of a table renamed to one made in OpenFleet, counts a conflict and writes the rest', () => {
      run();
      createTableInOpenFleet(home, 'Ledger');
      renameScapeTable(fixture, BACKLOG_STORE_ID, 'Ledger');
      editScapeDatastore(fixture, (db) => db.prepare(`UPDATE ${scapeBacklogTable} SET ${scapeTitleCellKey} = 'renamed in Scape', row_updated_at = row_updated_at + 1000 WHERE row_id = ?`).run(BACKLOG_ROW_ID));

      const report = run();

      expect(report.counts.dataStores).toMatchObject({ conflict: 1, updated: 0 });
      expect(tableNameOf(BACKLOG_STORE_ID)).toBe('backlog');
      expect(tableNameOf('made-in-openfleet')).toBe('Ledger');
      expect(JSON.parse(rowOf<{ data_json: string }>('SELECT data_json FROM ds_rows WHERE id = ?', BACKLOG_ROW_ID).data_json)[TITLE_COLUMN_ID]).toBe('renamed in Scape');
    });

    const swapTableNames = () => {
      renameScapeTable(fixture, BACKLOG_STORE_ID, 'log');
      renameScapeTable(fixture, LOG_STORE_ID, 'backlog');
    };
    const reportText = (report: ReturnType<typeof run>) => readFileSync(report.reportPath!, 'utf8');

    it('keeps both old names when two tables swap their names', () => {
      run();
      swapTableNames();

      const report = run();

      expect(report.counts.dataStores).toMatchObject({ conflict: 2, updated: 0 });
      expect([tableNameOf(BACKLOG_STORE_ID), tableNameOf(LOG_STORE_ID)]).toEqual(['backlog', 'log']);
    });

    it('names each table kept under its old name in the report and says how to get out', () => {
      run();
      swapTableNames();

      const text = reportText(run());

      expect(text).toContain('table "backlog" — Scape names it "log"');
      expect(text).toContain('table "log" — Scape names it "backlog"');
      expect(text).toContain('give it in Scape a name nothing in the project holds, then re-import');
      expect(text).toContain('give both provisional names, re-import, give them their final names, re-import');
    });

    it('applies the swapped names once Scape passes through provisional ones', () => {
      run();
      swapTableNames();
      run();
      renameScapeTable(fixture, BACKLOG_STORE_ID, 'backlog-provisional');
      renameScapeTable(fixture, LOG_STORE_ID, 'log-provisional');
      run();
      swapTableNames();

      const report = run();

      expect(report.counts.dataStores).toMatchObject({ conflict: 0, updated: 2 });
      expect([tableNameOf(BACKLOG_STORE_ID), tableNameOf(LOG_STORE_ID)]).toEqual(['log', 'backlog']);
      expect(reportText(report)).not.toContain('Scape names it');
    });

    it('asks to run the import again for a name freed later in the same run, which then applies it', () => {
      run();
      renameScapeTable(fixture, LOG_STORE_ID, 'log-archive');
      renameScapeTable(fixture, BACKLOG_STORE_ID, 'log');

      const first = run();

      expect(reportText(first).split('\n')).toContain(
        '- table "backlog" — Scape names it "log", which was still taken when the import reached it: re-import first; if this line comes back, give it in Scape a name nothing in the project holds, then re-import',
      );

      const second = run();

      expect(second.counts.dataStores).toMatchObject({ conflict: 0, updated: 1 });
      expect([tableNameOf(BACKLOG_STORE_ID), tableNameOf(LOG_STORE_ID)]).toEqual(['log', 'log-archive']);
      expect(second.keptUnderOldName).toEqual([]);
    });

    it('applies a change of case only, with no line in the report', () => {
      run();
      renameScapeTable(fixture, BACKLOG_STORE_ID, 'Backlog');

      const report = run();

      expect(report.counts.dataStores).toMatchObject({ conflict: 0, updated: 1 });
      expect(tableNameOf(BACKLOG_STORE_ID)).toBe('Backlog');
      expect(report.keptUnderOldName).toEqual([]);
    });

    it('writes nothing of a record whose new name is taken', () => {
      run();
      editScapeNotes(fixture, (db) => db.prepare(`UPDATE data_store_meta SET displayName = 'log', naturalKeyColumnID = ? WHERE id = ?`).run(TITLE_COLUMN_ID, BACKLOG_STORE_ID));

      const report = run();

      expect(report.counts.dataStores).toMatchObject({ conflict: 1, updated: 0 });
      expect(rowOf('SELECT display_name, natural_key_column_id FROM data_stores WHERE id = ?', BACKLOG_STORE_ID)).toEqual({ display_name: 'backlog', natural_key_column_id: null });
    });

    it('keeps the old name of a column renamed to one its table holds', () => {
      run();
      editScapeNotes(fixture, (db) => db.prepare(`UPDATE data_store_column SET displayName = 'title' WHERE id = ?`).run(STATUS_COLUMN_ID));

      const report = run();

      expect(report.counts.columns).toMatchObject({ conflict: 1, updated: 0 });
      expect(rowOf<{ display_name: string }>('SELECT display_name FROM ds_columns WHERE id = ?', STATUS_COLUMN_ID).display_name).toBe('status');
      expect(reportText(report)).toContain('column "status" of table "backlog" — Scape names it "title"');
    });

    it('keeps the old name of a view renamed to one its table holds', () => {
      editScapeNotes(fixture, (db) => db.prepare(`INSERT INTO data_store_view (id, storeID, name, viewType, sortOrder, config, createdAt, updatedAt) VALUES ('view-grid', ?, 'Grid', 'grid', 1, '{}', '2026-09-14 14:00:00.000', '2026-09-14 14:00:00.000')`).run(BACKLOG_STORE_ID));
      run();
      editScapeNotes(fixture, (db) => db.prepare(`UPDATE data_store_view SET name = 'Grid' WHERE id = ?`).run(KANBAN_VIEW_ID));

      const report = run();

      expect(report.counts.views).toMatchObject({ conflict: 1, updated: 0 });
      expect(rowOf<{ display_name: string }>('SELECT display_name FROM ds_views WHERE id = ?', KANBAN_VIEW_ID).display_name).toBe('Kanban');
      expect(reportText(report)).toContain('view "Kanban" of table "backlog" — Scape names it "Grid"');
    });
  });

  describe('a column missing from OpenFleet', () => {
    const reportLines = (report: ReturnType<typeof run>) => readFileSync(report.reportPath!, 'utf8').split('\n');

    const addStatusColumnUnderTheFreedName = () => {
      editScapeNotes(fixture, (db) => {
        db.prepare(`UPDATE data_store_column SET displayName = 'title' WHERE id = ?`).run(STATUS_COLUMN_ID);
        db.prepare(`INSERT INTO data_store_column (id, storeID, displayName, columnType, sortOrder) VALUES ('new-status', ?, 'status', 'text', 4)`).run(BACKLOG_STORE_ID);
      });
      editScapeDatastore(fixture, (db) => {
        db.exec(`ALTER TABLE ${scapeBacklogTable} ADD COLUMN col_newstatus TEXT`);
        db.prepare(`UPDATE ${scapeBacklogTable} SET ${scapeTitleCellKey} = 'renamed in Scape', row_updated_at = row_updated_at + 1000 WHERE row_id = ?`).run(BACKLOG_ROW_ID);
      });
    };

    const NEW_COLUMN_LINE = 'column "status" of table "backlog" — not imported: name taken. Re-import once; if still listed, rename it in Scape to a name free among this table\'s OpenFleet columns, case ignored, then re-import';
    const ROWS_LINE = 'table "backlog" — rows new or changed in Scape are not written while a column of the table is missing from OpenFleet';

    it('names the new column that is not imported, its table and the reason', () => {
      run();
      addStatusColumnUnderTheFreedName();

      const report = run();

      expect(report.counts.columns).toMatchObject({ conflict: 2, written: 0 });
      expect(report.missingColumnLines).toEqual([NEW_COLUMN_LINE, ROWS_LINE]);
      expect(reportLines(report)).toContain(`- ${NEW_COLUMN_LINE}`);
      expect(reportLines(report).filter((line) => line === '## Columns missing from OpenFleet')).toHaveLength(1);
    });

    const renameTheNewColumnInScape = (name: string) =>
      editScapeNotes(fixture, (db) => db.prepare(`UPDATE data_store_column SET displayName = ? WHERE id = 'new-status'`).run(name));
    const backlogRowData = () => JSON.parse(rowOf<{ data_json: string }>('SELECT data_json FROM ds_rows WHERE id = ?', BACKLOG_ROW_ID).data_json);
    const columnNamed = (name: string) => openTarget().prepare('SELECT id FROM ds_columns WHERE store_id = ? AND display_name = ?').get(BACKLOG_STORE_ID, name);

    const reimportAfterRenamingTheNewColumn = (input: { columnMadeInOpenFleet: string; newNameInScape: string }) => {
      run();
      editTarget(`INSERT INTO ds_columns (id, store_id, display_name, column_type, sort_order, created_at) VALUES ('of-column', ?, ?, 'text', 9, ?)`, BACKLOG_STORE_ID, input.columnMadeInOpenFleet, OPENFLEET_EDIT_TIME);
      addStatusColumnUnderTheFreedName();
      editScapeDatastore(fixture, (db) => db.prepare(`UPDATE ${scapeBacklogTable} SET col_newstatus = 'zarnabel' WHERE row_id = ?`).run(BACKLOG_ROW_ID));
      run();
      renameTheNewColumnInScape(input.newNameInScape);
      return run();
    };

    it('writes the column and the held rows once Scape gives it a name free in the OpenFleet table', () => {
      const report = reimportAfterRenamingTheNewColumn({ columnMadeInOpenFleet: 'Quorvex', newNameInScape: 'plimsoll' });

      expect(columnNamed('plimsoll')).toEqual({ id: 'new-status' });
      expect(report.missingColumnLines).toEqual([]);
      expect(backlogRowData()).toMatchObject({ [TITLE_COLUMN_ID]: 'renamed in Scape', 'new-status': 'zarnabel' });
    });

    it('keeps the line when the new name is held in OpenFleet only, letter case ignored', () => {
      const report = reimportAfterRenamingTheNewColumn({ columnMadeInOpenFleet: 'Quorvex', newNameInScape: 'quorvex' });

      expect(columnNamed('Quorvex')).toEqual({ id: 'of-column' });
      expect(columnNamed('quorvex')).toBeUndefined();
      expect(report.missingColumnLines).toEqual([NEW_COLUMN_LINE.replace('column "status"', 'column "quorvex"'), ROWS_LINE]);
      expect(backlogRowData()[TITLE_COLUMN_ID]).toBe('first task');
    });

    describe('after a column is deleted in OpenFleet', () => {
      const PRIORITY_CELL_KEY = `col_${PRIORITY_COLUMN_ID.replaceAll('-', '')}`;
      const SECOND_ROW_ID = 'R0000002-0000-0000-0000-000000000002';
      const deletePriorityInOpenFleet = () => {
        const db = openTarget();
        new DataStoreRepository(db).deleteColumn(BACKLOG_STORE_ID, { columnId: PRIORITY_COLUMN_ID, actor: { kind: 'human', label: 'human' }, at: OPENFLEET_EDIT_TIME });
      };
      const retitleInScape = (rowId: string) =>
        editScapeDatastore(fixture, (db) => db.prepare(`UPDATE ${scapeBacklogTable} SET ${scapeTitleCellKey} = 'retitled in Scape', row_updated_at = row_updated_at + 1000 WHERE row_id = ?`).run(rowId));
      const storedTitleOf = (rowId: string) => {
        const row = openTarget().prepare('SELECT data_json FROM ds_rows WHERE id = ?').get(rowId) as { data_json: string } | undefined;
        return row && JSON.parse(row.data_json)[TITLE_COLUMN_ID];
      };

      it('writes a row new in Scape', () => {
        run();
        deletePriorityInOpenFleet();
        editScapeDatastore(fixture, (db) => db.prepare(`INSERT INTO ${scapeBacklogTable} (row_id, row_created_at, row_updated_at, ${scapeTitleCellKey}) VALUES ('R-quenthira', 1790246300, 1790246300, 'vellichor')`).run());

        run();

        expect(storedTitleOf('R-quenthira')).toBe('vellichor');
      });

      it('writes a Scape change to a row that held no value in that column', () => {
        run();
        deletePriorityInOpenFleet();
        retitleInScape(SECOND_ROW_ID);

        run();

        expect(storedTitleOf(SECOND_ROW_ID)).toBe('retitled in Scape');
      });

      const NEW_ROW_ID = 'R-quenthira';
      const addRowInScapeWithAPriority = () =>
        editScapeDatastore(fixture, (db) => db.prepare(`INSERT INTO ${scapeBacklogTable} (row_id, row_created_at, row_updated_at, ${scapeTitleCellKey}, ${PRIORITY_CELL_KEY}) VALUES (?, 1790246300, 1790246300, 'vellichor', 7)`).run(NEW_ROW_ID));
      const storedDataOf = (rowId: string) => JSON.parse(rowOf<{ data_json: string }>('SELECT data_json FROM ds_rows WHERE id = ?', rowId).data_json);

      it('writes no cell of the deleted column, and a second re-import writes and counts nothing new', () => {
        run();
        deletePriorityInOpenFleet();
        addRowInScapeWithAPriority();

        const first = run();
        const second = run();

        expect(first.counts.rows).toMatchObject({ written: 1 });
        expect(storedDataOf(NEW_ROW_ID)).toEqual({ [TITLE_COLUMN_ID]: 'vellichor' });
        expect(second.counts.rows).toMatchObject({ written: 0, updated: 0, conflict: first.counts.rows.conflict });
        expect(second.counts.history).toMatchObject({ written: 0, updated: 0 });
        expect(second.counts.columns).toMatchObject({ written: 0, updated: 0 });
      });

      it('leaves the column deleted in OpenFleet and the Scape files as they are', () => {
        run();
        deletePriorityInOpenFleet();
        addRowInScapeWithAPriority();
        const scapeFiles = [join(fixture.scapeDir, 'notes.sqlite'), join(fixture.scapeDir, 'datastores', `${CCM_PROJECT_ID}.sqlite`)];
        const hashesBefore = scapeFiles.map(sha256OfFile);

        run();

        expect(rowOf<{ n: number }>('SELECT count(*) AS n FROM ds_columns WHERE id = ?', PRIORITY_COLUMN_ID).n).toBe(0);
        expect(scapeFiles.map(sha256OfFile)).toEqual(hashesBefore);
      });

      const DELETED_PRIORITY_LINE = 'column "priority" of table "backlog" — not imported: deleted in OpenFleet, never written again. Rows the import writes leave its values out';

      it('says that rows are written without the values of the deleted column, with no table line', () => {
        run();
        deletePriorityInOpenFleet();
        addRowInScapeWithAPriority();

        const report = run();

        expect(report.missingColumnLines).toEqual([DELETED_PRIORITY_LINE]);
        expect(DELETED_PRIORITY_LINE.length).toBeLessThanOrEqual(200);
      });

      it('keeps the whole table held when another missing column is refused for a taken name', () => {
        run();
        deletePriorityInOpenFleet();
        addStatusColumnUnderTheFreedName();
        addRowInScapeWithAPriority();

        const report = run();

        expect(storedTitleOf(NEW_ROW_ID)).toBeUndefined();
        expect(report.missingColumnLines).toEqual([
          'column "priority" of table "backlog" — not imported: deleted in OpenFleet, so it is never written again',
          NEW_COLUMN_LINE,
          ROWS_LINE,
        ]);
      });

      it('reads a history entry naming the deleted column like one held before the deletion', () => {
        const logPriorityChange = (change: { from: number | null; to: number | null; at: number }) =>
          editScapeDatastore(fixture, (db) => db.prepare(`INSERT INTO row_change_log (storeID, rowID, kind, oldValues, newValues, schemaVersion, source, createdAt) VALUES (?, ?, 'update', ?, ?, 1, 'mcp', ?)`)
            .run(BACKLOG_STORE_ID, SECOND_ROW_ID, JSON.stringify({ [PRIORITY_CELL_KEY]: change.from }), JSON.stringify({ [PRIORITY_CELL_KEY]: change.to }), change.at));
        logPriorityChange({ from: 3, to: null, at: 1790246400 });
        run();
        deletePriorityInOpenFleet();
        logPriorityChange({ from: null, to: 5, at: 1790246500 });

        run();

        const history = new DataStoreRepository(openTarget()).rowHistory(SECOND_ROW_ID, { projectId: CCM_PROJECT_ID, order: 'asc' });
        expect(history.map((entry) => entry.change)).toEqual([
          { [PRIORITY_COLUMN_ID]: { from: 3, to: null } },
          { [PRIORITY_COLUMN_ID]: { from: null, to: 5 } },
        ]);
      });

      describe('that is the natural key of the table in Scape', () => {
        const KEY_LINE = 'table "backlog" — rows new or changed in Scape are not written: its key column is missing from OpenFleet. In Scape, remove the key or pick a column the table has in OpenFleet, then re-import';
        const makeTitleTheScapeNaturalKey = () =>
          editScapeNotes(fixture, (db) => db.prepare('UPDATE data_store_meta SET naturalKeyColumnID = ? WHERE id = ?').run(TITLE_COLUMN_ID, BACKLOG_STORE_ID));
        const deleteTitleInOpenFleet = () =>
          new DataStoreRepository(openTarget()).deleteColumn(BACKLOG_STORE_ID, { columnId: TITLE_COLUMN_ID, actor: { kind: 'human', label: 'human' }, at: OPENFLEET_EDIT_TIME });
        const addRowInScape = () => addRowInScapeWithAPriority();

        it('writes the rows without it once the key is cleared in OpenFleet', () => {
          makeTitleTheScapeNaturalKey();
          run();
          new DataStoreRepository(openTarget()).setNaturalKeyColumn(BACKLOG_STORE_ID, { columnId: null, at: OPENFLEET_EDIT_TIME });
          deleteTitleInOpenFleet();
          addRowInScape();

          const report = run();

          expect(storedDataOf(NEW_ROW_ID)).toEqual({ [PRIORITY_COLUMN_ID]: 7 });
          expect(report.missingColumnLines).not.toContain(KEY_LINE);
        });

        const freezeTheTableOnItsKey = () => {
          run();
          deleteTitleInOpenFleet();
          makeTitleTheScapeNaturalKey();
          addRowInScape();
          return run();
        };
        const setScapeNaturalKey = (columnId: string | null) =>
          editScapeNotes(fixture, (db) => db.prepare('UPDATE data_store_meta SET naturalKeyColumnID = ? WHERE id = ?').run(columnId, BACKLOG_STORE_ID));
        const storedNaturalKey = () => rowOf<{ key: string | null }>('SELECT natural_key_column_id AS key FROM data_stores WHERE id = ?', BACKLOG_STORE_ID).key;

        it('keeps the rows held when Scape names the missing column as the key, and says how to leave', () => {
          const report = freezeTheTableOnItsKey();

          expect(rowOf<{ n: number }>('SELECT count(*) AS n FROM ds_rows WHERE id = ?', NEW_ROW_ID).n).toBe(0);
          expect(report.missingColumnLines).toEqual([
            'column "title" of table "backlog" — not imported: deleted in OpenFleet, so it is never written again',
            KEY_LINE,
          ]);
          expect(KEY_LINE.length).toBeLessThanOrEqual(200);
        });

        it('gives the stored table no key it does not hold, run after run', () => {
          freezeTheTableOnItsKey();

          const again = run();

          expect(storedNaturalKey()).toBeNull();
          expect(again.counts.dataStores).toMatchObject({ written: 0, updated: 0 });
          expect(again.missingColumnLines).toContain(KEY_LINE);
        });

        it.each([
          ['a column the table holds in OpenFleet is the key in Scape', STATUS_COLUMN_ID],
          ['the key is removed in Scape', null],
        ])('writes the rows and that key once %s', (_exit, scapeKey) => {
          freezeTheTableOnItsKey();
          setScapeNaturalKey(scapeKey);

          const report = run();
          const second = run();

          expect(storedDataOf(NEW_ROW_ID)).toEqual({ [PRIORITY_COLUMN_ID]: 7 });
          expect(storedNaturalKey()).toBe(scapeKey);
          expect(report.missingColumnLines).not.toContain(KEY_LINE);
          expect(second.counts.dataStores).toMatchObject({ written: 0, updated: 0 });
          expect(second.counts.rows).toMatchObject({ written: 0, updated: 0 });
        });

        describe('when the key that holds the rows is the one stored in OpenFleet, on a table edited there', () => {
          const LONG_TABLE_NAME = 'quillon-vantorel-mirabeck-sorvane-plimdar-ostrev';
          const STORED_KEY_LINE = `table "${LONG_TABLE_NAME}" — rows new or changed in Scape are not written: stored key column missing. In OpenFleet, set_data_store_natural_key column null, then re-import`;
          const renameTableInOpenFleet = () => editTarget(`UPDATE data_stores SET display_name = ?, updated_at = ? WHERE id = ?`, LONG_TABLE_NAME, OPENFLEET_EDIT_TIME, BACKLOG_STORE_ID);
          const freezeTheEditedTableOnItsStoredKey = () => {
            makeTitleTheScapeNaturalKey();
            run();
            renameTableInOpenFleet();
            // The repository leaves the stored key pointing at the deleted column, as a home written by an earlier import does.
            deleteTitleInOpenFleet();
            addRowInScape();
            return run();
          };

          it('names the way out in OpenFleet, in 200 characters at most with a 48-character table name', () => {
            const report = freezeTheEditedTableOnItsStoredKey();

            expect(report.missingColumnLines).toContain(STORED_KEY_LINE);
            expect(LONG_TABLE_NAME.length).toBeGreaterThanOrEqual(48);
            expect(STORED_KEY_LINE.length).toBeLessThanOrEqual(200);
          });

          it('keeps the rows held when the key is removed in Scape', () => {
            freezeTheEditedTableOnItsStoredKey();
            setScapeNaturalKey(null);

            const report = run();

            expect(rowOf<{ n: number }>('SELECT count(*) AS n FROM ds_rows WHERE id = ?', NEW_ROW_ID).n).toBe(0);
            expect(report.missingColumnLines).toContain(STORED_KEY_LINE);
          });

          it('writes the rows once the key is cleared in OpenFleet', () => {
            freezeTheEditedTableOnItsStoredKey();
            const db = openTarget();
            new DataStoreService({ repo: new DataStoreRepository(db), db, clock: () => OPENFLEET_EDIT_TIME, newId: () => 'unused' })
              .setNaturalKey(BACKLOG_STORE_ID, { projectId: CCM_PROJECT_ID, columnId: null });

            const report = run();

            expect(storedDataOf(NEW_ROW_ID)).toEqual({ [PRIORITY_COLUMN_ID]: 7 });
            expect(report.missingColumnLines).not.toContain(STORED_KEY_LINE);
          });
        });
      });

      // Deleting the column removes this row's cell, changes its updated_at and records an OpenFleet history entry on it:
      // the row differs from what the last import wrote, so it stays a conflict.
      it.fails('IMPORT-SCAPE-DELETED-COLUMN-OLD-VALUE-CONFLICT01: writes a Scape change to a row that held a value in that column', () => {
        run();
        deletePriorityInOpenFleet();
        retitleInScape(BACKLOG_ROW_ID);

        run();

        expect(storedTitleOf(BACKLOG_ROW_ID)).toBe('retitled in Scape');
      });
    });

    it('names the table whose rows are not written because a column is missing', () => {
      run();
      addStatusColumnUnderTheFreedName();

      const report = run();

      expect(report.counts.rows).toMatchObject({ conflict: 1, updated: 0 });
      expect(report.missingColumnLines).toContain(ROWS_LINE);
      expect(reportLines(report)).toContain(`- ${ROWS_LINE}`);
    });

    const changeTheBacklogRowInScape = () =>
      editScapeDatastore(fixture, (db) => db.prepare(`UPDATE ${scapeBacklogTable} SET ${scapeTitleCellKey} = 'renamed in Scape', row_updated_at = row_updated_at + 1000 WHERE row_id = ?`).run(BACKLOG_ROW_ID));

    it('names the table when the missing column is a choice column and a row picks one of its options', () => {
      run();
      addStatusColumnUnderTheFreedName();
      editScapeNotes(fixture, (db) => db.prepare(`UPDATE data_store_column SET options = '[{"id":"opt-zorbulax","label":"zorbulax"}]' WHERE id = 'new-status'`).run());
      editScapeDatastore(fixture, (db) => db.prepare(`UPDATE ${scapeBacklogTable} SET col_newstatus = 'opt-zorbulax' WHERE row_id = ?`).run(BACKLOG_ROW_ID));

      const report = run();

      expect(report.counts.rows).toMatchObject({ conflict: 1, updated: 0 });
      expect(report.missingColumnLines).toContain(ROWS_LINE);
    });

    const addOpenFleetHistoryToTheBacklogRow = () =>
      editTarget(`INSERT INTO ds_row_history (id, store_id, row_id, actor_kind, actor_label, change_json, created_at) VALUES ('h-edit', ?, ?, 'human', 'human', '{"kind":"update"}', ?)`, BACKLOG_STORE_ID, BACKLOG_ROW_ID, OPENFLEET_EDIT_TIME);
    const editTheBacklogRowInOpenFleet = () => {
      editTarget(`UPDATE ds_rows SET data_json = '{}' WHERE id = ?`, BACKLOG_ROW_ID);
      addOpenFleetHistoryToTheBacklogRow();
    };

    it('leaves out the table line when the row of a table lacking a column is held by its OpenFleet history', () => {
      run();
      addStatusColumnUnderTheFreedName();
      addOpenFleetHistoryToTheBacklogRow();

      const report = run();

      expect(report.counts.rows).toMatchObject({ conflict: 1, updated: 0 });
      expect(report.missingColumnLines).toEqual([NEW_COLUMN_LINE]);
    });

    it('names the table when a row new in Scape is not written because a column is missing', () => {
      run();
      addStatusColumnUnderTheFreedName();
      editScapeDatastore(fixture, (db) => db.prepare(`INSERT INTO ${scapeBacklogTable} (row_id, row_created_at, row_updated_at) VALUES ('R-quenthira', 1790246300, 1790246300)`).run());

      const report = run();

      expect(report.missingColumnLines).toContain(ROWS_LINE);
      expect(rowOf<{ n: number }>(`SELECT count(*) AS n FROM ds_rows WHERE id = 'R-quenthira'`).n).toBe(0);
    });

    it.each([
      ['a first import', () => {}],
      ['a re-import of an unchanged source', () => { run(); }],
      ['a re-import holding a row edited in OpenFleet', () => {
        run();
        editTheBacklogRowInOpenFleet();
        changeTheBacklogRowInScape();
      }],
    ])('adds no line to %s', (_run, arrange) => {
      arrange();

      const report = run();

      expect(report.missingColumnLines).toEqual([]);
      expect(reportLines(report)).not.toContain('## Columns missing from OpenFleet');
    });

    it('leaves out the table line when the only row held back is one edited in OpenFleet', () => {
      run();
      editTheBacklogRowInOpenFleet();
      addStatusColumnUnderTheFreedName();

      const report = run();

      expect(report.counts.rows.conflict).toBeGreaterThan(0);
      expect(report.missingColumnLines).not.toContain(ROWS_LINE);
    });
  });

  describe('write phase', () => {
    it('rolls back the notes of the same run when the rows family fails', () => {
      run();
      editTarget(`CREATE TRIGGER refuse_rows BEFORE INSERT ON ds_rows BEGIN SELECT RAISE(ABORT, 'refused'); END`);
      editScapeNotes(fixture, (db) => {
        db.prepare(`INSERT INTO notes (id, title, content, createdAt, updatedAt, contentFormat) VALUES ('N-new', 'Fresh', 'hi', 811089700, 811089700, 'markdown')`).run();
        db.prepare(`INSERT INTO project_items (id, projectID, kind, noteID) VALUES ('item-new', ?, 'note', 'N-new')`).run(CCM_PROJECT_ID);
      });
      editScapeDatastore(fixture, (db) => db.prepare(`INSERT INTO ${scapeBacklogTable} (row_id, row_created_at, row_updated_at) VALUES ('R-new', 1790246300, 1790246300)`).run());

      expect(() => run()).toThrow(expect.objectContaining({ code: 'IMPORT_WRITE_FAILED' }));

      expect(rowOf<{ n: number }>(`SELECT count(*) AS n FROM notes WHERE id = 'N-new'`).n).toBe(0);
    });

    it('refuses to write while another process holds the database', () => {
      run();
      editScapeNotes(fixture, (db) => db.prepare(`UPDATE notes SET content = 'changed' WHERE id = ?`).run(MARKDOWN_NOTE_ID));
      const daemonConnection = new DatabaseSync(join(home, 'openfleet.db'));
      daemonConnection.exec('PRAGMA journal_mode = WAL');
      daemonConnection.prepare('SELECT count(*) FROM notes').get();

      try {
        expect(() => importScape({ scapeDir: fixture.scapeDir, home, superpowersRoot })).toThrow(expect.objectContaining({ code: 'DAEMON_RUNNING' }));
      } finally {
        daemonConnection.close();
      }
    });

    it('still previews the changes with a dry run while another process holds the database', () => {
      run();
      editScapeNotes(fixture, (db) => db.prepare(`UPDATE notes SET content = 'changed' WHERE id = ?`).run(MARKDOWN_NOTE_ID));
      const daemonConnection = new DatabaseSync(join(home, 'openfleet.db'));
      daemonConnection.exec('PRAGMA journal_mode = WAL');
      daemonConnection.prepare('SELECT count(*) FROM notes').get();

      try {
        const report = importScape({ scapeDir: fixture.scapeDir, home, superpowersRoot, dryRun: true });
        expect(report.counts.notes.updated).toBe(1);
      } finally {
        daemonConnection.close();
      }
    });
  });

  describe('backup', () => {
    const backupsOf = () => (existsSync(join(home, 'backups')) ? readdirSync(join(home, 'backups')).filter((name) => name.endsWith('.db')) : []);

    it('is taken before a run that changes an existing database and skipped by a run that changes nothing', () => {
      run();
      expect(backupsOf()).toEqual([]);

      run();
      expect(backupsOf()).toEqual([]);

      editScapeNotes(fixture, (db) => db.prepare(`UPDATE notes SET content = 'changed' WHERE id = ?`).run(LEXICAL_NOTE_ID));
      run();
      expect(backupsOf()).toHaveLength(1);
    });

    it('leaves the database file untouched on a run that changes nothing', () => {
      run();
      const hashBefore = sha256OfFile(join(home, 'openfleet.db'));

      const report = run();

      expect(sha256OfFile(join(home, 'openfleet.db'))).toBe(hashBefore);
      expect(report.counts.notes.written + report.counts.notes.updated).toBe(0);
    });
  });

  describe('backup content', () => {
    it('holds the note body from before the run, so it is taken before the commit and after the begin', () => {
      run();
      editScapeNotes(fixture, (db) => db.prepare(`UPDATE notes SET content = '# Rules changed in Scape' WHERE id = ?`).run(MARKDOWN_NOTE_ID));

      run();

      const backupName = readdirSync(join(home, 'backups')).find((name) => name.endsWith('.db'))!;
      const backup = new DatabaseSync(join(home, 'backups', backupName), { readOnly: true });
      try {
        const old = backup.prepare('SELECT body_md FROM notes WHERE id = ?').get(MARKDOWN_NOTE_ID) as { body_md: string };
        expect(old.body_md).toBe('# Rules\n\nbe kind');
      } finally {
        backup.close();
      }
      expect(rowOf<{ body_md: string }>('SELECT body_md FROM notes WHERE id = ?', MARKDOWN_NOTE_ID).body_md).toBe('# Rules changed in Scape');
    });
  });

  describe('names already taken in OpenFleet', () => {
    const replaceImportedBacklogStoreByAnOpenFleetOne = () => {
      editTarget('DELETE FROM data_stores WHERE id = ?', BACKLOG_STORE_ID);
      editTarget(`INSERT INTO data_stores (id, project_id, display_name, created_at, updated_at) VALUES ('of-store', ?, 'BACKLOG', ?, ?)`, CCM_PROJECT_ID, OPENFLEET_EDIT_TIME, OPENFLEET_EDIT_TIME);
    };

    it('reports a store with a taken name (ignoring case) as a conflict, skips what hangs on it and imports the rest', () => {
      run();
      replaceImportedBacklogStoreByAnOpenFleetOne();

      const report = run();

      expect(report.counts.dataStores.conflict).toBe(1);
      expect(report.counts.columns.conflict).toBe(4);
      expect(report.counts.views.conflict).toBe(1);
      expect(report.counts.rows.conflict).toBe(2);
      expect(report.counts.history.conflict).toBe(3);
      expect(rowOf<{ n: number }>('SELECT count(*) AS n FROM ds_rows WHERE store_id = ?', BACKLOG_STORE_ID).n).toBe(0);
    });

    it('treats a column deleted in OpenFleet as deleted when another one takes its name, and gives that one no value', () => {
      run();
      const repository = new DataStoreRepository(openTarget());
      repository.deleteColumn(BACKLOG_STORE_ID, { columnId: PRIORITY_COLUMN_ID, actor: { kind: 'human', label: 'human' }, at: OPENFLEET_EDIT_TIME });
      repository.addColumn(BACKLOG_STORE_ID, { id: 'of-column', displayName: 'PRIORITY', columnType: 'text', at: OPENFLEET_EDIT_TIME });
      editScapeDatastore(fixture, (db) => db.prepare(`INSERT INTO ${scapeBacklogTable} (row_id, row_created_at, row_updated_at, col_${PRIORITY_COLUMN_ID.replaceAll('-', '')}) VALUES ('R-quenthira', 1790246300, 1790246300, 7)`).run());

      const report = run();

      // The deletion also moves "due" up one place, which makes it an OpenFleet edit.
      expect(report.counts.columns).toMatchObject({ conflict: 2, deletedInOpenFleet: 1 });
      expect(report.counts.rows.written).toBe(1);
      expect(rowOf<{ data_json: string }>(`SELECT data_json FROM ds_rows WHERE id = 'R-quenthira'`).data_json).toBe('{}');
    });

    it('reports a view with a taken name as a conflict', () => {
      run();
      editTarget('DELETE FROM ds_views WHERE id = ?', KANBAN_VIEW_ID);
      editTarget(`INSERT INTO ds_views (id, store_id, display_name, view_type, config_json, sort_order, created_at) VALUES ('of-view', ?, 'KANBAN', 'grid', '{}', 0, ?)`, BACKLOG_STORE_ID, OPENFLEET_EDIT_TIME);

      const report = run();

      expect(report.counts.views.conflict).toBe(1);
      expect(rowOf<{ n: number }>('SELECT count(*) AS n FROM ds_views').n).toBe(1);
    });
  });

  describe('history of rows left alone', () => {
    const logAnotherUpdateInScape = () =>
      editScapeDatastore(fixture, (db) =>
        db.prepare(`INSERT INTO row_change_log (storeID, rowID, kind, oldValues, newValues, schemaVersion, source, createdAt) VALUES (?, ?, 'update', ?, ?, 1, 'mcp', 1790246400)`).run(
          BACKLOG_STORE_ID, BACKLOG_ROW_ID, JSON.stringify({ [`col_${TITLE_COLUMN_ID.replaceAll('-', '')}`]: 'first task' }), JSON.stringify({ [`col_${TITLE_COLUMN_ID.replaceAll('-', '')}`]: 'again' }),
        ));

    it('imports no history for a row deleted in OpenFleet', () => {
      run();
      editTarget('DELETE FROM ds_rows WHERE id = ?', BACKLOG_ROW_ID);
      editTarget(`INSERT INTO ds_row_history (id, store_id, row_id, actor_kind, actor_label, change_json, created_at) VALUES ('h-del', ?, ?, 'agent', 'claude', '{"kind":"delete"}', ?)`, BACKLOG_STORE_ID, BACKLOG_ROW_ID, OPENFLEET_EDIT_TIME);
      logAnotherUpdateInScape();

      const report = run();

      expect(rowOf<{ n: number }>(`SELECT count(*) AS n FROM ds_row_history WHERE id = ?`, `${BACKLOG_STORE_ID}#5`).n).toBe(0);
      expect(report.counts.history.conflict).toBe(1);
    });

    it('tells the importer prefix from a look-alike actor label by case', () => {
      run();
      editTarget(`INSERT INTO ds_row_history (id, store_id, row_id, actor_kind, actor_label, change_json, created_at) VALUES ('h-fake', ?, ?, 'human', 'SCAPE-IMPORT:me', '{}', ?)`, BACKLOG_STORE_ID, BACKLOG_ROW_ID, OPENFLEET_EDIT_TIME);
      editScapeDatastore(fixture, (db) => db.prepare(`UPDATE ${scapeBacklogTable} SET ${scapeTitleCellKey} = 'renamed in Scape', row_updated_at = row_updated_at + 1000 WHERE row_id = ?`).run(BACKLOG_ROW_ID));

      const report = run();

      expect(report.counts.rows.conflict).toBe(1);
    });
  });

  describe('failures while opening the target', () => {
    it('maps a home that is not a directory to IMPORT_WRITE_FAILED', () => {
      writeFileSync(home, 'not a directory');

      expect(() => run()).toThrow(expect.objectContaining({ code: 'IMPORT_WRITE_FAILED' }));
    });

    it('maps a database file that is not a database to IMPORT_WRITE_FAILED, not to DAEMON_RUNNING', () => {
      mkdirSync(home);
      writeFileSync(join(home, 'openfleet.db'), 'this is not a sqlite file '.repeat(200));

      expect(() => run()).toThrow(expect.objectContaining({ code: 'IMPORT_WRITE_FAILED' }));
    });
  });

  describe('temp folders', () => {
    it.each([
      ['a write run', () => run()],
      ['a dry run', () => run({ dryRun: true })],
      ['an unknown project', () => run({ projectName: 'nope' })],
      ['a missing Scape home', () => run({ scapeDir: join(fixture.workDir, 'absent') })],
    ])('leaves none behind after %s', (_label, work) => {
      try {
        work();
      } catch {
        // the outcome is not what is asserted here
      }

      expect(leftInScratchRoot()).toEqual([]);
    });

    it('leaves none behind when the write fails or the daemon holds the database', () => {
      run();
      editTarget(`CREATE TRIGGER refuse_rows BEFORE INSERT ON ds_rows BEGIN SELECT RAISE(ABORT, 'refused'); END`);
      editScapeDatastore(fixture, (db) => db.prepare(`INSERT INTO ${scapeBacklogTable} (row_id, row_created_at, row_updated_at) VALUES ('R-new', 1790246300, 1790246300)`).run());
      expect(() => run()).toThrow(expect.objectContaining({ code: 'IMPORT_WRITE_FAILED' }));
      expect(leftInScratchRoot()).toEqual([]);

      const daemonConnection = new DatabaseSync(join(home, 'openfleet.db'));
      daemonConnection.exec('PRAGMA journal_mode = WAL');
      daemonConnection.prepare('SELECT count(*) FROM notes').get();
      try {
        expect(() => importScape({ scapeDir: fixture.scapeDir, home, superpowersRoot, scratchRoot })).toThrow(expect.objectContaining({ code: 'DAEMON_RUNNING' }));
      } finally {
        daemonConnection.close();
      }
      expect(leftInScratchRoot()).toEqual([]);
    });
  });

  describe('refusing a re-import', () => {
    it('refuses a real run on a home that already holds imported projects when asked to, and writes nothing', () => {
      run();
      editScapeNotes(fixture, (db) => db.prepare(`UPDATE notes SET content = 'changed' WHERE id = ?`).run(MARKDOWN_NOTE_ID));

      expect(() => run({ refuseReimport: true })).toThrow(expect.objectContaining({ code: 'ALREADY_IMPORTED' }));

      expect(rowOf<{ body_md: string }>('SELECT body_md FROM notes WHERE id = ?', MARKDOWN_NOTE_ID).body_md).toBe('# Rules\n\nbe kind');
    });

    it('still previews with a dry run', () => {
      run();

      expect(run({ refuseReimport: true, dryRun: true }).dryRun).toBe(true);
    });

    it('lets the first import of a virgin home through', () => {
      expect(run({ refuseReimport: true }).counts.projects.written).toBe(2);
    });
  });

  describe('unreadable Scape data', () => {
    it.each([
      ['a view config that is not JSON', (db: DatabaseSync) => db.exec(`UPDATE data_store_view SET config = 'not json'`)],
      ['column options that are not JSON', (db: DatabaseSync) => db.exec(`UPDATE data_store_column SET options = 'nope' WHERE options IS NOT NULL`)],
      ['a lexical document without a root', (db: DatabaseSync) => db.exec(`UPDATE notes SET content = '{"root":1}' WHERE contentFormat = 'lexical'`)],
    ])('refuses %s with SCAPE_SOURCE_UNREADABLE before writing anything', (_label, corrupt) => {
      editScapeNotes(fixture, corrupt);

      expect(() => run()).toThrow(expect.objectContaining({ code: 'SCAPE_SOURCE_UNREADABLE' }));
      expect(existsSync(join(home, 'openfleet.db'))).toBe(false);
    });
  });
});
