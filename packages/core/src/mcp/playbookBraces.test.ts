import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OWN_PROJECT_ID, startGovernanceFixture, type GovernanceFixture } from '../governance/governanceQueue.testkit.js';

type Client = Awaited<ReturnType<GovernanceFixture['connect']>>;
type Playbook = { id: string; cells: Record<string, unknown>[] };

let fixture: GovernanceFixture;
let lead: Client;
beforeEach(async () => {
  fixture = await startGovernanceFixture();
  lead = await fixture.connect(fixture.lead.id);
});
afterEach(async () => { await fixture.close(); });

const call = async (name: string, args: Record<string, unknown>) => {
  const result = await lead.callTool({ name, arguments: args });
  const text = (result.content as { text: string }[])[0]!.text;
  return { isError: result.isError === true, text, json: result.isError === true ? undefined : (JSON.parse(text) as Playbook) };
};
const api = (path: string, method: string, body: unknown) => fixture.api(path, { method, body: JSON.stringify(body) });
const DECLARED = [{ name: 'branch', type: 'string' }];
const create = (name: string, extra: Record<string, unknown> = {}) => api('/api/playbooks', 'POST', { projectId: OWN_PROJECT_ID, name, inputs: DECLARED, ...extra });
const created = async () => (await (await create('P')).json()) as Playbook;
const script = (args: string[]) => ({ program: 'scripts/verify.sh', args });
const addScript = (playbook: Playbook, args: string[]) => call('add_playbook_cell', { playbook: playbook.id, expected_rev: 1, kind: 'script', args: script(args) });
/** Stores a cell past the write checks, as a playbook saved before they refused it. */
const storeFlow = (playbookId: string, args: string[]) =>
  fixture.db.prepare('UPDATE playbooks SET flow_json = ? WHERE id = ?').run(JSON.stringify({ cells: [{ id: 'c1', kind: 'script', ...script(args), env: {} }] }), playbookId);

const UNCLOSED = 'echo {{inputs.branch} # private-words';
const REFUSED = /^error unknown_token: cell c1, field args, a "\{\{" at line 1, column 6 opens no token.*\{\{open\}\}/;

describe('writing a cell with a "{{" that opens no token', () => {
  it('is refused by add_playbook_cell, which copies nothing of the cell', async () => {
    const refused = await addScript(await created(), [UNCLOSED]);

    expect(refused.text).toMatch(REFUSED);
    expect(refused.text).not.toContain('private-words');
  });

  it('is refused by update_playbook_cell', async () => {
    const playbook = await created();
    await addScript(playbook, ['ok']);

    const updated = await call('update_playbook_cell', { playbook: playbook.id, expected_rev: 2, cell_id: 'c1', args: { args: [UNCLOSED] } });

    expect(updated.text).toMatch(REFUSED);
  });

  it('is refused by the REST routes the desktop uses', async () => {
    const cells = [{ id: 'c1', kind: 'script', ...script([UNCLOSED]) }];
    const playbook = await created();

    const posted = await create('R', { cells });
    const put = await api(`/api/playbooks/${playbook.id}`, 'PUT', { expectedRev: 1, cells });

    for (const response of [posted, put]) {
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'unknown_token' });
    }
  });

  it('is refused when a kept version that holds it is restored', async () => {
    const playbook = await created();
    storeFlow(playbook.id, [UNCLOSED]);
    await api(`/api/playbooks/${playbook.id}`, 'PUT', { expectedRev: 1, cells: [{ id: 'c1', kind: 'script', ...script(['ok']) }] });

    const restored = await api(`/api/playbooks/${playbook.id}/versions/1/restore`, 'POST', { expectedRev: 2 });

    expect(restored.status).toBe(400);
    expect(await restored.json()).toMatchObject({ error: 'unknown_token' });
  });

  it('leaves an already saved cell readable and unchanged', async () => {
    const playbook = await created();
    storeFlow(playbook.id, [UNCLOSED]);

    const read = await call('get_playbook', { playbook: playbook.id });

    expect(read.json!.cells[0]).toMatchObject({ args: [UNCLOSED] });
  });

  it('accepts the escape in a script, an http body and a manual prompt', async () => {
    const response = await create('E', { cells: [
      { id: 'c1', kind: 'script', ...script(['{{open}}.Name}}', '{{open}}{{inputs.branch}}']) },
      { id: 'c2', kind: 'http', method: 'POST', url: 'https://example.com', body: '{{open}} {{inputs.branch}}' },
      { id: 'c3', kind: 'manual', prompt: '{{open}} literal' },
    ] });

    expect(response.status).toBe(201);
  });

  it('is not asked of a field that is never substituted', async () => {
    const playbook = await created();

    const added = await call('add_playbook_cell', { playbook: playbook.id, expected_rev: 1, kind: 'script', label: 'uses {{ syntax', args: script([]) });

    expect(added.isError).toBe(false);
  });
});

