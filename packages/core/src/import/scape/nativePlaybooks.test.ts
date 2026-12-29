import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { renderImportReport } from './importReport.js';
import { importScape } from './importScape.js';
import { addPlaybook, addTrigger, aManualStep, aStep, buildPlaybookFixture, withTarget } from './nativePlaybooks.testkit.js';
import { BACKLOG_STORE_ID, CCM_PROJECT_ID, TITLE_COLUMN_ID, editScapeNotes } from './scapeFixture.testkit.js';

describe('native playbook import: dry-run tally', () => {
  it('counts every cell by kind, the reason of each playbook left archived, and the triggers not imported', () => {
    const { fixture, options } = buildPlaybookFixture();
    addPlaybook(fixture, { id: 'pb-manual', nodes: [aManualStep()] });
    addPlaybook(fixture, { id: 'pb-shell', nodes: [aManualStep(), aStep('bash', { command: 'echo hi' })] });
    addPlaybook(fixture, { id: 'pb-odd', nodes: [aStep('manual', { prompt: 'Go' }, { fanOut: true })] });
    addTrigger(fixture, 'tr-wake');

    const report = importScape({ ...options, dryRun: true });

    expect(report.playbookImport).toEqual({
      cellKinds: { bash: 1, manual: 3 },
      archivedBecause: { 'unknown playbook step field fanOut': 1, 'unsupported cell kind bash': 1 },
      triggersNotImported: 1,
    });
    expect(renderImportReport(report)).toContain('- manual: 3');
    expect(renderImportReport(report)).toContain('- unsupported cell kind bash: 1');
    expect(renderImportReport(report)).toContain('1 Scape trigger(s) not imported');
    expect(existsSync(options.home)).toBe(false);
  });
});

const storedPlaybooks = (home: string) =>
  withTarget(home, (db) => db.prepare('SELECT id, name, origin, approved_digest, content_rev, flow_json FROM playbooks ORDER BY id').all());

