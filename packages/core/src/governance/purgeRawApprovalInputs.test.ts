import { DatabaseSync } from 'node:sqlite';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.js';
import { createTempDirTracker } from '../tempDirTracker.js';
import { runPurgeRawApprovalInputsCli } from './purgeRawApprovalInputsCli.js';
import { purgeRawApprovalInputs } from './purgeRawApprovalInputs.js';

const RAW_VALUE = 'hunter2plain';
const READABLE_COMMAND = 'ls -la src';
const tempDirs = createTempDirTracker();
afterEach(() => tempDirs.removeAll());

const INSERT_SESSION = `INSERT INTO sessions (id, name, directory, harness, state, state_since, hook_token, mcp_token, created_at) VALUES ('s1','G','/tmp','fake','generating','t','h','m','t')`;
const INSERT_APPROVAL = `INSERT INTO approvals (id, session_id, tool_name, tool_input_json, status, created_at) VALUES (?, 's1', 'Bash', ?, 'allowed', 't')`;

function databaseWithStoredRows() {
  const db = openDatabase(':memory:');
  db.prepare(INSERT_SESSION).run();
  const insert = db.prepare(INSERT_APPROVAL);
  insert.run('raw', JSON.stringify({ command: `API_KEY=${RAW_VALUE} node build.js` }));
  insert.run('clean', JSON.stringify({ command: READABLE_COMMAND }));
  insert.run('raw-field', JSON.stringify({ headers: { Authorization: RAW_VALUE } }));
  const storedInputs = () => db.prepare('SELECT id, tool_input_json FROM approvals ORDER BY id').all() as { id: string; tool_input_json: string }[];
  return { db, storedInputs };
}

