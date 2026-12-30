import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startTableToolsKit, type TableToolsKit } from './tableTools.testkit.js';

let kit: TableToolsKit;
beforeEach(async () => { kit = await startTableToolsKit(); });
afterEach(async () => { await kit.close(); });

const createStore = async (display_name = 'Tasks') => (await kit.call('create_data_store', { display_name })).json.id as string;
const addColumn = async (store: string, args: Record<string, unknown>) => (await kit.call('add_data_store_column', { store, ...args })).json.id as string;

async function createStoreWithRows(labels: string[], displayName?: string) {
  const store = await createStore(displayName);
  const title = await addColumn(store, { display_name: 'Title', column_type: 'text' });
  const inserted = await kit.call('insert_data_store_rows', { store, rows: labels.map((label) => ({ [title]: label })) });
  return { store, title, rowIds: inserted.json.ids as string[] };
}

const columnsOf = async (store: string) => (await kit.call('describe_data_store', { store })).json.columns as { id: string; displayName: string; columnType: string; format?: string }[];
const rankColumnOf = async (store: string) => (await columnsOf(store)).find((column) => column.format === 'rank');

async function titlesInRankOrder(store: string, title: string) {
  const rank = await rankColumnOf(store);
  const result = await kit.call('query_data_store', { store, order_by: [{ column: rank!.id, dir: 'asc' }] });
  return (result.json.rows as { data: Record<string, string> }[]).map((row) => row.data[title]);
}

const reorder = (args: Record<string, unknown>) => kit.call('reorder_data_store_row', args);

describe('reorder_data_store_row', () => {
  it('puts a row before another and creates the rank column', async () => {
    const { store, title, rowIds: [a, , c] } = await createStoreWithRows(['a', 'b', 'c']);

    const result = await reorder({ store, row_id: c, before_row_id: a });

    expect(result.isError).toBe(false);
    expect(await rankColumnOf(store)).toMatchObject({ displayName: 'Rank', columnType: 'number', format: 'rank' });
    expect(await titlesInRankOrder(store, title)).toEqual(['c', 'a', 'b']);
  });

  it('puts a row after another', async () => {
    const { store, title, rowIds: [a, b] } = await createStoreWithRows(['a', 'b', 'c']);

    await reorder({ store, row_id: a, after_row_id: b });

    expect(await titlesInRankOrder(store, title)).toEqual(['b', 'a', 'c']);
  });

  it('moves a row to the end when no neighbour is named', async () => {
    const { store, title, rowIds: [a] } = await createStoreWithRows(['a', 'b', 'c']);

    await reorder({ store, row_id: a });

    expect(await titlesInRankOrder(store, title)).toEqual(['b', 'c', 'a']);
  });

  it('writes only the moved row when its neighbours leave room between their ranks', async () => {
    const { store, title, rowIds: [a, b] } = await createStoreWithRows(['a', 'b', 'c']);
    await reorder({ store, row_id: a });

    const result = await reorder({ store, row_id: a, after_row_id: b });

    expect(result.json.writtenRowIDs).toEqual([a]);
    expect(await titlesInRankOrder(store, title)).toEqual(['b', 'a', 'c']);
  });

  it('renumbers the rows when two neighbours share a rank', async () => {
    const { store, title, rowIds: [a, b, c] } = await createStoreWithRows(['a', 'b', 'c']);
    const rank = await addColumn(store, { display_name: 'Position', column_type: 'number', format: 'rank' });
    await kit.call('update_data_store_rows', { store, updates: [a, b].map((row_id) => ({ row_id, values: { [rank]: 1 } })) });

    await reorder({ store, row_id: c, after_row_id: a });

    expect(await titlesInRankOrder(store, title)).toEqual(['a', 'c', 'b']);
    expect((await columnsOf(store)).filter((column) => column.format === 'rank')).toHaveLength(1);
  });

  it('writes nothing when the row already sits there', async () => {
    const { store, rowIds: [a, b] } = await createStoreWithRows(['a', 'b']);
    await reorder({ store, row_id: a });

    const result = await reorder({ store, row_id: a, after_row_id: b });

    expect(result.json.writtenRowIDs).toEqual([]);
  });

  it('creates no rank column when the move changes nothing, and says so', async () => {
    const { store, rowIds: [a, b] } = await createStoreWithRows(['a', 'b']);

    const result = await reorder({ store, row_id: b, after_row_id: a });

    expect(result.json).toEqual({ id: b, rankColumnId: null, rankColumnCreated: false, writtenRowIDs: [] });
    expect(await rankColumnOf(store)).toBeUndefined();
  });

  it('says the rank column is created by the first move that changes the order, not by the next one', async () => {
    const { store, rowIds: [a, b] } = await createStoreWithRows(['a', 'b']);

    const first = await reorder({ store, row_id: b, before_row_id: a });
    const second = await reorder({ store, row_id: a, before_row_id: b });

    const rank = await rankColumnOf(store);
    expect(first.json).toMatchObject({ rankColumnId: rank!.id, rankColumnCreated: true });
    expect(second.json).toMatchObject({ rankColumnId: rank!.id, rankColumnCreated: false });
  });

  it('records the rank of the moved row in its history under the caller', async () => {
    const { store, rowIds: [a, , c] } = await createStoreWithRows(['a', 'b', 'c']);

    await reorder({ store, row_id: c, before_row_id: a });

    const rank = await rankColumnOf(store);
    const history = await kit.call('list_row_changes', { row_id: c });
    expect(history.text).toContain(rank!.id);
    expect(history.text).toContain('Gimli');
  });

  it('names the new column apart from a column already called Rank', async () => {
    const { store, rowIds: [a, b] } = await createStoreWithRows(['a', 'b']);
    await addColumn(store, { display_name: 'rank', column_type: 'text' });

    await reorder({ store, row_id: b, before_row_id: a });

    expect((await rankColumnOf(store))?.displayName).toBe('Rank 2');
  });
});