describe('a saved playbook with cells the writes refuse', () => {
  const playbookWithTwoBadCells = async () => {
    const playbook = await created();
    const cells = ['c1', 'c2'].map((id) => ({ id, kind: 'script', ...script([UNCLOSED]), env: {} }));
    fixture.db.prepare('UPDATE playbooks SET flow_json = ? WHERE id = ?').run(JSON.stringify({ cells }), playbook.id);
    return playbook;
  };
  const fixCell = (playbook: Playbook, { cellId, rev }: { cellId: string; rev: number }) =>
    call('update_playbook_cell', { playbook: playbook.id, expected_rev: rev, cell_id: cellId, args: { args: ['ok'] } });

  it('is fixed one cell at a time', async () => {
    const playbook = await playbookWithTwoBadCells();

    const first = await fixCell(playbook, { cellId: 'c1', rev: 1 });
    const second = await fixCell(playbook, { cellId: 'c2', rev: 2 });

    expect([first.isError, second.isError]).toEqual([false, false]);
    expect(second.json!.cells.map((cell) => cell.args)).toEqual([['ok'], ['ok']]);
  });

  it.each([
    ['renamed', { name: 'renamed' }],
    ['locked', { agentLocked: true }],
    ['unlocked', { agentLocked: false }],
  ])('can be %s', async (_label, change) => {
    const playbook = await playbookWithTwoBadCells();

    const response = await api(`/api/playbooks/${playbook.id}`, 'PUT', { expectedRev: 1, ...change });

    expect(response.status).toBe(200);
  });

  it('can have its cells reordered and one deleted', async () => {
    const playbook = await playbookWithTwoBadCells();

    const reordered = await call('reorder_playbook_cells', { playbook: playbook.id, expected_rev: 1, order: ['c2', 'c1'] });
    const deleted = await call('delete_playbook_cell', { playbook: playbook.id, expected_rev: 2, cell_id: 'c1' });

    expect([reordered.isError, deleted.isError]).toEqual([false, false]);
  });
});

describe('writing a reference to an input the playbook does not declare', () => {
  it('is refused with the name of the input and the order to follow', async () => {
    const refused = await addScript(await created(), ['x {{inputs.missing.name}}']);

    expect(refused.text).toMatch(/^error unknown_token: cell c1, field args, the token at line 1, column 3 reads the input "missing", which is not declared: declare it first/);
  });

  it('stops the removal of an input a saved cell reads', async () => {
    const playbook = await created();
    await addScript(playbook, ['{{inputs.branch}}']);

    const removed = await call('set_playbook_inputs', { playbook: playbook.id, expected_rev: 2, inputs: [] });

    expect(removed.text).toMatch(/^error unknown_token: .*"branch".*cell c1, field args/);
  });

  it('accepts a path below a declared input', async () => {
    const added = await addScript(await created(), ['{{inputs.branch.name}}']);

    expect(added.isError).toBe(false);
  });
});

describe('the slot, untrusted and secret checks, on a write that leaves the faulty cell alone', () => {
  const READS_A_STEP = '{{steps.c1.output}}';
  const UNTRUSTED = /untrusted/;
  const cell = (id: string, args: string[]) => ({ id, kind: 'script', ...script(args), env: {} });
  const storedWithAFaultyCell = async () => {
    const playbook = await created();
    const cells = [cell('c1', ['ok']), cell('c2', [READS_A_STEP]), cell('c3', ['ok'])];
    fixture.db.prepare('UPDATE playbooks SET flow_json = ? WHERE id = ?').run(JSON.stringify({ cells }), playbook.id);
    return playbook;
  };

  it('refuses a forEach edge that makes the {{item}} of another cell untrusted', async () => {
    const playbook = await created();
    await addScript(playbook, ['ok']);
    await call('add_playbook_cell', { playbook: playbook.id, expected_rev: 2, kind: 'script', args: script(['{{item}}']) });

    const updated = await call('update_playbook_cell', { playbook: playbook.id, expected_rev: 3, cell_id: 'c1', args: { next: [{ to: 'c2', forEach: 'steps.c1.output' }] } });

    expect(updated.text).toMatch(UNTRUSTED);
  });

  it.each([
    ['an update of another cell', 'update_playbook_cell', { cell_id: 'c1', args: { args: ['still ok'] } }],
    ['the deletion of another cell', 'delete_playbook_cell', { cell_id: 'c3' }],
    ['a reorder', 'reorder_playbook_cells', { order: ['c1', 'c3', 'c2'] }],
    ['a change of the inputs', 'set_playbook_inputs', { inputs: DECLARED }],
  ])('refuses %s', async (_label, tool, args) => {
    const playbook = await storedWithAFaultyCell();

    const written = await call(tool, { playbook: playbook.id, expected_rev: 1, ...args });

    expect(written.text).toMatch(UNTRUSTED);
  });

  it.each([
    ['renamed', { name: 'renamed' }],
    ['locked', { agentLocked: true }],
    ['unlocked', { agentLocked: false }],
  ])('lets the playbook be %s', async (_label, change) => {
    const playbook = await storedWithAFaultyCell();

    const response = await api(`/api/playbooks/${playbook.id}`, 'PUT', { expectedRev: 1, ...change });

    expect(response.status).toBe(200);
  });
});