describe('purging the raw tool inputs already stored', () => {
  it('counts the rows that hold a secret and writes nothing by default', () => {
    const { db, storedInputs } = databaseWithStoredRows();
    const before = storedInputs();

    const report = purgeRawApprovalInputs(db, { apply: false });

    expect(report).toEqual({ scanned: 3, affected: 2, unreadable: 0, roundedIntegers: 0, tooDeep: 0, rewritten: 0 });
    expect(storedInputs()).toEqual(before);
  });

  it('masks the affected rows only, once the apply flag is given', () => {
    const { db, storedInputs } = databaseWithStoredRows();

    const report = purgeRawApprovalInputs(db, { apply: true });

    expect(report).toEqual({ scanned: 3, affected: 2, unreadable: 0, roundedIntegers: 0, tooDeep: 0, rewritten: 2 });
    expect(JSON.stringify(storedInputs())).not.toContain(RAW_VALUE);
    expect(storedInputs().find((row) => row.id === 'clean')!.tool_input_json).toBe(JSON.stringify({ command: READABLE_COMMAND }));
    expect(purgeRawApprovalInputs(db, { apply: false }).affected).toBe(0);
  });

  it('rewrites nothing when one rewrite of the batch fails', () => {
    const { db, storedInputs } = databaseWithStoredRows();
    db.exec(`CREATE TRIGGER refuse_rewrite BEFORE UPDATE ON approvals WHEN OLD.id = 'raw-field' BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    const before = storedInputs();

    expect(() => purgeRawApprovalInputs(db, { apply: true })).toThrow('refused');

    expect(storedInputs()).toEqual(before);
  });

  it('counts a row whose JSON is invalid apart, and still masks the valid rows', () => {
    const { db, storedInputs } = databaseWithStoredRows();
    db.prepare(INSERT_APPROVAL).run('broken', '{not json');

    const report = purgeRawApprovalInputs(db, { apply: true });

    expect(report).toEqual({ scanned: 4, affected: 2, unreadable: 1, roundedIntegers: 0, tooDeep: 0, rewritten: 2 });
    expect(storedInputs().find((row) => row.id === 'broken')!.tool_input_json).toBe('{not json');
    expect(JSON.stringify(storedInputs())).not.toContain(RAW_VALUE);
  });

  it('neither counts nor rewrites a row without secret, whatever the spacing of its stored JSON', () => {
    const { db, storedInputs } = databaseWithStoredRows();
    db.prepare(INSERT_APPROVAL).run('spaced', '{ "count": 1 }');
    const spacedBefore = storedInputs().find((row) => row.id === 'spaced')!.tool_input_json;

    const report = purgeRawApprovalInputs(db, { apply: true });

    expect(report.affected).toBe(2);
    expect(storedInputs().find((row) => row.id === 'spaced')!.tool_input_json).toBe(spacedBefore);
  });

  it('neither counts nor rewrites a row without secret nested deeper than the depth limit', () => {
    const { db, storedInputs } = databaseWithStoredRows();
    let deeplyNested: unknown = { leaf: READABLE_COMMAND };
    for (let level = 0; level < 40; level += 1) deeplyNested = { inner: deeplyNested };
    const storedJson = JSON.stringify(deeplyNested);
    db.prepare(INSERT_APPROVAL).run('deep', storedJson);

    const report = purgeRawApprovalInputs(db, { apply: true });

    expect(report.affected).toBe(2);
    expect(storedInputs().find((row) => row.id === 'deep')!.tool_input_json).toBe(storedJson);
  });

  describe('a secret nested deep', () => {
    const nestedAround = (leaf: unknown, levels: number): string => {
      let nested: unknown = leaf;
      for (let level = 0; level < levels; level += 1) nested = { inner: nested };
      return JSON.stringify(nested);
    };

    it('is masked in a row nested past the masking depth limit but still inspected (40 levels)', () => {
      const { db, storedInputs } = databaseWithStoredRows();
      db.prepare(INSERT_APPROVAL).run('deep-secret', nestedAround({ command: `API_KEY=${RAW_VALUE} run` }, 40));

      const report = purgeRawApprovalInputs(db, { apply: true });

      expect(report).toMatchObject({ affected: 3, tooDeep: 0, rewritten: 3 });
      expect(storedInputs().find((row) => row.id === 'deep-secret')!.tool_input_json).not.toContain(RAW_VALUE);
    });

    it('stays in a row too deep to inspect (300 levels): the row is counted apart and not rewritten', () => {
      const { db, storedInputs } = databaseWithStoredRows();
      const tooDeepWithSecret = nestedAround({ command: `API_KEY=${RAW_VALUE} run` }, 300);
      db.prepare(INSERT_APPROVAL).run('too-deep-secret', tooDeepWithSecret);

      const report = purgeRawApprovalInputs(db, { apply: true });

      expect(report).toMatchObject({ affected: 2, tooDeep: 1, rewritten: 2 });
      expect(storedInputs().find((row) => row.id === 'too-deep-secret')!.tool_input_json).toBe(tooDeepWithSecret);
    });
  });

  it('leaves a row too deep to inspect as it is and counts it apart, whether or not it holds a secret deeper down', () => {
    const { db, storedInputs } = databaseWithStoredRows();
    const nestedAround = (leaf: unknown, levels: number): string => {
      let nested: unknown = leaf;
      for (let level = 0; level < levels; level += 1) nested = { inner: nested };
      return JSON.stringify(nested);
    };
    const cleanAndTooDeep = nestedAround({ leaf: READABLE_COMMAND }, 1_001);
    db.prepare(INSERT_APPROVAL).run('too-deep', cleanAndTooDeep);

    const report = purgeRawApprovalInputs(db, { apply: true });

    expect(report).toMatchObject({ affected: 2, tooDeep: 1, rewritten: 2 });
    expect(storedInputs().find((row) => row.id === 'too-deep')!.tool_input_json).toBe(cleanAndTooDeep);
  });

  it('keeps an integer beyond the JavaScript precision of a row without secret, and reports it when a masked row loses precision', () => {
    const { db, storedInputs } = databaseWithStoredRows();
    const BEYOND_PRECISION = '9007199254740993';
    db.prepare(INSERT_APPROVAL).run('big-clean', `{"id":${BEYOND_PRECISION}}`);
    db.prepare(INSERT_APPROVAL).run('big-raw', `{"id":${BEYOND_PRECISION},"command":"API_KEY=${RAW_VALUE} run"}`);

    const report = purgeRawApprovalInputs(db, { apply: true });

    expect(storedInputs().find((row) => row.id === 'big-clean')!.tool_input_json).toBe(`{"id":${BEYOND_PRECISION}}`);
    expect(report).toMatchObject({ affected: 3, rewritten: 3, roundedIntegers: 1 });
  });

  describe('the command', () => {
    const homeWithOneRawRow = () => {
      const home = tempDirs.make('of-purge-approvals-');
      const db = openDatabase(join(home, 'openfleet.db'));
      db.prepare(INSERT_SESSION).run();
      db.prepare(INSERT_APPROVAL).run('a', JSON.stringify({ command: `TOKEN=${RAW_VALUE} run` }));
      db.close();
      return home;
    };
    const storedInputOf = (home: string) => {
      const db = new DatabaseSync(join(home, 'openfleet.db'));
      const row = db.prepare('SELECT tool_input_json FROM approvals').get() as { tool_input_json: string };
      db.close();
      return row.tool_input_json;
    };

    it('promises no more than "no row is modified" in its usage and in the dry run report', () => {
      const home = homeWithOneRawRow();

      const { output: dryRunReport } = runPurgeRawApprovalInputsCli(['--home', home]);
      const { output: usage } = runPurgeRawApprovalInputsCli([]);

      expect(dryRunReport).toContain('dry run, no row is modified');
      expect(usage).toContain('no row is modified');
      expect(`${dryRunReport}${usage}`).not.toContain('nothing written');
      expect(`${dryRunReport}${usage}`).not.toContain('writes nothing');
    });

    it('is a dry run without the --apply flag: it reports the count and leaves the row', () => {
      const home = homeWithOneRawRow();

      const { exitCode, output } = runPurgeRawApprovalInputsCli(['--home', home]);

      expect(exitCode).toBe(0);
      expect(output).toContain('1 of 1');
      expect(output).toContain('dry run');
      expect(storedInputOf(home)).toContain(RAW_VALUE);
    });

    it('rewrites the row with --apply', () => {
      const home = homeWithOneRawRow();

      const { exitCode } = runPurgeRawApprovalInputsCli(['--home', home, '--apply']);

      expect(exitCode).toBe(0);
      expect(storedInputOf(home)).not.toContain(RAW_VALUE);
    });

    it('reports the unreadable rows in the dry run', () => {
      const home = homeWithOneRawRow();
      const db = new DatabaseSync(join(home, 'openfleet.db'));
      db.prepare(INSERT_APPROVAL).run('broken', '{not json');
      db.close();

      const { exitCode, output } = runPurgeRawApprovalInputsCli(['--home', home]);

      expect(exitCode).toBe(0);
      expect(output).toContain('1 unreadable');
    });

    it('fails with a clear message, no secret and a non-zero exit code when a rewrite fails', () => {
      const home = homeWithOneRawRow();
      const db = new DatabaseSync(join(home, 'openfleet.db'));
      db.exec(`CREATE TRIGGER refuse_rewrite BEFORE UPDATE ON approvals BEGIN SELECT RAISE(ABORT, 'refused'); END`);
      db.close();

      const { exitCode, output } = runPurgeRawApprovalInputsCli(['--home', home, '--apply']);

      expect(exitCode).toBe(1);
      expect(output).toBe('purge failed, nothing was rewritten: the database refused the batch\n');
      expect(output).not.toContain(RAW_VALUE);
      expect(storedInputOf(home)).toContain(RAW_VALUE);
    });

    it('refuses a home without database file, and creates none', () => {
      const emptyHome = tempDirs.make('of-purge-approvals-empty-');

      const { exitCode, output } = runPurgeRawApprovalInputsCli(['--home', emptyHome]);

      expect(exitCode).toBe(2);
      expect(output).toBe('openfleet.db not found in the given home\n');
      expect(output).not.toContain(emptyHome);
      expect(readdirSync(emptyHome)).toEqual([]);
    });

    it('refuses an empty --home=', () => {
      expect(runPurgeRawApprovalInputsCli(['--home=']).exitCode).toBe(2);
    });

    it('refuses a --home without value, with the usage and without throwing', () => {
      const run = () => runPurgeRawApprovalInputsCli(['--home']);

      expect(run).not.toThrow();
      expect(run().exitCode).toBe(2);
      expect(run().output).toContain('usage: purge-approval-inputs --home <OPENFLEET_HOME> [--apply]');
    });

    it('refuses a database file SQLite cannot open, with a fixed message and no content of the file', () => {
      const home = tempDirs.make('of-purge-approvals-notdb-');
      writeFileSync(join(home, 'openfleet.db'), `this is not a database ${RAW_VALUE}`);

      const run = () => runPurgeRawApprovalInputsCli(['--home', home]);

      expect(run).not.toThrow();
      const { exitCode, output } = run();
      expect(exitCode).toBe(2);
      expect(output).toContain('openfleet.db is not a SQLite database');
      expect(output).not.toContain(RAW_VALUE);
    });

    it('refuses a call without a home', () => {
      expect(runPurgeRawApprovalInputsCli([]).exitCode).toBe(2);
    });
  });
});
