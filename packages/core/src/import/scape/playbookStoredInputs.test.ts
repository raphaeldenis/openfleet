import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderImportReport } from './importReport.js';
import { importScape } from './importScape.js';
import { addPlaybook, aManualStep, buildPlaybookFixture, withTarget } from './nativePlaybooks.testkit.js';
import { CCM_PROJECT_ID } from './scapeFixture.testkit.js';

/** What another writer does to the home after the plan read it and before the import writes. */
const concurrently = vi.hoisted(() => ({ change: undefined as (() => void) | undefined }));

vi.mock('./scapeTarget.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./scapeTarget.js')>();
  return { ...original, openWritableTarget: (home: string) => { concurrently.change?.(); return original.openWritableTarget(home); } };
});

afterEach(() => { concurrently.change = undefined; });

const STORED_SECRET_TEXT = 'zq-stored-content';

const corruptTheInputsOf = (home: string, id: string) =>
  withTarget(home, (db) => db.prepare('UPDATE playbooks SET inputs_json = ? WHERE id = ?').run(STORED_SECRET_TEXT, id));

const storedPlaybooks = (home: string) => withTarget(home, (db) => db.prepare('SELECT id, inputs_json, content_rev FROM playbooks ORDER BY id').all());

describe('a re-import overlapping another write', () => {
  it.each([
    ['adds an input to a playbook about to be written', '[{"name":"branch","type":"string"}]'],
    ['leaves the inputs of a playbook unreadable', STORED_SECRET_TEXT],
  ])('writes nothing when the other write %s', (_change, inputsJson) => {
    const { fixture, options } = buildPlaybookFixture();
    addPlaybook(fixture, { id: 'pb', nodes: [aManualStep()] });
    importScape(options);
    addPlaybook(fixture, { id: 'pb-new', nodes: [aManualStep()] });
    concurrently.change = () => withTarget(options.home, (db) => db.prepare("UPDATE playbooks SET inputs_json = ? WHERE id = 'pb'").run(inputsJson));

    expect(() => importScape(options)).toThrow(expect.objectContaining({ code: 'IMPORT_WRITE_FAILED', message: expect.not.stringContaining(STORED_SECRET_TEXT) }));

    expect(storedPlaybooks(options.home)).toEqual([{ id: 'pb', inputs_json: inputsJson, content_rev: 1 }]);
  });
});

describe('a re-import over an unreadable stored playbook', () => {
  it('does not read a playbook outside the import', () => {
    const { fixture, options } = buildPlaybookFixture();
    addPlaybook(fixture, { id: 'pb', nodes: [aManualStep()] });
    addPlaybook(fixture, { id: 'pb-elsewhere', nodes: [aManualStep()], projectId: CCM_PROJECT_ID });
    importScape(options);
    corruptTheInputsOf(options.home, 'pb-elsewhere');

    const report = importScape({ ...options, projectName: 'openfleet' });

    expect(report.playbookImport.unconverted).toEqual([]);
  });

  it('fails only that playbook, without quoting what it stores', () => {
    const { fixture, options } = buildPlaybookFixture();
    addPlaybook(fixture, { id: 'pb', nodes: [aManualStep()] });
    importScape(options);
    corruptTheInputsOf(options.home, 'pb');
    addPlaybook(fixture, { id: 'pb-new', nodes: [aManualStep()] });

    const report = importScape(options);

    expect(report.playbookImport.unconverted).toEqual([{ name: 'pb', reason: 'unreadable stored playbook' }]);
    expect(report.counts.nativePlaybooks).toMatchObject({ written: 1, conflict: 1 });
    expect(renderImportReport(report)).not.toContain(STORED_SECRET_TEXT);
  });
});