describe('reorder_data_store_row on a large table', () => {
  async function createUnrankedStore(rowCount: number) {
    const store = await createStore();
    const items = Array.from({ length: rowCount }, () => ({}));
    const rows = kit.stores.insertRows(store, { projectId: 'p1', actor: { kind: 'human', label: 'h' }, items });
    return { store, rowIds: rows.map((row) => row.id) };
  }

  it('reads only the rank cell of the rows it orders', async () => {
    const { store, rowIds: [a, b] } = await createStoreWithRows(['a', 'b', 'c']);
    await reorder({ store, row_id: a });
    const listRows = vi.spyOn(kit.storeRepo, 'listRows');
    const scanRows = vi.spyOn(kit.storeRepo, 'scanRows');

    await reorder({ store, row_id: a, after_row_id: b });

    const rank = await rankColumnOf(store);
    expect(listRows).not.toHaveBeenCalled();
    expect(scanRows.mock.calls.map(([, scan]) => scan.columnIds)).toEqual([[rank!.id]]);
  });

  it('numbers 500 rows in one call', async () => {
    const { store, rowIds: [first] } = await createUnrankedStore(500);

    const result = await reorder({ store, row_id: first });

    expect(result.json.writtenRowIDs).toHaveLength(500);
  });

  it('refuses to number 501 rows, writing nothing and adding no column', async () => {
    const { store, rowIds: [first] } = await createUnrankedStore(501);

    const refused = await reorder({ store, row_id: first });

    expect(refused.text).toContain('error invalid_body:');
    expect(refused.text).toContain('501 rows');
    expect(await rankColumnOf(store)).toBeUndefined();
    expect(kit.storeRepo.findRow(first!, store)?.rev).toBe(1);
  });
});

