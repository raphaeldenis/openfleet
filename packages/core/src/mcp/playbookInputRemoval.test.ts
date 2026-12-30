import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OWN_PROJECT_ID, startGovernanceFixture, type GovernanceFixture } from '../governance/governanceQueue.testkit.js';

type Client = Awaited<ReturnType<GovernanceFixture['connect']>>;
type Playbook = { id: string; contentRev: number; inputs: { name: string }[] };
type Cell = Record<string, unknown>;

let fixture: GovernanceFixture;
let lead: Client;
beforeEach(async () => {
  fixture = await startGovernanceFixture();
  lead = await fixture.connect(fixture.lead.id);
});
afterEach(async () => { await fixture.close(); });

const call = async (name: string, args: Record<string, unknown>) => {
  const result = await lead.callTool({ name, arguments: args });
  return { isError: result.isError === true, text: (result.content as { text: string }[])[0]!.text };
};
const api = (path: string, method: string, body?: unknown) => fixture.api(path, { method, ...(body !== undefined && { body: JSON.stringify(body) }) });

const BRANCH = { name: 'branch', type: 'string' };
const SPARE = { name: 'spare', type: 'string' };
const script = (id: string, args: string[], extra: Cell = {}): Cell => ({ id, kind: 'script', program: 'scripts/verify.sh', args, ...extra });
const created = async (cells: Cell[], inputs: Cell[] = [BRANCH, SPARE]) =>
  (await (await api('/api/playbooks', 'POST', { projectId: OWN_PROJECT_ID, name: 'P', inputs, cells })).json()) as Playbook;
const stored = async (id: string) => (await (await api(`/api/playbooks/${id}`, 'GET')).json()) as Playbook;
const inputNamesOf = async (id: string) => (await stored(id)).inputs.map((input) => input.name);
const setInputs = (playbook: Playbook, inputs: Cell[], expectedRev = 1) => call('set_playbook_inputs', { playbook: playbook.id, inputs, expected_rev: expectedRev });
/** Stores a content past the write checks, as a playbook saved before they refused it. */
const plant = (id: string, { inputs, cells }: { inputs: Cell[]; cells: Cell[] }) =>
  fixture.db.prepare('UPDATE playbooks SET inputs_json = ?, flow_json = ? WHERE id = ?').run(JSON.stringify(inputs), JSON.stringify({ cells }), id);

const condition = { lhs: 'inputs.branch', op: 'eq', rhs: 'main' };

describe('a write that removes an input a cell still reads', () => {
  it('is refused by set_playbook_inputs, which names every cell that reads it and changes nothing', async () => {
    const playbook = await created([
      script('build', ['{{inputs.branch}}']),
      { id: 'ask', kind: 'manual', prompt: 'ship {{inputs.branch}}? private-words' },
      script('other', ['{{inputs.spare}}']),
    ]);

    const refused = await setInputs(playbook, [SPARE]);

    expect(refused.text).toMatch(/^error unknown_token: .*"branch".*cell build, field args; cell ask, field prompt/);
    expect(refused.text).not.toContain('cell other');
    expect(refused.text).not.toContain('private-words');
    expect(await stored(playbook.id)).toMatchObject({ contentRev: 1, inputs: [{ name: 'branch' }, { name: 'spare' }] });
  });

  it.each([
    ['the condition of an edge', 'next', [script('first', [], { next: [{ to: 'last', when: [condition] }] }), script('last', [])]],
    ['the list of a forEach edge', 'next', [script('first', [], { next: [{ to: 'last', forEach: 'inputs.branch' }] }), script('last', ['{{item}}'])]],
    ['the predicate of a retry', 'retry', [script('first', [], { retry: { maxAttempts: 2, backoffMs: 0, until: [condition] } })]],
    ['the predicate of a waitFor', 'predicate', [{ id: 'first', kind: 'waitFor', predicate: [condition] }]],
  ])('is refused when the input is read by %s', async (_read, field, cells) => {
    const playbook = await created(cells);

    const refused = await setInputs(playbook, [SPARE]);

    expect(refused.text).toMatch(new RegExp(`^error unknown_token: .*"branch".*cell first, field ${field}`));
  });

  it('is refused when the input is renamed', async () => {
    const playbook = await created([script('build', ['{{inputs.branch.name}}'])]);

    const refused = await setInputs(playbook, [{ name: 'ref', type: 'string' }, SPARE]);

    expect(refused.text).toMatch(/^error unknown_token: .*"branch".*cell build, field args/);
    expect(refused.text).toContain('To rename an input, declare the new name first, then change those cells, then remove the old name.');
  });

  it('is refused by the REST replacement the desktop uses', async () => {
    const playbook = await created([script('build', ['{{inputs.branch}}'])]);

    const refused = await api(`/api/playbooks/${playbook.id}`, 'PUT', { expectedRev: 1, inputs: [SPARE] });

    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: 'unknown_token', message: expect.stringContaining('cell build, field args') });
    expect(await inputNamesOf(playbook.id)).toEqual(['branch', 'spare']);
  });

  it('is refused by both restores of a kept version', async () => {
    const playbook = await created([script('build', [])], []);
    plant(playbook.id, { inputs: [], cells: [script('build', [], { env: {}, next: [{ to: 'build', when: [condition] }], retry: { maxAttempts: 2, backoffMs: 0, until: [] } })] });
    await api(`/api/playbooks/${playbook.id}`, 'PUT', { expectedRev: 1, inputs: [BRANCH] });

    const restoredByTheDesktop = await api(`/api/playbooks/${playbook.id}/versions/1/restore`, 'POST', { expectedRev: 2 });
    const restoredByTheAgent = await call('restore_playbook_version', { playbook: playbook.id, rev: 1, expected_rev: 2 });

    expect(await restoredByTheDesktop.json()).toMatchObject({ error: 'unknown_token', message: expect.stringContaining('cell build, field next') });
    expect(restoredByTheAgent.text).toMatch(/^error unknown_token: .*cell build, field next/);
    expect(await inputNamesOf(playbook.id)).toEqual(['branch']);
  });
});

