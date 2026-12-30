import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderImportReport } from './importReport.js';
import { importScape } from './importScape.js';
import { addPlaybook, aManualStep, aStep, buildPlaybookFixture, withTarget } from './nativePlaybooks.testkit.js';
import { anArgus, LEAD_ARGUS_ID, writeArguses } from './scapeArguses.testkit.js';
import { CCM_PROJECT_ID, editScapeNotes, MARKDOWN_NOTE_ID } from './scapeFixture.testkit.js';

const ARCHIVE_WARNING = 'The archive note is readable by any session of the project and may contain a value that is not recognised as a credential.';
const LITERAL = 'syntheticValue123';

function fixtureWithAnUnconvertiblePlaybook() {
  const playbook = buildPlaybookFixture();
  addPlaybook(playbook.fixture, { id: 'pb-manual', nodes: [aManualStep()] });
  addPlaybook(playbook.fixture, { id: 'pb-shell', name: 'nightly clean', nodes: [aStep('bash', { command: `curl 'https://tracker.example.test/issues?key=${LITERAL}'` })] });
  return playbook;
}

const archiveRows = (home: string) =>
  withTarget(home, (db) => ({
    notes: db.prepare("SELECT * FROM notes WHERE id LIKE '%@scape-playbooks'").all() as { body_md: string }[],
    versions: db.prepare("SELECT * FROM note_versions WHERE note_id LIKE '%@scape-playbooks'").all() as { body_md: string }[],
  }));

describe('playbook archive: not asked for', () => {
  it('writes no archive note and no note version', () => {
    const { options } = fixtureWithAnUnconvertiblePlaybook();

    const report = importScape(options);

    expect(archiveRows(options.home)).toEqual({ notes: [], versions: [] });
    expect(report.counts.playbooks).toMatchObject({ expected: 2, written: 0, notConverted: 1 });
    expect(report.counts.nativePlaybooks).toMatchObject({ written: 1 });
  });

  it('lists the playbook with its reason, says it stays in Scape and names the flag', () => {
    const { options } = fixtureWithAnUnconvertiblePlaybook();

    const rendered = renderImportReport(importScape(options));

    expect(rendered).toContain('- nightly clean — unsupported cell kind bash');
    expect(rendered).toContain('Not converted, not archived: they stay in Scape.');
    expect(rendered).toContain('--archive-playbooks');
    expect(rendered).not.toContain(ARCHIVE_WARNING);
    expect(rendered).not.toContain(LITERAL);
  });

  it('lists a playbook left out because the one it calls is not converted', () => {
    const { fixture, options } = fixtureWithAnUnconvertiblePlaybook();
    addPlaybook(fixture, { id: 'pb-caller', nodes: [aStep('subPlaybook', { playbookId: 'pb-shell' })] });

    const report = importScape(options);

    expect(report.playbookImport.unconverted).toContainEqual({ name: 'pb-caller', reason: 'sub-playbook not converted' });
  });

  it('masks a credential held by the name of a playbook', () => {
    const { fixture, options } = buildPlaybookFixture();
    addPlaybook(fixture, { id: 'pb-named', name: `Authorization: Bearer ${LITERAL}`, nodes: [aStep('bash', { command: 'ls' })] });

    const report = importScape(options);

    expect(JSON.stringify(report) + renderImportReport(report)).not.toContain(LITERAL);
  });

  it('leaves the archive of an earlier run as it is and reports nothing removed', () => {
    const { fixture, options } = fixtureWithAnUnconvertiblePlaybook();
    importScape({ ...options, archivePlaybooks: true });
    const earlierRows = archiveRows(options.home);
    editScapeNotes(fixture, (db) => db.exec("UPDATE playbooks SET lexicalContent = replace(lexicalContent, 'curl', 'wget')"));

    const report = importScape(options);

    expect(archiveRows(options.home)).toEqual(earlierRows);
    expect(report.counts.playbooks).toMatchObject({ updated: 0, removedInScape: 0 });
    expect(report.counts.noteVersions.removedInScape).toBe(0);
  });
});