describe('reorder_data_store_row refusals, the same as update_data_store_row', () => {
  const updateRow = (args: { store: string; row_id: string }) => kit.call('update_data_store_row', { ...args, values: { Title: 'z' } });

  async function expectSameRefusal(args: { store: string; row_id: string }, code: string) {
    const moved = await reorder(args);
    const updated = await updateRow(args);
    expect(moved.text).toContain(`error ${code}:`);
    expect(moved.text).toBe(updated.text);
    expect(moved.isError).toBe(true);
  }

  async function createForeignStore() {
    kit.db.prepare("INSERT INTO projects (id, name, docs_folder_path, created_at) VALUES ('p2', 'Two', NULL, 't0')").run();
    const foreign = kit.stores.createStore({ projectId: 'p2', displayName: 'Theirs' });
    const row = kit.stores.insertRow(foreign.id, { projectId: 'p2', data: {}, actor: { kind: 'human', label: 'h' } });
    return { store: foreign.id, rowId: row.id };
  }

  it('refuses a session with no project, and accepts it with one', async () => {
    const { store, rowIds: [a] } = await createStoreWithRows(['a', 'b']);
    kit.db.prepare('UPDATE sessions SET project_id = NULL').run();

    await expectSameRefusal({ store, row_id: a! }, 'project_not_found');

    kit.db.prepare("UPDATE sessions SET project_id = 'p1'").run();
    expect((await reorder({ store, row_id: a })).isError).toBe(false);
  });

  it('refuses a missing store, and accepts the store named by its display name', async () => {
    const { rowIds: [a] } = await createStoreWithRows(['a', 'b']);

    await expectSameRefusal({ store: 'nope', row_id: a! }, 'store_not_found');

    expect((await reorder({ store: 'tasks', row_id: a })).isError).toBe(false);
  });

  it('refuses the store of another project and leaves it untouched, and accepts an own store', async () => {
    const { store, rowIds: [a] } = await createStoreWithRows(['a', 'b']);
    const foreign = await createForeignStore();

    await expectSameRefusal({ store: foreign.store, row_id: foreign.rowId }, 'store_not_found');

    expect(kit.storeRepo.listColumns(foreign.store)).toEqual([]);
    expect((await reorder({ store, row_id: a })).isError).toBe(false);
  });

  it('refuses a row of another table and creates no column, and accepts a row of the table', async () => {
    const { store, rowIds: [a] } = await createStoreWithRows(['a', 'b']);
    const other = await createStoreWithRows(['x'], 'Other');

    await expectSameRefusal({ store, row_id: other.rowIds[0]! }, 'row_not_found');

    expect(await rankColumnOf(store)).toBeUndefined();
    expect((await reorder({ store, row_id: a })).isError).toBe(false);
  });

  it.each(['before_row_id', 'after_row_id'])('refuses a %s outside the table and creates no column, and accepts one inside', async (neighbour) => {
    const { store, rowIds: [a, b] } = await createStoreWithRows(['a', 'b']);

    const refused = await reorder({ store, row_id: a, [neighbour]: 'ghost' });

    expect(refused.text).toContain('error row_not_found:');
    expect(await rankColumnOf(store)).toBeUndefined();
    expect((await reorder({ store, row_id: a, [neighbour]: b })).isError).toBe(false);
  });

  it('refuses both neighbours at once, and accepts one', async () => {
    const { store, rowIds: [a, b, c] } = await createStoreWithRows(['a', 'b', 'c']);

    const refused = await reorder({ store, row_id: a, after_row_id: b, before_row_id: c });

    expect(refused.text).toContain('error invalid_body:');
    expect((await reorder({ store, row_id: a, after_row_id: b })).isError).toBe(false);
  });

  it('refuses a row placed next to itself, and accepts another neighbour', async () => {
    const { store, rowIds: [a, b] } = await createStoreWithRows(['a', 'b']);

    const refused = await reorder({ store, row_id: a, after_row_id: a });

    expect(refused.text).toContain('error invalid_body:');
    expect((await reorder({ store, row_id: a, after_row_id: b })).isError).toBe(false);
  });
});
