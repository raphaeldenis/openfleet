import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { renderImportReport } from './importReport.js';
import { importScape } from './importScape.js';
import { maskedLiteralCredentials } from './literalCredentials.js';
import { addPlaybook, addTrigger, aManualStep, anInputsNode, aStep,buildPlaybookFixture, withTarget } from './nativePlaybooks.testkit.js';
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
      notConvertedBecause: { 'unknown playbook step field fanOut': 1, 'unsupported cell kind bash': 1 },
      unconverted: [{ name: 'pb-odd', reason: 'unknown playbook step field fanOut' }, { name: 'pb-shell', reason: 'unsupported cell kind bash' }],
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
  ])('leaves %s unconverted', (_name, step, reason) => {
    const { fixture, options } = buildPlaybookFixture();
    addPlaybook(fixture, { id: 'pb-refused', nodes: [step] });

    const report = importScape(options);

    expect(storedPlaybooks(options.home)).toEqual([]);
    expect(report.playbookImport.notConvertedBecause).toEqual({ [reason]: 1 });
    expect(report.counts.playbooks).toMatchObject({ expected: 1, written: 0, notConverted: 1 });
  });

  const anHttpStep = (args: Record<string, unknown>) => aStep('http', { method: 'GET', url: 'https://tracker.example.test/issues', ...args });
  const LITERAL = 'syntheticValue123';

  it.each([
    ['an unlisted header', { headers: { 'X-JFrog-Art-Api': LITERAL } }],
    ['a literal behind a secret reference', { headers: { 'X-Api-Key': `${LITERAL}{{secret:TRACKER_TOKEN}}` } }],
    ['a header filled from an input', { headers: { 'X-Api-Key': '{{inputs.apiKey}}' } }],
    ['a bearer token', { auth: { type: 'bearer', token: LITERAL } }],
    ['a basic password', { auth: { type: 'basic', username: 'ci-bot', password: LITERAL } }],
    ['URL userinfo', { url: `https://ci-bot:${LITERAL}@tracker.example.test/issues` }],
    ['URL userinfo without a password', { url: `https://${LITERAL}@tracker.example.test/issues` }],
    ['a query parameter', { url: `https://tracker.example.test/issues?page=2&key=${LITERAL}` }],
    ['a query parameter spelled with escapes', { url: `https://tracker.example.test/issues?%73ig=${LITERAL}` }],
    ['a query parameter of a templated URL', { url: `{{inputs.base}}/issues?access_key=${LITERAL}` }],
  ])('leaves a literal value in %s unconverted and never prints it', (_name, args) => {
    const { fixture, options } = buildPlaybookFixture();
    addPlaybook(fixture, { id: 'pb-literal', nodes: [anInputsNode([{ name: 'apiKey' }, { name: 'base' }]), anHttpStep(args)] });

    const report = importArchiving(options);

    expect(storedPlaybooks(options.home)).toEqual([]);
    expect(report.playbookImport.notConvertedBecause).toEqual({ 'literal credential': 1 });
    expect(JSON.stringify(report) + renderImportReport(report)).not.toContain(LITERAL);
    expect(archivedBodies(options.home)).toHaveLength(2);
    expect(archivedBodies(options.home).join('\n')).not.toContain(LITERAL);
  });

  const archivedBodies = (home: string) =>
    withTarget(home, (db) => db.prepare('SELECT body_md FROM notes UNION ALL SELECT body_md FROM note_versions').all() as { body_md: string }[])
      .map((row) => row.body_md)
      .filter((body) => body.includes('ex-Scape'));
  const importArchiving = (options: Parameters<typeof importScape>[0]) => importScape({ ...options, archivePlaybooks: true });

  it.each([
    ['headers of a kind never converted', aStep('webhook', { request: { headers: { 'X-Api-Key': LITERAL } } })],
    ['headers that are not a map', anHttpStep({ headers: [{ name: 'X-Api-Key', value: LITERAL }] })],
    ['a URL with userinfo inside a command', aStep('bash', { command: `git clone https://ci-bot:${LITERAL}@git.example.test/repo` })],
    ['a query key inside a command', aStep('bash', { command: `curl 'https://tracker.example.test/issues?key=${LITERAL}'` })],
    ['a paragraph', { type: 'paragraph', children: [{ type: 'text', text: `See https://tracker.example.test/issues?sig=${LITERAL}` }] }],
    ['a step label', aStep('bash', { command: 'ls' }, { label: `Authorization: Bearer ${LITERAL}` })],
  ])('leaves a literal credential in %s out of the archive', (_name, node) => {
    const { fixture, options } = buildPlaybookFixture();
    addPlaybook(fixture, { id: 'pb-literal', nodes: [node] });

    importArchiving(options);

    expect(archivedBodies(options.home)).toHaveLength(2);
    expect(archivedBodies(options.home).join('\n')).not.toContain(LITERAL);
  });

  it.each([
    ['an object under the auth type', { auth: { type: { request: { HeAdErS: { 'X-Private': LITERAL } } } } }],
    ['an object under a safe header', { headers: { Accept: { nested: LITERAL } } }],
    ['an array under a safe header in mixed case', { HEADERS: { aCcEpT: [LITERAL] } }],
    ['a safe header name inside the auth type', { Auth: { type: [{ headers: { accept: LITERAL } }] } }],
    ['an object under a basic username', { auth: { type: 'basic', username: { value: LITERAL }, password: '{{secret:TRACKER_PASSWORD}}' } }],
    ['a list of header maps', { requests: [{ Headers: [{ Accept: { value: LITERAL } }] }] }],
  ])('masks a literal in %s in the note and in its version', (_name, args) => {
    const { fixture, options } = buildPlaybookFixture();
    addPlaybook(fixture, { id: 'pb-nested', nodes: [aStep('webhook', args)] });

    importArchiving(options);

    expect(archivedBodies(options.home)).toHaveLength(2);
    expect(archivedBodies(options.home).join('\n')).not.toContain(LITERAL);
  });

  const archiveOfACommandCalling = (query: string) => {
    const { fixture, options } = buildPlaybookFixture();
    addPlaybook(fixture, { id: 'pb-query', nodes: [aStep('bash', { command: `curl 'https://tracker.example.test/issues?${query}'` })] });
    importArchiving(options);
    return archivedBodies(options.home).join('\n');
  };

  it.each(['auth', 'sig', 'signature', 'token', 'key', 'secret', 'password', 'access_token', 'accessToken', 'api_key', 'apikey', 'x-amz-signature', 'AWSAccessKeyId', 'clientsecret', 'code', 'appkey', 'authcode', 'PHPSESSID', 'sign', 'masterkey'])(
    'masks a URL with a literal in the %s parameter',
    (parameter) => {
      expect(archiveOfACommandCalling(`${parameter}=${LITERAL}`)).not.toContain(LITERAL);
    },
  );

  it.each(['author', 'design', 'assignee', 'monkey', 'passenger','country_code'])('keeps a URL with a %s parameter readable', (parameter) => {
    expect(archiveOfACommandCalling(`${parameter}=alice`)).toContain(`${parameter}=alice`);
  });

  it('reads a very long word without a URL in linear time', () => {
    const word = 'QUJD'.repeat(25_000);
    const startedAt = performance.now();

    expect(maskedLiteralCredentials(word)).toBe(word);

    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });

  it('keeps safe headers, secret references and ordinary parameters readable in the archive', () => {
    const { fixture, options } = buildPlaybookFixture();
    const headers = { Accept: 'application/json', 'X-Api-Key': '{{secret:TRACKER_KEY}}' };
    addPlaybook(fixture, { id: 'pb-safe', nodes: [anHttpStep({ url: 'https://tracker.example.test/issues?state=open', headers })] });

    importArchiving(options);

    const body = archivedBodies(options.home)[0]!;
    expect(body).toContain('application/json');
    expect(body).toContain('{{secret:TRACKER_KEY}}');
    expect(body).toContain('https://tracker.example.test/issues?state=open');
  });

  it('converts known-safe literal headers, secret references and ordinary query parameters', () => {
    const { fixture, options } = buildPlaybookFixture();
    const headers = { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'release-check', 'X-Api-Key': '{{secret:TRACKER_KEY}}', 'X-Auth': 'Token {{secret:TRACKER_TOKEN}}' };
    const step = anHttpStep({ url: 'https://tracker.example.test/issues?state=open&page=2', headers, auth: { type: 'basic', username: 'ci-bot', password: '{{secret:TRACKER_PASSWORD}}' } });
    addPlaybook(fixture, { id: 'pb-safe', nodes: [step] });

    const report = importScape(options);

    expect(report.playbookImport.notConvertedBecause).toEqual({});
    expect(report.counts.nativePlaybooks).toMatchObject({ written: 1 });
  });

  it.each([
    ['a kind that is a list', aStep(['manual'] as unknown as string, { prompt: 'Go' }), 'unsupported cell kind other'],
    ['a kind with no callable toString', aStep({ toString: 1 } as unknown as string, { prompt: 'Go' }), 'unsupported cell kind other'],
    ['a node type with no callable toString', { type: { toString: 1 } }, 'unknown node other'],
  ])('leaves %s unconverted and imports the rest of the batch', (_name, node, reason) => {
    const { fixture, options } = buildPlaybookFixture();
    addPlaybook(fixture, { id: 'pb-malformed', nodes: [node, aManualStep()] });
    addPlaybook(fixture, { id: 'pb-manual', nodes: [aManualStep()] });

    const report = importScape(options);

    expect(storedPlaybooks(options.home)).toEqual([expect.objectContaining({ id: 'pb-manual' })]);
    expect(report.playbookImport.notConvertedBecause).toEqual({ [reason]: 1 });
  });

  const armedAndApproved = `UPDATE playbooks SET approved_digest = 'digest', approved_by = 'human', approved_at = '2026-12-01T00:00:00.000Z';
    INSERT INTO triggers (id, project_id, title, when_json, conditions_json, run_json, policy_json, content_rev, armed_at, approved_rev, approved_graph_digest, created_at, updated_at)
    SELECT 'tr-armed', project_id, 'wake', '{}', '[]', json_object('playbookId', id), '{}', 1, '2026-12-01T00:00:00.000Z', 1, 'graph', created_at, updated_at FROM playbooks`;
  const storedTriggers = (home: string) => withTarget(home, (db) => db.prepare('SELECT armed_at, approved_graph_digest FROM triggers').all());
  const importApprovedThenChangeInScape = (change: string) => {
    const playbook = buildPlaybookFixture();
    addPlaybook(playbook.fixture, { id: 'pb-manual', nodes: [aManualStep()] });
    importScape(playbook.options);
    withTarget(playbook.options.home, (db) => db.exec(armedAndApproved));
    editScapeNotes(playbook.fixture, (db) => db.exec(change));
    return playbook;
  };

  it.each([
    ['a shell command', `UPDATE playbooks SET lexicalContent = replace(lexicalContent, '"kind":"manual"', '"kind":"bash"')`],
    ['unreadable content', "UPDATE playbooks SET lexicalContent = 'not json'"],
  ])('withdraws approval and disarms the triggers of a playbook changed in Scape to %s', (_name, change) => {
    const { options } = importApprovedThenChangeInScape(change);

    const report = importScape(options);
    const again = importScape(options);

    expect(report.counts.nativePlaybooks).toMatchObject({ updated: 1 });
    expect(again.counts.nativePlaybooks).toMatchObject({ updated: 0, alreadyPresent: 1 });
    expect(storedPlaybooks(options.home)).toEqual([expect.objectContaining({ approved_digest: null, content_rev: 2, flow_json: expect.stringContaining('Check the build') })]);
    expect(storedTriggers(options.home)).toEqual([{ armed_at: null, approved_graph_digest: null }]);
  });

  it('reports a conflict for a locally edited playbook that no longer converts', () => {
    const { options } = importApprovedThenChangeInScape("UPDATE playbooks SET lexicalContent = 'not json'");
    withTarget(options.home, (db) => db.exec("UPDATE playbooks SET name = 'renamed here'"));

    const report = importScape(options);

    expect(report.counts.nativePlaybooks).toMatchObject({ conflict: 1, updated: 0 });
    expect(storedPlaybooks(options.home)).toEqual([expect.objectContaining({ name: 'renamed here', approved_digest: 'digest' })]);
  });

  it('removes on reimport only the secret declarations the import made', () => {
    const { fixture, options } = buildPlaybookFixture();
    addPlaybook(fixture, { id: 'pb-manual', nodes: [aManualStep()], secrets: ['SCAPE_TOKEN'] });
    importScape(options);
    withTarget(options.home, (db) => db.exec("INSERT INTO secret_refs (id, scope_kind, scope_id, name, status) VALUES ('local', 'playbook', 'pb-manual', 'LOCAL_TOKEN', 'missing')"));
    editScapeNotes(fixture, (db) => db.exec("UPDATE playbooks SET secrets = '[]'"));

    importScape(options);

    expect(withTarget(options.home, (db) => db.prepare('SELECT name FROM secret_refs').all())).toEqual([{ name: 'LOCAL_TOKEN' }]);
  });

  it('leaves a secret declared again in OpenFleet after an import removed its own', () => {
    const { fixture, options } = buildPlaybookFixture();
    addPlaybook(fixture, { id: 'pb-manual', nodes: [aManualStep()], secrets: ['SCAPE_TOKEN'] });
    importScape(options);
    editScapeNotes(fixture, (db) => db.exec("UPDATE playbooks SET secrets = '[]'"));
    importScape(options);
    withTarget(options.home, (db) => db.exec("INSERT INTO secret_refs (id, scope_kind, scope_id, name, status) VALUES ('local', 'playbook', 'pb-manual', 'SCAPE_TOKEN', 'missing')"));

    importScape(options);

    expect(withTarget(options.home, (db) => db.prepare('SELECT name FROM secret_refs').all())).toEqual([{ name: 'SCAPE_TOKEN' }]);
  });

  it.each(['{', 'syntheticValue123'])('keeps a playbook whose secrets column is %s archived and imports the rest', (secretsColumn) => {
    const { fixture, options } = buildPlaybookFixture();
    addPlaybook(fixture, { id: 'pb-bad', nodes: [aManualStep()] });
    addPlaybook(fixture, { id: 'pb-manual', nodes: [aManualStep()] });
    editScapeNotes(fixture, (db) => db.prepare("UPDATE playbooks SET secrets = ? WHERE id = 'pb-bad'").run(secretsColumn));

    const report = importArchiving(options);

    expect(storedPlaybooks(options.home)).toEqual([expect.objectContaining({ id: 'pb-manual' })]);
    expect(report.playbookImport.notConvertedBecause).toEqual({ 'invalid secrets': 1 });
    expect(archivedBodies(options.home)[0]).toContain('pb-bad');
    expect(archivedBodies(options.home).join('\n') + renderImportReport(report)).not.toContain('syntheticValue123');
  });

  it.each([
    ['changed in Scape so that it no longer converts', "UPDATE playbooks SET lexicalContent = 'not json'"],
    ['unchanged in Scape', 'SELECT 1'],
  ])('names as still approved and armed a playbook edited in OpenFleet and %s', (_name, change) => {
    const { options } = importApprovedThenChangeInScape(change);
    withTarget(options.home, (db) => db.exec("UPDATE playbooks SET name = 'renamed here'"));

    const report = importScape(options);

    expect(renderImportReport(report)).toContain('- renamed here — still approved and armed: changed in OpenFleet');
  });

  it('names as still approved and armed a playbook deleted in Scape, and leaves it so', () => {
    const { options } = importApprovedThenChangeInScape("DELETE FROM project_items WHERE id = 'pb-manual'; DELETE FROM playbooks WHERE id = 'pb-manual'");

    const report = importScape(options);

    expect(renderImportReport(report)).toContain('- pb-manual — still approved and armed: deleted in Scape');
    expect(storedPlaybooks(options.home)).toEqual([expect.objectContaining({ approved_digest: 'digest' })]);
    expect(storedTriggers(options.home)).toEqual([{ armed_at: '2026-12-01T00:00:00.000Z', approved_graph_digest: 'graph' }]);
  });

  it('names no playbook that is neither approved nor armed', () => {
    const { fixture, options } = buildPlaybookFixture();
    addPlaybook(fixture, { id: 'pb-manual', nodes: [aManualStep()] });
    importScape(options);
    withTarget(options.home, (db) => db.exec("UPDATE playbooks SET name = 'renamed here'"));

    const report = importScape(options);

    expect(report.playbooksStillApprovedOrArmed).toEqual([]);
  });

  it('writes the store cells of an imported table and a playbook that calls a converted one', () => {
    const { fixture, options } = buildPlaybookFixture();
    const read = aStep('readFromStore', { storeID: BACKLOG_STORE_ID, whereColumnID: TITLE_COLUMN_ID, whereValue: 'Ship it' });
    addPlaybook(fixture, { id: 'pb-read', projectId: CCM_PROJECT_ID, nodes: [read] });
    addPlaybook(fixture, { id: 'pb-caller', projectId: CCM_PROJECT_ID, nodes: [aStep('subPlaybook', { playbookId: 'pb-read' })] });

    const report = importScape(options);

    expect(report.playbookImport.notConvertedBecause).toEqual({});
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

describe('native playbook import: a "{{" that opens no token', () => {
  it.each([
    ['left open', 'Read {{ the log'],
    ['naming an input that is not declared', 'Read {{inputs.log}}'],
  ])('leaves a playbook with a "{{" %s unconverted, counted and listed with its reason code', (_name, prompt) => {
    const { fixture, options } = buildPlaybookFixture();
    addPlaybook(fixture, { id: 'pb-braces', nodes: [aManualStep(prompt)] });

    const report = importScape(options);

    expect(storedPlaybooks(options.home)).toEqual([]);
    expect(report.playbookImport.unconverted).toEqual([{ name: 'pb-braces', reason: 'refused: unknown_token' }]);
    expect(report.playbookImport.notConvertedBecause).toEqual({ 'refused: unknown_token': 1 });
  });

  it('writes an escaped opening as it stands', () => {
    const { fixture, options } = buildPlaybookFixture();
    addPlaybook(fixture, { id: 'pb-escaped', nodes: [aManualStep('Read {{open}} the log')] });

    importScape(options);

    expect(storedPlaybooks(options.home)).toEqual([expect.objectContaining({ id: 'pb-escaped', flow_json: expect.stringContaining('Read {{open}} the log') })]);
  });
});