describe('playbook mentions of a manager mission', () => {
  const missionAfterImporting = (input: { archivePlaybooks: boolean }) => {
    const { fixture, options } = fixtureWithAnUnconvertiblePlaybook();
    editScapeNotes(fixture, (db) => db.prepare("UPDATE notes SET content = 'Read list_playbooks first.' WHERE id = ?").run(MARKDOWN_NOTE_ID));
    addPlaybook(fixture, { id: 'pb-ccm', projectId: CCM_PROJECT_ID, nodes: [aManualStep()] });
    writeArguses(fixture, [anArgus()]);
    importScape({ ...options, ...input, managersRoot: join(fixture.workDir, 'managers') });
    return withTarget(options.home, (db) => (db.prepare('SELECT mission_text FROM managers WHERE session_id = ?').get(LEAD_ARGUS_ID) as { mission_text: string }).mission_text);
  };

  it('says the playbook stays in Scape and names no archive note by default', () => {
    const mission = missionAfterImporting({ archivePlaybooks: false });

    expect(mission).toContain('Read the playbook in Scape, where it stays');
    expect(mission).not.toContain('Playbooks (ex-Scape)');
  });

  it('points at the archive note when the archive is asked for', () => {
    const mission = missionAfterImporting({ archivePlaybooks: true });

    expect(mission).toContain('Read the "Playbooks (ex-Scape)" note');
  });

  const managerFixture = (buildFixture: () => ReturnType<typeof buildPlaybookFixture>) => {
    const { fixture, options } = buildFixture();
    editScapeNotes(fixture, (db) => db.prepare("UPDATE notes SET content = 'Read list_playbooks first.' WHERE id = ?").run(MARKDOWN_NOTE_ID));
    writeArguses(fixture, [anArgus()]);
    return { ...options, archivePlaybooks: true, managersRoot: join(fixture.workDir, 'managers') };
  };
  const storedMission = (home: string) =>
    withTarget(home, (db) => (db.prepare('SELECT mission_text FROM managers WHERE session_id = ?').get(LEAD_ARGUS_ID) as { mission_text: string }).mission_text);

  it('names no archive note for a project that has no playbook', () => {
    const options = managerFixture(buildPlaybookFixture);

    const report = importScape(options);

    expect(storedMission(options.home)).toContain('Read the playbook in Scape, where it stays');
    expect(storedMission(options.home)).not.toContain('Playbooks (ex-Scape)');
    expect(report.managerMissions[0]!.bytes).toBe(Buffer.byteLength(storedMission(options.home)));
  });

  it('names no archive note once the note is removed, and writes that once', () => {
    const options = managerFixture(() => {
      const playbook = buildPlaybookFixture();
      addPlaybook(playbook.fixture, { id: 'pb-ccm', projectId: CCM_PROJECT_ID, nodes: [aManualStep()] });
      return playbook;
    });
    importScape(options);
    expect(storedMission(options.home)).toContain('Playbooks (ex-Scape)');
    withTarget(options.home, (db) => db.exec("DELETE FROM notes WHERE id = project_id || '@scape-playbooks'"));

    const report = importScape(options);
    const again = importScape(options);

    expect(storedMission(options.home)).not.toContain('Playbooks (ex-Scape)');
    expect(report.counts.managers).toMatchObject({ updated: 1 });
    expect(again.counts.managers).toMatchObject({ updated: 0, alreadyPresent: 1 });
  });
});

describe('playbook archive: asked for', () => {
  it('writes the masked note and its version, and warns who can read it', () => {
    const { options } = fixtureWithAnUnconvertiblePlaybook();

    const report = importScape({ ...options, archivePlaybooks: true });

    const { notes, versions } = archiveRows(options.home);
    expect([notes.length, versions.length]).toEqual([1, 1]);
    expect(notes[0]!.body_md).toContain('nightly clean');
    expect(notes[0]!.body_md + versions[0]!.body_md).not.toContain(LITERAL);
    expect(report.counts.playbooks).toMatchObject({ expected: 2, written: 2, notConverted: 1 });
    expect(renderImportReport(report)).toContain(ARCHIVE_WARNING);
    expect(renderImportReport(report)).not.toContain('they stay in Scape');
  });
});
