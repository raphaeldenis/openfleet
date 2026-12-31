import { describe, expect, it } from 'vitest';
import { importScape } from './importScape.js';
import { addPlaybook, aStep, buildPlaybookFixture, withTarget } from './nativePlaybooks.testkit.js';
import { aGrant, anArgus, writeArguses } from './scapeArguses.testkit.js';
import { BACKLOG_STORE_ID, CCM_PROJECT_ID, editScapeNotes } from './scapeFixture.testkit.js';

const SAME_NAME_STORE_ID = 'S0000009-0000-0000-0000-000000000009';
const PLAYBOOK_ID = 'pb-read';

function setup() {
  const { fixture, options } = buildPlaybookFixture();
  const addScapeTable = (name: string) => editScapeNotes(fixture, (db) => {
    db.prepare('INSERT INTO data_store_meta (id, projectID, displayName, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)').run(SAME_NAME_STORE_ID, CCM_PROJECT_ID, name, '2026-09-14 14:00:00.000', '2026-09-14 14:00:00.000');
  });
  const addReadingPlaybook = (storeId: string) => addPlaybook(fixture, { id: PLAYBOOK_ID, projectId: CCM_PROJECT_ID, nodes: [aStep('readFromStore', { storeID: storeId })] });
  const repointPlaybook = (from: string, to: string) => editScapeNotes(fixture, (db) => {
    db.prepare('UPDATE playbooks SET lexicalContent = replace(lexicalContent, ?, ?)').run(from, to);
  });
  const approvePlaybooks = () => withTarget(options.home, (db) => {
    db.exec("UPDATE playbooks SET approved_digest = 'digest', approved_by = 'human', approved_at = '2026-12-01T00:00:00.000Z'");
  });
  const storedPlaybooks = () => withTarget(options.home, (db) => db.prepare('SELECT approved_digest, flow_json FROM playbooks').all());
  const run = () => importScape(options);
  return { fixture, run, addScapeTable, addReadingPlaybook, repointPlaybook, approvePlaybooks, storedPlaybooks };
}

describe('a table refused because its name is taken', () => {
  it('leaves a playbook reading it unconverted', () => {
    const context = setup();
    // BACKLOG is written before backlog, which is refused.
    context.addScapeTable('BACKLOG');
    context.addReadingPlaybook(BACKLOG_STORE_ID);

    const report = context.run();

    expect(report.playbookImport.notConvertedBecause).toEqual({ 'table not imported': 1 });
    expect(context.storedPlaybooks()).toEqual([]);
  });

  it('withdraws the approval of an imported playbook repointed to it and keeps its content', () => {
    const context = setup();
    context.addReadingPlaybook(BACKLOG_STORE_ID);
    context.run();
    context.approvePlaybooks();
    context.addScapeTable('Backlog');
    context.repointPlaybook(BACKLOG_STORE_ID, SAME_NAME_STORE_ID);

    const report = context.run();

    expect(report.playbookImport.notConvertedBecause).toEqual({ 'table not imported': 1 });
    expect(context.storedPlaybooks()).toEqual([{ approved_digest: null, flow_json: expect.stringContaining(BACKLOG_STORE_ID) }]);
  });

  it('counts the manager granted it as not converted', () => {
    const context = setup();
    context.addScapeTable('BACKLOG');
    writeArguses(context.fixture, [anArgus({ resourceGrants: [aGrant({ resourceType: 'dataStore', resourceId: BACKLOG_STORE_ID, access: 'read' })] })]);

    const report = context.run();

    expect(report.counts.managers).toMatchObject({ written: 1, notConverted: 1 });
  });
});
