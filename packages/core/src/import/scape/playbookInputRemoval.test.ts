import { describe, expect, it } from 'vitest';
import { renderImportReport } from './importReport.js';
import { importScape } from './importScape.js';
import { addPlaybook, aManualStep, anInputsNode, aStep, buildPlaybookFixture, withTarget } from './nativePlaybooks.testkit.js';
import { editScapeNotes, type ScapeFixture } from './scapeFixture.testkit.js';

const BRANCH = { name: 'branch' };
const condition = { lhs: 'inputs.branch', op: 'eq', rhs: 'main' };
const waiting = [aStep('waitFor', { predicate: [condition] })];

const approvedAndArmed = `UPDATE playbooks SET approved_digest = 'digest', approved_by = 'human', approved_at = '2026-12-01T00:00:00.000Z';
  INSERT INTO triggers (id, project_id, title, when_json, conditions_json, run_json, policy_json, content_rev, armed_at, approved_rev, approved_graph_digest, created_at, updated_at)
  SELECT 'tr-armed', project_id, 'wake', '{}', '[]', json_object('playbookId', id), '{}', 1, '2026-12-01T00:00:00.000Z', 1, 'graph', created_at, updated_at FROM playbooks WHERE id = 'pb'`;

const removeInputsInScape = (fixture: ScapeFixture, nodes: unknown[]) =>
  editScapeNotes(fixture, (db) => db.prepare("UPDATE playbooks SET lexicalContent = ? WHERE id = 'pb'").run(JSON.stringify({ root: { type: 'root', children: nodes } })));

/** A playbook imported with the input "branch", approved and armed, whose source then declares no input. */
function importThenRemoveTheInput(steps: unknown[]) {
  const playbook = buildPlaybookFixture();
  addPlaybook(playbook.fixture, { id: 'pb', nodes: [anInputsNode([BRANCH]), ...steps] });
  importScape(playbook.options);
  withTarget(playbook.options.home, (db) => db.exec(approvedAndArmed));
  removeInputsInScape(playbook.fixture, steps);
  return playbook;
}

const stored = (home: string, id = 'pb') =>
  withTarget(home, (db) => db.prepare('SELECT inputs_json, approved_digest, content_rev FROM playbooks WHERE id = ?').get(id)) as { inputs_json: string; approved_digest: string | null; content_rev: number };
const armedAt = (home: string) => withTarget(home, (db) => db.prepare('SELECT armed_at FROM triggers').get()) as { armed_at: string | null };

describe('a re-import that removes an input a cell still reads', () => {
  it.each([
    ['the predicate of a waitFor', waiting],
    ['the condition of an edge', [aStep('manual', { prompt: 'a' }, { id: 'first', next: [{ to: 'c2', when: [condition] }] }), aManualStep()]],
    ['the list of a forEach edge', [aStep('manual', { prompt: 'a' }, { id: 'first', next: [{ to: 'c2', forEach: 'inputs.branch' }] }), aManualStep()]],
    ['the predicate of a retry', [aStep('http', { method: 'GET', url:'https://tracker.example.test/' }, { retry: { maxAttempts: 2, backoffMs: 0, until: [condition] } })]],
  ])('keeps the stored content and withdraws its approval when %s reads it', (_read, steps) => {
    const { options } = importThenRemoveTheInput(steps);

    const report = importScape(options);
    const again = importScape(options);

    expect(report.playbookImport.unconverted).toEqual([{ name: 'pb', reason: 'refused: unknown_token' }]);
    expect(report.counts.nativePlaybooks).toMatchObject({ updated: 1 });
    expect(again.counts.nativePlaybooks).toMatchObject({ updated: 0, alreadyPresent: 1 });
    expect(stored(options.home)).toMatchObject({ inputs_json: expect.stringContaining('branch'), approved_digest: null, content_rev: 2 });
    expect(armedAt(options.home)).toEqual({ armed_at: null });
  });

  it('reports the same refusal on a dry run, which changes nothing', () => {
    const { options } = importThenRemoveTheInput(waiting);

    const report = importScape({ ...options, dryRun: true });

    expect(report.playbookImport.notConvertedBecause).toEqual({ 'refused: unknown_token': 1 });
    expect(stored(options.home)).toMatchObject({ approved_digest: 'digest', content_rev: 1 });
  });

  it('lists the playbook as not converted in the archive and leaves its callers unconverted', () => {
    const { fixture, options } = buildPlaybookFixture();
    addPlaybook(fixture, { id: 'pb', nodes: [anInputsNode([BRANCH]), ...waiting] });
    addPlaybook(fixture, { id: 'pb-caller', nodes: [aStep('subPlaybook', { playbookId: 'pb' })] });
    importScape(options);
    removeInputsInScape(fixture, waiting);

    const report = importScape({ ...options, archivePlaybooks: true });
    const archive = withTarget(options.home, (db) => db.prepare("SELECT body_md FROM notes WHERE body_md LIKE '%ex-Scape%'").get()) as { body_md: string };

    expect(report.playbookImport.notConvertedBecause).toEqual({ 'refused: unknown_token': 1, 'sub-playbook not converted': 1 });
    expect(archive.body_md).toContain('[non converti: playbook]');
    expect(renderImportReport(report)).toContain('- refused: unknown_token: 1');
  });

  it('reports a conflict for a playbook also edited in OpenFleet', () => {
    const { options } = importThenRemoveTheInput(waiting);
    withTarget(options.home, (db) => db.exec("UPDATE playbooks SET name = 'renamed here'"));

    const report = importScape(options);

    expect(report.counts.nativePlaybooks).toMatchObject({ conflict: 1, updated: 0 });
    expect(stored(options.home)).toMatchObject({ approved_digest: 'digest' });
  });

  it('installs the removal of an input no cell reads any more', () => {
    const { fixture, options } = buildPlaybookFixture();
    addPlaybook(fixture, { id: 'pb', nodes: [anInputsNode([BRANCH]), ...waiting] });
    importScape(options);
    removeInputsInScape(fixture, [aManualStep()]);

    const report = importScape(options);

    expect(report.playbookImport.unconverted).toEqual([]);
    expect(stored(options.home)).toMatchObject({ inputs_json: '[]' });
  });
});