describe('every other change of inputs', () => {
  it('removes an input no cell reads, and changes the type and default of one that is read', async () => {
    const playbook = await created([script('build', ['{{inputs.branch}}'])]);

    const written = await setInputs(playbook, [{ ...BRANCH, type: 'number', default: 1 }, { name: 'added', type: 'string' }]);

    expect(written.isError).toBe(false);
    expect(await inputNamesOf(playbook.id)).toEqual(['branch', 'added']);
  });

  it('removes an input named only in a text no run substitutes, or behind the escape', async () => {
    const playbook = await created([script('build', ['{{open}}inputs.branch}}'], { label: '{{inputs.branch}}' })]);

    const written = await setInputs(playbook, [SPARE]);

    expect(written.isError).toBe(false);
  });

  it('removes an input named only in a key of the inputs of a sub-playbook, and still accepts the cell afterwards', async () => {
    const cells = [{ id: 'child', kind: 'subPlaybook', playbookId: 'other', inputs: { '{{inputs.branch}}': 'x' } }];
    const playbook = await created(cells);

    const removed = await setInputs(playbook, [SPARE]);
    const rewritten = await api(`/api/playbooks/${playbook.id}`, 'PUT', { expectedRev: 2, cells });

    expect([removed.isError, rewritten.status]).toEqual([false, 200]);
  });

  it('is refused when a column key of rowMappings reads the input', async () => {
    const playbook = await created([{ id: 'put', kind: 'writeToStore', storeID: 'table', rowMappings: { '{{inputs.branch}}': 'x' } }]);

    const refused = await setInputs(playbook, [SPARE]);

    expect(refused.text).toMatch(/^error unknown_token: .*"branch".*cell put, field rowMappings/);
  });

  it('removes an input together with the cell that reads it, in one replacement', async () => {
    const playbook = await created([script('build', ['{{inputs.branch}}'])]);

    const written = await api(`/api/playbooks/${playbook.id}`, 'PUT', { expectedRev: 1, inputs: [SPARE], cells: [script('build', ['ok'])] });

    expect(written.status).toBe(200);
  });

  it('is accepted on an old playbook whose cell already reads an undeclared input', async () => {
    const playbook = await created([script('build', [])]);
    plant(playbook.id, { inputs: [BRANCH, SPARE], cells: [script('build', ['{{inputs.ghost}}', '{{inputs.branch'], { env: {} })] });

    const removed = await setInputs(playbook, [SPARE]);
    const added = await setInputs(playbook, [SPARE, { name: 'ghost', type: 'string' }], 2);

    expect([removed.isError, added.isError]).toEqual([false, false]);
  });

  it('still refuses to remove a read input when another token of the same text is malformed', async () => {
    const playbook = await created([script('build', [])]);
    plant(playbook.id, { inputs: [BRANCH], cells: [script('build', ['{{inputs.branch}} {{nothing}}'], { env: {} })] });

    const refused = await setInputs(playbook, []);

    expect(refused.text).toMatch(/^error unknown_token: .*"branch".*cell build, field args/);
  });
});
