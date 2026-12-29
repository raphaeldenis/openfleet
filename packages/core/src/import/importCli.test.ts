import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { runImportCli } from './importCli.js';
import { claudeMemoryFolderOf } from './scape/claudeProjectDirectory.js';
import { anArgus, CAPTAIN_ARGUS_ID, LEAD_ARGUS_ID, writeArguses } from './scape/scapeArguses.testkit.js';
import { buildScapeFixture, OPENFLEET_NOTE_ID, type ScapeFixture } from './scape/scapeFixture.testkit.js';

const JOURNAL_FILE_NAMES = ['openfleet.db', 'openfleet.db-wal'];

function pointStoredDirectoriesAtTheCopy(input: { originalHome: string; copiedHome: string }): void {
  const db = new DatabaseSync(join(input.copiedHome, 'openfleet.db'));
  db.prepare('UPDATE sessions SET directory = replace(directory, ?, ?)').run(input.originalHome, input.copiedHome);
  db.close();
}

/** A hash of the database file and of its write-ahead log when it has one. */
function databaseFingerprintOf(home: string): string {
  const hash = createHash('sha256');
  for (const fileName of JOURNAL_FILE_NAMES.filter((name) => existsSync(join(home, name)))) hash.update(fileName).update(readFileSync(join(home, fileName)));
  return hash.digest('hex');
}