describe('native playbook import: writing', () => {
  it('writes a playbook whose cells all convert, unapproved, and writes nothing the second time', () => {
    const { fixture, options } = buildPlaybookFixture();
    addPlaybook(fixture, { id: 'pb-manual', name: 'release check', nodes: [aManualStep(), aManualStep('Then ship')] });
    addPlaybook(fixture, { id: 'pb-shell', nodes: [aStep('bash', { command: 'echo hi' })] });

    const first = importScape(options);
    const second = importScape(options);

    expect(storedPlaybooks(options.home)).toEqual([expect.objectContaining({ id: 'pb-manual', name: 'release check', origin: 'imported', approved_digest: null, content_rev: 1 })]);
    expect(first.counts.nativePlaybooks).toMatchObject({ expected: 1, written: 1 });
    expect(first.counts.playbooks).toMatchObject({ expected: 2, notConverted: 1 });
    expect(second.counts.nativePlaybooks).toMatchObject({ alreadyPresent: 1, written: 0 });
    expect(Object.values(second.counts).every((counts) => counts.written === 0 && counts.updated === 0)).toBe(true);
  });

  it('declares every secret name as missing and copies no value', () => {
    const { fixture, options } = buildPlaybookFixture();
    const call = aStep('http', { method: 'GET', url: 'https://tracker.example.test/issues', auth: { type: 'bearer', token: '{{secret:TRACKER_TOKEN}}' } });
    const declarations = { type: 'playbook-inputs', inputs: [], secrets: [{ name: 'SPARE_TOKEN', value: 'NEVER_IMPORT_THIS_VALUE' }] };
    addPlaybook(fixture, { id: 'pb-http', nodes: [declarations, call], secrets: ['SPARE_TOKEN'] });

    const report = importScape(options);
    importScape(options);

    const refs = withTarget(options.home, (db) => db.prepare("SELECT name, status, set_at FROM secret_refs WHERE scope_kind = 'playbook' AND scope_id = 'pb-http' ORDER BY name").all());
    expect(refs).toEqual([{ name: 'SPARE_TOKEN', status: 'missing', set_at: null }, { name: 'TRACKER_TOKEN', status: 'missing', set_at: null }]);
    const everythingStored = JSON.stringify([storedPlaybooks(options.home), withTarget(options.home, (db) => db.prepare('SELECT body_md FROM notes').all()), report]);
    expect(everythingStored).not.toContain('NEVER_IMPORT_THIS_VALUE');
  });

  it.each([
    ['a command', aStep('bash', { command: 'ls' }), 'unsupported cell kind bash'],
    ['an LLM cell', aStep('claudePrompt', { prompt: 'Summarise' }), 'unsupported cell kind claudePrompt'],
    ['a tool call', aStep('scapeTool', { tool: 'list_notes', input: {} }), 'unsupported cell kind scapeTool'],
    ['an unknown argument', aStep('manual', { prompt: 'Go', sound: 'ding' }), 'invalid manual cell'],
    ['a literal credential', aStep('http', { method: 'GET', url: 'https://tracker.example.test', headers: { Authorization: 'Bearer abcdefghijklmnopqrstuvwxyz012345' } }), 'literal credential'],
    ['a table that is not imported', aStep('readFromStore', { storeID: 'no-such-table' }), 'table not imported'],
    ['a sub-playbook that stays archived', aStep('subPlaybook', { playbookId: 'pb-absent' }), 'sub-playbook not converted'],
  ])('keeps %s as inert archive only', (_name, step, reason) => {
    const { fixture, options } = buildPlaybookFixture();
    addPlaybook(fixture, { id: 'pb-refused', nodes: [step] });

    const report = importScape(options);

    expect(storedPlaybooks(options.home)).toEqual([]);
    expect(report.playbookImport.archivedBecause).toEqual({ [reason]: 1 });
    expect(report.counts.playbooks).toMatchObject({ written: 1, notConverted: 1 });
  });

  it('writes the store cells of an imported table and a playbook that calls a converted one', () => {
    const { fixture, options } = buildPlaybookFixture();
    const read = aStep('readFromStore', { storeID: BACKLOG_STORE_ID, whereColumnID: TITLE_COLUMN_ID, whereValue: 'Ship it' });
    addPlaybook(fixture, { id: 'pb-read', projectId: CCM_PROJECT_ID, nodes: [read] });
    addPlaybook(fixture, { id: 'pb-caller', projectId: CCM_PROJECT_ID, nodes: [aStep('subPlaybook', { playbookId: 'pb-read' })] });

    const report = importScape(options);

    expect(report.playbookImport.archivedBecause).toEqual({});
    expect(report.counts.nativePlaybooks).toMatchObject({ written: 2 });
  });

  it('withdraws the approval of a playbook changed in Scape', () => {
    const { fixture, options } = buildPlaybookFixture();
    addPlaybook(fixture, { id: 'pb-manual', nodes: [aManualStep()] });
    importScape(options);
    withTarget(options.home, (db) => db.exec("UPDATE playbooks SET approved_digest = 'digest', approved_by = 'human', approved_at = '2026-12-01T00:00:00.000Z'"));
    editScapeNotes(fixture, (db) => db.exec("UPDATE playbooks SET lexicalContent = replace(lexicalContent, 'Check the build', 'Check the release')"));

    const report = importScape(options);

    expect(report.counts.nativePlaybooks).toMatchObject({ updated: 1 });
    expect(storedPlaybooks(options.home)).toEqual([expect.objectContaining({ approved_digest: null, content_rev: 2, flow_json: expect.stringContaining('Check the release') })]);
  });

  it('keeps a playbook edited in OpenFleet and reports the conflict', () => {
    const { fixture, options } = buildPlaybookFixture();
    addPlaybook(fixture, { id: 'pb-manual', nodes: [aManualStep()] });
    importScape(options);
    withTarget(options.home, (db) => db.exec("UPDATE playbooks SET name = 'renamed here'"));

    const report = importScape(options);

    expect(report.counts.nativePlaybooks).toMatchObject({ conflict: 1, updated: 0 });
    expect(storedPlaybooks(options.home)).toEqual([expect.objectContaining({ name: 'renamed here' })]);
  });
});