describe('runImportCli', () => {
  let fixture: ScapeFixture;
  let home: string;
  let homeDirectory: string;
  const argv = (...flags: string[]) => ['scape', '--home', home, '--scape-dir', fixture.scapeDir, ...flags];

  beforeEach(() => {
    fixture = buildScapeFixture();
    home = join(fixture.workDir, 'of-home');
    homeDirectory = join(fixture.workDir, 'user-home');
    mkdirSync(join(homeDirectory, 'Documents', 'superpowers'), { recursive: true });
  });

  it('imports and tells where the report is', () => {
    const result = runImportCli(argv(), { homeDirectory, env: {} });

    expect(result.exitCode).toBe(0);
    expect(result.output).toContain(join(home, 'import-report.md'));
    expect(existsSync(join(home, 'openfleet.db'))).toBe(true);
  });

  it('prints the report and writes nothing on --dry-run', () => {
    const result = runImportCli(argv('--dry-run'), { homeDirectory, env: {} });

    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('| notes | 5 | 5 | 0 | 0 | 0 | 0 |');
    expect(existsSync(home)).toBe(false);
  });

  it('archives the playbooks only when --archive-playbooks is passed', () => {
    const warning = 'The archive note is readable by any session of the project';

    const byDefault = runImportCli(argv('--dry-run'), { homeDirectory, env: {} });
    const asked = runImportCli(argv('--dry-run', '--archive-playbooks'), { homeDirectory, env: {} });

    expect(byDefault.output).not.toContain(warning);
    expect(asked.exitCode).toBe(0);
    expect(asked.output).toContain(warning);
  });

  describe('--json', () => {
    it('is a dry run: it prints the report as JSON and writes nothing', () => {
      const result = runImportCli(argv('--json'), { homeDirectory, env: {} });

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.output)).toMatchObject({ dryRun: true });
      expect(existsSync(home)).toBe(false);
    });

    describe('on a home whose Scape source has a new manager', () => {
      const environment = () => ({ homeDirectory, env: {} });
      const argvFor = (targetHome: string, ...flags: string[]) => ['scape', '--home', targetHome, '--scape-dir', fixture.scapeDir, ...flags];

      beforeEach(() => {
        writeArguses(fixture, [anArgus({ name: 'Alpha' })]);
        runImportCli(argv(), environment());
        writeArguses(fixture, [anArgus({ name: 'Alpha' }), anArgus({ id: CAPTAIN_ARGUS_ID, name: 'Beta', noteId: OPENFLEET_NOTE_ID })]);
      });

      it('changes the database when the import is real (the witness that the new manager is a real write)', () => {
        const copiedHome = join(fixture.workDir, 'copied-home');
        cpSync(home, copiedHome, { recursive: true });
        pointStoredDirectoriesAtTheCopy({ originalHome: home, copiedHome });
        const databaseBefore = databaseFingerprintOf(copiedHome);

        runImportCli(argvFor(copiedHome, '--allow-reimport'), environment());

        expect(readFileSync(join(copiedHome, 'import-report.md'), 'utf8')).not.toContain('stored folder is outside managers/');
        expect(databaseFingerprintOf(copiedHome)).not.toBe(databaseBefore);
        expect(readdirSync(join(copiedHome, 'managers')).sort()).toEqual(['Alpha', 'Beta']);
      });

      it('leaves the database, its journal, the managers folder and the report untouched, and prints the dry-run JSON', () => {
        const databaseBefore = databaseFingerprintOf(home);
        const reportBefore = readFileSync(join(home, 'import-report.md'), 'utf8');

        const result = runImportCli(argv('--json', '--allow-reimport'), environment());

        expect(databaseFingerprintOf(home)).toBe(databaseBefore);
        expect(readFileSync(join(home, 'import-report.md'), 'utf8')).toBe(reportBefore);
        expect(readdirSync(join(home, 'managers'))).toEqual(['Alpha']);
        expect(JSON.parse(result.output)).toMatchObject({ dryRun: true, counts: { managers: { expected: 2, written: 1, alreadyPresent: 1 } } });
      });
    });
  });

  it('creates the manager folders and stores absolute directories when --home is a relative path', () => {
    writeArguses(fixture, [anArgus({ name: 'Alpha' })]);
    const relativeHome = relative(process.cwd(), home);

    runImportCli(['scape', '--home', relativeHome, '--scape-dir', fixture.scapeDir], { homeDirectory, env: {} });

    const db = new DatabaseSync(join(home, 'openfleet.db'));
    const stored = db.prepare('SELECT directory FROM sessions WHERE id = ?').get(LEAD_ARGUS_ID) as { directory: string };
    db.close();
    expect(readdirSync(join(home, 'managers'))).toEqual(['Alpha']);
    expect(stored.directory).toBe(join(home, 'managers', 'Alpha'));
  });

  it('writes nothing into --report-dir on --dry-run', () => {
    const reportDirectory = join(fixture.workDir, 'reports');

    runImportCli(argv('--dry-run', '--report-dir', reportDirectory), { homeDirectory, env: {} });

    expect(existsSync(reportDirectory)).toBe(false);
  });

  it('takes the home from OPENFLEET_HOME when --home is absent', () => {
    const result = runImportCli(['scape', '--scape-dir', fixture.scapeDir], { homeDirectory, env: { OPENFLEET_HOME: home } });

    expect(result.exitCode).toBe(0);
    expect(existsSync(join(home, 'openfleet.db'))).toBe(true);
  });

  it('prefers --home over OPENFLEET_HOME', () => {
    const otherHome = join(fixture.workDir, 'other-home');

    runImportCli(argv(), { homeDirectory, env: { OPENFLEET_HOME: otherHome } });

    expect(existsSync(join(home, 'openfleet.db'))).toBe(true);
    expect(existsSync(otherHome)).toBe(false);
  });

  it('limits the import to the project named by --project', () => {
    const result = runImportCli(argv('--dry-run', '--project', 'OpenFleet'), { homeDirectory, env: {} });

    expect(result.output).toContain('| notes | 1 | 1 | 0 | 0 | 0 | 0 |');
  });

  describe('the working states of the managers', () => {
    const writeAlphaStateFileIn = (stateDirectory: string) => {
      mkdirSync(stateDirectory, { recursive: true });
      writeFileSync(join(stateDirectory, 'alpha.md'), '## Plan\n- a synthetic plan item');
    };

    it('seeds them from the folder named by --state-dir', () => {
      writeArguses(fixture, [anArgus({ name: 'Alpha' })]);
      const stateDirectory = join(fixture.workDir, 'chosen-state');
      writeAlphaStateFileIn(stateDirectory);

      const result = runImportCli(argv('--dry-run', '--state-dir', stateDirectory), { homeDirectory, env: {} });

      expect(result.output).toContain('| workingStates | 1 | 1 | 0 | 0 | 0 | 0 |');
    });

    it('seeds them from scape-team/state in the Documents of the user by default', () => {
      writeArguses(fixture, [anArgus({ name: 'Alpha' })]);
      writeAlphaStateFileIn(join(homeDirectory, 'Documents', 'scape-team', 'state'));

      const result = runImportCli(argv('--dry-run'), { homeDirectory, env: {} });

      expect(result.output).toContain('| workingStates | 1 | 1 | 0 | 0 | 0 | 0 |');
    });
  });

  describe('a second real import', () => {
    it('is refused with ALREADY_IMPORTED unless --allow-reimport is passed, and the hint points at --dry-run', () => {
      runImportCli(argv(), { homeDirectory, env: {} });

      const result = runImportCli(argv(), { homeDirectory, env: {} });

      expect(result.exitCode).toBe(1);
      expect(result.output).toContain('ALREADY_IMPORTED');
      expect(result.output).toContain('--allow-reimport');
      expect(result.output).toContain('--dry-run');
    });

    it('goes through with --allow-reimport and says where to read the conflicts', () => {
      runImportCli(argv(), { homeDirectory, env: {} });

      const result = runImportCli(argv('--allow-reimport'), { homeDirectory, env: {} });

      expect(result.exitCode).toBe(0);
      expect(result.output).toContain('Re-import');
      expect(result.output).toContain('removed in Scape');
    });

    it('previews the outcome of the re-import per entity with --dry-run, without --allow-reimport', () => {
      runImportCli(argv(), { homeDirectory, env: {} });

      const result = runImportCli(argv('--dry-run'), { homeDirectory, env: {} });

      expect(result.output).toContain('| notes | 5 | 0 | 0 | 5 | 0 | 0 | 0 | 0 |');
    });

    it('can still be previewed with --dry-run', () => {
      runImportCli(argv(), { homeDirectory, env: {} });

      const result = runImportCli(argv('--dry-run'), { homeDirectory, env: {} });

      expect(result.exitCode).toBe(0);
    });
  });

  it('prints the usage with the re-import rules on --help', () => {
    const result = runImportCli(['--help'], { homeDirectory, env: {} });

    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('--allow-reimport');
    expect(result.output).toMatch(/re-import compares/i);
    expect(result.output).toContain('deleted in OpenFleet');
  });

  it('ends a home that cannot be opened with one IMPORT_WRITE_FAILED line and no stack trace', () => {
    writeFileSync(home, 'not a directory');

    const result = runImportCli(argv(), { homeDirectory, env: {} });

    expect(result.exitCode).toBe(1);
    expect(result.output).toMatch(/^IMPORT_WRITE_FAILED: [^\n]*\n$/);
  });

  it('exits 1 with the error code when the import fails', () => {
    const result = runImportCli(argv('--project', 'nope'), { homeDirectory, env: {} });

    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('UNKNOWN_PROJECT');
  });

  it.each([
    ['no --home', ['scape']],
    ['an unknown flag', ['scape', '--home', 'x', '--nope']],
    ['another source than scape', ['notion', '--home', 'x']],
  ])('exits 2 with INVALID_ARGUMENTS on %s', (_label, args) => {
    const result = runImportCli(args, { homeDirectory, env: {} });

    expect(result.exitCode).toBe(2);
    expect(result.output).toContain('INVALID_ARGUMENTS');
  });

  describe('the Claude memory of the managers', () => {
    const writeAlphaMemoryIn = (claudeDirectory: string) => {
      const memoryFolder = claudeMemoryFolderOf({ claudeDir: claudeDirectory, workingDirectory: join(fixture.scapeDir, 'argus', LEAD_ARGUS_ID) });
      mkdirSync(memoryFolder, { recursive: true });
      writeFileSync(join(memoryFolder, 'MEMORY.md'), 'synthetic memory');
    };
    const alphaMemoryFileIn = (claudeDirectory: string) => join(claudeMemoryFolderOf({ claudeDir: claudeDirectory, workingDirectory: join(home, 'managers', 'Alpha') }), 'MEMORY.md');

    beforeEach(() => writeArguses(fixture, [anArgus({ name: 'Alpha' })]));

    it('copies it within the .claude folder of the user home by default', () => {
      const claudeDirectory = join(homeDirectory, '.claude');
      writeAlphaMemoryIn(claudeDirectory);

      runImportCli(argv(), { homeDirectory, env: {} });

      expect(existsSync(alphaMemoryFileIn(claudeDirectory))).toBe(true);
    });

    it('reads the Scape side from --scape-claude-dir and writes into --claude-dir', () => {
      const scapeSide = join(fixture.workDir, 'scape-side-claude');
      const targetSide = join(fixture.workDir, 'target-claude');
      writeAlphaMemoryIn(scapeSide);

      runImportCli(argv('--claude-dir', targetSide, '--scape-claude-dir', scapeSide), { homeDirectory, env: {} });

      expect(existsSync(alphaMemoryFileIn(targetSide))).toBe(true);
    });

    it('writes nothing under the Claude folder on --dry-run', () => {
      const claudeDirectory = join(homeDirectory, '.claude');
      writeAlphaMemoryIn(claudeDirectory);

      const result = runImportCli(argv('--dry-run'), { homeDirectory, env: {} });

      expect(existsSync(alphaMemoryFileIn(claudeDirectory))).toBe(false);
      expect(result.output).toContain('| memories | 1 | 1 |');
    });
  });
});
