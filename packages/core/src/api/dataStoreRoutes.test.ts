import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { DsColumn } from '@openfleet/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../db/database.js';
import { EventBus } from '../events/eventBus.js';
import { ApprovalService } from '../governance/approvalService.js';
import { FakeHarness } from '../harness/fakeHarness.js';
import { newId } from '../ids.js';
import { ManagerRepository } from '../managers/managerRepository.js';
import { ManagerService } from '../managers/managerService.js';
import { PulseScheduler } from '../managers/pulseScheduler.js';
import { createMcpHandler } from '../mcp/mcpServer.js';
import { knowledgeSearchFor } from '../mcp/knowledgeTools.testkit.js';
import { governanceQueueFor } from '../governance/governanceQueueFor.testkit.js';
import { DEFAULT_MODEL_TABLE } from '../models.js';
import { DocsFolderService } from '../notes/docsFolderService.js';
import { expandMentions } from '../notes/mentionExpander.js';
import { nodeDocsFolderFs } from '../notes/nodeDocsFolderFs.js';
import { NoteRepository } from '../notes/noteRepository.js';
import { NoteService } from '../notes/noteService.js';
import { ProjectRepository } from '../projects/projectRepository.js';
import { SessionService } from '../sessions/sessionService.js';
import { WorkingStateService } from '../workingState/workingStateService.js';
import { DataStoreRepository } from '../stores/dataStoreRepository.js';
import { DataStoreService, MAX_ROWS_PER_STORE } from '../stores/dataStoreService.js';
import { startServer } from './server.js';

const ADMIN = { authorization: 'Bearer admin', 'content-type': 'application/json' };
const FILL_TO_CAP_TIMEOUT_MS = 60_000;
const AGENT ={ kind: 'agent', label: '⛏️ Gimli' } as const;

let server: Awaited<ReturnType<typeof startServer>>;
let stores: DataStoreService;
let storeRepo: DataStoreRepository;
let mcpToken: string;

const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = ADMIN) =>
  fetch(`${server.url}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
const json = async <T = any>(response: Response) => (await response.json()) as T;
const q = (params: Record<string, unknown>) => new URLSearchParams(Object.entries(params).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)])).toString();

/** A store in p1 with a text "name", a number "qty" and a select "status" column, seeded through the service port. */
function seedStore(displayName = 'Inventory') {
  const store = stores.createStore({ projectId: 'p1', displayName });
  const name = stores.addColumn(store.id, { projectId: 'p1', displayName: 'name', columnType: 'text' });
  const qty = stores.addColumn(store.id, { projectId: 'p1', displayName: 'qty', columnType: 'number' });
  const status = stores.addColumn(store.id, { projectId: 'p1', displayName: 'status', columnType: 'select', options: [{ id: 'todo', label: 'To do' }, { id: 'done', label: 'Done' }] });
  return { store, name, qty, status };
}
const insertRows = async (storeId: string, columns: { name: DsColumn; qty: DsColumn }, rows: [string, number][]) =>
  json<{ items: { id: string }[] }>(await call('POST', `/api/data-stores/${storeId}/rows`, {
    projectId: 'p1', rows: rows.map(([name, qty]) => ({ [columns.name.id]: name, [columns.qty.id]: qty })),
  }));

it('refuses existing and batch natural-key collisions without inserting any rows', async () => {
  const { store, name } = seedStore();
  stores.setNaturalKey(store.id, { projectId: 'p1', columnId: name.id });
  const rowsPath = `/api/data-stores/${store.id}/rows`;
  await call('POST', rowsPath, { projectId: 'p1', rows: [{ [name.id]: 'A' }] });

  const existingCollision = await call('POST', rowsPath, { projectId: 'p1', rows: [{ [name.id]: 'B' }, { [name.id]: 'A' }] });
  const batchCollision = await call('POST', rowsPath, { projectId: 'p1', rows: [{ [name.id]: 'C' }, { [name.id]: 'C' }] });

  expect(existingCollision.status).toBe(400);
  expect(batchCollision.status).toBe(400);
  expect(await json(existingCollision)).toMatchObject({ error: 'constraint_violation' });
  const remaining = await json(await call('GET', `${rowsPath}?projectId=p1`));
  expect(remaining.total).toBe(1);
});

beforeEach(async () => {
  const db = openDatabase(':memory:');
  const bus = new EventBus();
  const harness = new FakeHarness();
  const sessions = new SessionService({ db, bus, harnesses: [harness], baseUrl: 'http://127.0.0.1:0', worktreesRoot: '/tmp/of-wt', submitKeystrokeDelayMs: 0 });
  const managerRepo = new ManagerRepository(db);
  const pulseScheduler = new PulseScheduler({ managers: managerRepo, sessions, bus });
  const managers = new ManagerService({ managers: managerRepo, sessions, bus, scheduler: pulseScheduler });
  const approvals = new ApprovalService({ db, bus });
  const modelTable = { ...DEFAULT_MODEL_TABLE };

  const projects = new ProjectRepository(db);
  projects.insert({ id: 'p1', name: 'One', docsFolderPath: null, createdAt: 't0' });
  projects.insert({ id: 'p2', name: 'Two', docsFolderPath: null, createdAt: 't0' });

  storeRepo = new DataStoreRepository(db);
  let tick = 0;
  stores = new DataStoreService({ repo: storeRepo, db, clock: () => `2026-01-01T00:00:${String(tick++ % 60).padStart(2, '0')}.000Z`, newId });
  const noteRepo = new NoteRepository(db);
  const notes = new NoteService({ repo: noteRepo, db, expandMentions, clock: () => '2026-01-01T00:00:00.000Z', newId });
  const docs = new DocsFolderService({ notes, noteRepo, projects, fs: nodeDocsFolderFs, clock: () => '2026-01-01T00:00:00.000Z' });

  server = await startServer({
    host: '127.0.0.1', port: 0, adminToken: 'admin', sessions, approvals, managers, pulseScheduler, bus, modelTable, modelConfigPath: '/tmp/of-unused/config.json',
    notes, noteRepo, docs, stores, storeRepo, projects,
    mcp: createMcpHandler({ knowledgeSearch: knowledgeSearchFor(db), governanceQueue: governanceQueueFor(db), sessions, approvals, managers, pulseScheduler, modelTable, worktreesRoot: '/tmp/of-wt', stores, storeRepo, notes, noteRepo, docs, projects, workingStates: new WorkingStateService({ db, clock: () => new Date().toISOString(), stateRoot: '/tmp/of-unused/state', maxBytes: 6144 }) }),
  });

  const session = await sessions.create({ directory: '/tmp', name: 'Gimli', harness: 'fake', emoji: '⛏️' });
  db.prepare('UPDATE sessions SET project_id = ? WHERE id = ?').run('p1', session.id);
  mcpToken = harness.launches[0]!.mcpToken;
});
afterEach(() => server.close());

it('exposes formats and validates datetime writes atomically while retaining legacy dates', async () => {
  const { store } = seedStore();
  const when = stores.addColumn(store.id, { projectId: 'p1', displayName: 'When', columnType: 'date', format: 'datetime' });
  const legacy = stores.addColumn(store.id, { projectId: 'p1', displayName: 'Day', columnType: 'date' });
  const details = stores.addColumn(store.id, { projectId: 'p1', displayName: 'Details', columnType: 'text', format: 'longText' });
  const url = stores.addColumn(store.id, { projectId: 'p1', displayName: 'URL', columnType: 'text', format: 'url' });
  const path = `/api/data-stores/${store.id}/rows`;

  const schema = await json(await call('GET', `/api/data-stores/${store.id}?projectId=p1`));
  const invalid = await call('POST', path, { projectId: 'p1', rows: [
    { [when.id]: '2026-10-06T08:00:00Z' }, { [when.id]: '2026-10-06' },
  ] });
  expect(invalid.status).toBe(400);
  expect((await json(await call('GET', `${path}?projectId=p1`))).total).toBe(0);
  const values = { [when.id]: '2026-10-06T10:00:00+02:00', [legacy.id]: '2026-10-06', [details.id]: 'One\nTwo', [url.id]: 'plain imported text' };
  const created = await json(await call('POST', path, { projectId: 'p1', rows: [values] }));
  const updated = await call('PATCH', path, { projectId: 'p1', updates: [{ rowId: created.items[0].id, patch: { [when.id]: null } }] });

  expect(schema.columns).toContainEqual(expect.objectContaining({ id: when.id, format: 'datetime', columnType: 'date' }));
  expect(created.items[0].data).toEqual(values);
  expect(updated.status).toBe(200);
  expect((await json(updated)).items[0].data[when.id]).toBeNull();
});

describe('column edit REST routes', () => {
  const columnNames = async (storeId: string) => (await json(await call('GET', `/api/data-stores/${storeId}?projectId=p1`))).columns.map((column: DsColumn) => column.displayName);

  it('renames a column and replaces select options keeping the id of the matching entry', async () => {
    const { store, name, status } = seedStore();

    const renamed = await call('PATCH', `/api/data-stores/${store.id}/columns/${name.id}`, { projectId: 'p1', name: 'Product' });
    const reoptioned = await call('PATCH', `/api/data-stores/${store.id}/columns/${status.id}`, { projectId: 'p1', options: [{ label: 'Done', color: '#0a0' }, { label: 'Later' }] });

    expect(renamed.status).toBe(200);
    expect(await json(renamed)).toMatchObject({ id: name.id, displayName: 'Product', columnType: 'text' });
    expect(reoptioned.status).toBe(200);
    expect((await json(reoptioned)).options).toEqual([{ id: 'done', label: 'Done', color: '#0a0' }, { id: expect.any(String), label: 'Later' }]);
  });

  it('refuses options on a text column and an unknown field with 400 and changes nothing', async () => {
    const { store, name } = seedStore();

    const retyped = await call('PATCH', `/api/data-stores/${store.id}/columns/${name.id}`, { projectId: 'p1', options: [{ label: 'A' }] });
    const unknownField = await call('PATCH', `/api/data-stores/${store.id}/columns/${name.id}`, { projectId: 'p1', columnType: 'number' });

    expect(retyped.status).toBe(400);
    expect(unknownField.status).toBe(400);
    expect(await columnNames(store.id)).toEqual(['name', 'qty', 'status']);
  });

  it('persists the column metadata and returns it on PATCH and on the next read, then clears it with null and truncate', async () => {
    const { store, name, qty } = seedStore();
    const qtyPath = `/api/data-stores/${store.id}/columns/${qty.id}`;
    const metadata = { required: true, displayColumnId: name.id, format: 'rank', config: { symbol: '€', decimals: 2, ratingMax: 5, ratingIcon: 'star' }, displayWidth: 240, wrap: { mode: 'wrap', maxLines: 3 } };

    const patched = await call('PATCH', qtyPath, { projectId: 'p1', ...metadata });
    const read = (await json(await call('GET', `/api/data-stores/${store.id}?projectId=p1`))).columns.find((column: DsColumn) => column.id === qty.id);
    const cleared = await call('PATCH', qtyPath, { projectId: 'p1', required: false, displayColumnId: null, format: null, config: null, displayWidth: null, wrap: { mode: 'truncate' } });

    expect(patched.status).toBe(200);
    expect(await json(patched)).toMatchObject(metadata);
    expect(read).toMatchObject(metadata);
    const clearedColumn = await json(cleared);
    for (const field of ['required', 'displayColumnId', 'format', 'config', 'displayWidth', 'wrap']) expect(clearedColumn).not.toHaveProperty(field);
  });

  it.each([
    ['a width under 60', { displayWidth: 59 }],
    ['a width over 1200', { displayWidth: 1201 }],
    ['wrap lines over 100', { wrap: { mode: 'wrap', maxLines: 101 } }],
    ['wrap lines with truncate', { wrap: { mode: 'truncate', maxLines: 2 } }],
    ['a symbol over 8 characters', { config: { symbol: '123456789' } }],
    ['decimals over 10', { config: { decimals: 11 } }],
    ['ratingMax over 10', { config: { ratingMax: 11 } }],
    ['a ratingIcon over 32 characters', { config: { ratingIcon: 'x'.repeat(33) } }],
    ['an unknown config key', { config: { colour: 'red' } }],
    ['a format of another type', { format: 'url' }],
    ['a display column of the column itself', { displayColumnId: 'SELF' }],
    ['an unknown display column', { displayColumnId: 'missing' }],
  ])('refuses %s with 400 and writes nothing, not even the valid required flag', async (_label, changes) => {
    const { store, qty } = seedStore();
    const body = JSON.parse(JSON.stringify(changes).replace('SELF', qty.id));

    const response = await call('PATCH', `/api/data-stores/${store.id}/columns/${qty.id}`, { projectId: 'p1', required: true, ...body });

    expect(response.status).toBe(400);
    expect(storeRepo.listColumns(store.id).find((column) => column.id === qty.id)).toEqual(qty);
  });

  it('refuses a config on a text column and a column type change, leaving the column untouched', async () => {
    const { store, name } = seedStore();
    const namePath = `/api/data-stores/${store.id}/columns/${name.id}`;

    const config = await call('PATCH', namePath, { projectId: 'p1', config: { decimals: 1 } });
    const retype = await call('PATCH', namePath, { projectId: 'p1', required: true, columnType: 'number' });

    expect(config.status).toBe(400);
    expect(retype.status).toBe(400);
    expect(storeRepo.listColumns(store.id).find((column) => column.id === name.id)).toEqual(name);
  });

  it('refuses to delete the column another column uses as display column, then deletes it once cleared', async () => {
    const { store, name, qty } = seedStore();
    await call('PATCH', `/api/data-stores/${store.id}/columns/${qty.id}`, { projectId: 'p1', displayColumnId: name.id });

    const blocked = await call('DELETE', `/api/data-stores/${store.id}/columns/${name.id}?projectId=p1`);
    await call('PATCH', `/api/data-stores/${store.id}/columns/${qty.id}`, { projectId: 'p1', displayColumnId: null });
    const allowed = await call('DELETE', `/api/data-stores/${store.id}/columns/${name.id}?projectId=p1`);

    expect(blocked.status).toBe(400);
    expect(await json(blocked)).toMatchObject({ error: 'constraint_violation', detail: 'Column "name" is the display column of "qty"; clear that display column first' });
    expect(allowed.status).toBe(200);
  });

  it('does not let another project edit the metadata of a column', async () => {
    const { store, qty } = seedStore();

    const response = await call('PATCH', `/api/data-stores/${store.id}/columns/${qty.id}`, { projectId: 'p2', required: true, displayWidth: 200 });

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(storeRepo.listColumns(store.id).find((column) => column.id === qty.id)).toEqual(qty);
  });

  it('refuses an option color that is not hex and more than 500 options', async () => {
    const { store, status } = seedStore();
    const statusPath = `/api/data-stores/${store.id}/columns/${status.id}`;

    const named = await call('PATCH', statusPath, { projectId: 'p1', options: [{ label: 'A', color: 'green' }] });
    const tooMany = await call('PATCH', statusPath, { projectId: 'p1', options: Array.from({ length: 501 }, (_, index) => ({ label: `O${index}` })) });
    const hex = await call('PATCH', statusPath, { projectId: 'p1', options: [{ label: 'A', color: '#A1B2C3D4' }] });

    expect(named.status).toBe(400);
    expect(tooMany.status).toBe(400);
    expect(hex.status).toBe(200);
  });

  it('sets then clears the natural key', async () => {
    const { store, name } = seedStore();

    await call('PATCH', `/api/data-stores/${store.id}/columns/${name.id}`, { projectId: 'p1', naturalKey: true });
    const keyed = await json(await call('GET', `/api/data-stores/${store.id}?projectId=p1`));
    await call('PATCH', `/api/data-stores/${store.id}/columns/${name.id}`, { projectId: 'p1', naturalKey: false });
    const unkeyed = await json(await call('GET', `/api/data-stores/${store.id}?projectId=p1`));

    expect(keyed.naturalKeyColumnId).toBe(name.id);
    expect(unkeyed.naturalKeyColumnId).toBeUndefined();
  });

  it('deletes a column with its cells and refuses the natural key column', async () => {
    const { store, name, qty } = seedStore();
    stores.setNaturalKey(store.id, { projectId: 'p1', columnId: name.id });
    await insertRows(store.id, { name, qty }, [['bolt', 1]]);

    const keyRefusal = await call('DELETE', `/api/data-stores/${store.id}/columns/${name.id}?projectId=p1`);
    const deleted = await call('DELETE', `/api/data-stores/${store.id}/columns/${qty.id}?projectId=p1`);

    expect(keyRefusal.status).toBe(400);
    expect(await json(keyRefusal)).toMatchObject({ error: 'constraint_violation', detail: 'Column "name" is the natural key of the data store; clear the natural key first' });
    expect(deleted.status).toBe(200);
    expect(await columnNames(store.id)).toEqual(['name', 'status']);
    expect((await json(await call('GET', `/api/data-stores/${store.id}/rows?projectId=p1`))).items[0].data).toEqual({ [name.id]: 'bolt' });
  });

  it('answers 400 invalid_body naming the column when PATCH or DELETE targets an unknown column', async () => {
    const { store } = seedStore();
    const unknownColumnPath = `/api/data-stores/${store.id}/columns/missing`;

    const patched = await call('PATCH', unknownColumnPath, { projectId: 'p1', name: 'X' });
    const deleted = await call('DELETE', `${unknownColumnPath}?projectId=p1`);

    for (const response of [patched, deleted]) {
      expect(response.status).toBe(400);
      expect(await json(response)).toMatchObject({ error: 'invalid_body', detail: 'Unknown column ids: missing' });
    }
    expect(await columnNames(store.id)).toEqual(['name', 'qty', 'status']);
  });

  it('answers 400 invalid_body when a PATCH changes nothing', async () => {
    const { store, name } = seedStore();

    const response = await call('PATCH', `/api/data-stores/${store.id}/columns/${name.id}`, { projectId: 'p1' });

    expect(response.status).toBe(400);
    expect(await json(response)).toMatchObject({ error: 'invalid_body', message: expect.stringContaining('Nothing to update') });
  });

  it('reorders columns by an exact permutation and refuses anything else', async () => {
    const { store, name, qty, status } = seedStore();
    const orderPath = `/api/data-stores/${store.id}/columns/order`;

    const reordered = await call('PUT', orderPath, { projectId: 'p1', columnIds: [status.id, name.id, qty.id] });
    const partial = await call('PUT', orderPath, { projectId: 'p1', columnIds: [name.id] });

    expect(reordered.status).toBe(200);
    expect((await json(reordered)).items.map((column: DsColumn) => column.displayName)).toEqual(['status', 'name', 'qty']);
    expect(partial.status).toBe(400);
    expect(await columnNames(store.id)).toEqual(['status', 'name', 'qty']);
  });

  it('hides another project\'s store behind 404 on every column route', async () => {
    const { store, name } = seedStore();
    const columnPath = `/api/data-stores/${store.id}/columns/${name.id}`;

    const foreignRoutes = [
      call('PATCH', columnPath, { projectId: 'p2', name: 'Stolen' }),
      call('DELETE', `${columnPath}?projectId=p2`),
      call('PUT', `/api/data-stores/${store.id}/columns/order`, { projectId: 'p2', columnIds: [] }),
    ];

    for (const response of await Promise.all(foreignRoutes)) expect(response.status).toBe(404);
    expect(await columnNames(store.id)).toEqual(['name', 'qty', 'status']);
  });
});

describe('row revision over REST', () => {
  const rowsPathOf = (storeId: string) => `/api/data-stores/${storeId}/rows`;
  const patchRows = (storeId: string, updates: unknown[]) => call('PATCH', rowsPathOf(storeId), { projectId: 'p1', updates });
  const listedRows = async (storeId: string) => (await json(await call('GET', `${rowsPathOf(storeId)}?projectId=p1`))).items as { id: string; rev: number; data: Record<string, unknown> }[];

  it('lists each row with its revision, 1 for a new row', async () => {
    const { store, name, qty } = seedStore();
    await insertRows(store.id, { name, qty }, [['bolt', 1]]);

    const [row] = await listedRows(store.id);

    expect(row!.rev).toBe(1);
  });

  it('writes a patch that expects the current revision and answers the row with the next one', async () => {
    const { store, name, qty } = seedStore();
    const [row] = (await insertRows(store.id, { name, qty }, [['bolt', 1]])).items;

    const response = await patchRows(store.id, [{ rowId: row!.id, patch: { [qty.id]: 2 }, expectedRev: 1 }]);

    expect(response.status).toBe(200);
    expect((await json(response)).items[0]).toMatchObject({ id: row!.id, rev: 2, data: { [qty.id]: 2 } });
  });

  it('keeps writing a patch that expects no revision, and raises the revision', async () => {
    const { store, name, qty } = seedStore();
    const [row] = (await insertRows(store.id, { name, qty }, [['bolt', 1]])).items;

    const response = await patchRows(store.id, [{ rowId: row!.id, patch: { [qty.id]: 2 } }]);

    expect(response.status).toBe(200);
    expect((await listedRows(store.id))[0]!.rev).toBe(2);
  });

  it('refuses a stale revision with 409 stale_revision naming the row and its current revision, and writes nothing', async () => {
    const { store, name, qty } = seedStore();
    const [row] = (await insertRows(store.id, { name, qty }, [['bolt', 1]])).items;
    await patchRows(store.id, [{ rowId: row!.id, patch: { [qty.id]: 2 } }]);

    const response = await patchRows(store.id, [{ rowId: row!.id, patch: { [qty.id]: 99 }, expectedRev: 1 }]);

    expect(response.status).toBe(409);
    expect(await json(response)).toMatchObject({ error: 'stale_revision', retry: 'after_refresh', detail: { resource: 'data_store_row', rowId: row!.id, currentRev: 2 } });
    expect((await listedRows(store.id))[0]).toMatchObject({ rev: 2, data: { [qty.id]: 2 } });
  });

  it('refuses the whole batch when one update is stale, naming the first stale row', async () => {
    const { store, name, qty } = seedStore();
    const [first, second, third] = (await insertRows(store.id, { name, qty }, [['a', 1], ['b', 1], ['c', 1]])).items;
    await patchRows(store.id, [{ rowId: second!.id, patch: { [qty.id]: 2 } }, { rowId: third!.id, patch: { [qty.id]: 2 } }]);

    const response = await patchRows(store.id, [
      { rowId: first!.id, patch: { [qty.id]: 50 }, expectedRev: 1 },
      { rowId: second!.id, patch: { [qty.id]: 50 }, expectedRev: 1 },
      { rowId: third!.id, patch: { [qty.id]: 50 }, expectedRev: 1 },
    ]);

    expect(response.status).toBe(409);
    expect((await json(response)).detail).toMatchObject({ rowId: second!.id, currentRev: 2 });
    expect((await listedRows(store.id)).map((row) => row.data[qty.id])).toEqual([1, 2, 2]);
  });

  it('refuses an expectedRev that is not a positive integer as an invalid body', async () => {
    const { store, name, qty } = seedStore();
    const [row] = (await insertRows(store.id, { name, qty }, [['bolt', 1]])).items;

    const response = await patchRows(store.id, [{ rowId: row!.id, patch: { [qty.id]: 2 }, expectedRev: 0 }]);

    expect(response.status).toBe(400);
    expect(await json(response)).toMatchObject({ error: 'invalid_body' });
  });
});

describe('data store REST routes', () => {
  it('hides another project\'s store behind 404 on every :id route', async () => {
    const { store, name, qty } = seedStore();
    const [row] = (await insertRows(store.id, { name, qty }, [['bolt', 1]])).items;
    const foreignRoutes = [
      call('GET', `/api/data-stores/${store.id}?projectId=p2`),
      call('GET', `/api/data-stores/${store.id}/rows?projectId=p2`),
      call('POST', `/api/data-stores/${store.id}/rows`, { projectId: 'p2', rows: [] }),
      call('PATCH', `/api/data-stores/${store.id}/rows`, { projectId: 'p2', updates: [] }),
      call('GET', `/api/data-stores/${store.id}/rows/${row!.id}/changes?projectId=p2`),
      call('GET', `/api/data-stores/${store.id}/views?projectId=p2`),
    ];

    const statuses = (await Promise.all(foreignRoutes)).map((response) => response.status);

    expect(statuses).toEqual([404, 404, 404, 404, 404, 404]);
  });

  describe('user can create and list data stores', () => {
    it('creates a store that appears in the project list only', async () => {
      const created = await call('POST', '/api/data-stores', { projectId: 'p1', displayName: 'Inventory' });
      const store = await json(created);
      stores.createStore({ projectId: 'p2', displayName: 'Elsewhere' });

      const list = await json(await call('GET', '/api/data-stores?projectId=p1'));

      expect(created.status).toBe(201);
      expect(store).toMatchObject({ displayName: 'Inventory', projectId: 'p1' });
      expect(list).toEqual({ items: [store], total: 1, limit: 100, offset: 0 });
    });

    it('bounds the list by limit and offset and refuses a limit over 200', async () => {
      for (const displayName of ['a', 'b', 'c']) stores.createStore({ projectId: 'p1', displayName });

      const everything = await json(await call('GET', '/api/data-stores?projectId=p1'));
      const page = await json(await call('GET', '/api/data-stores?projectId=p1&limit=2&offset=1'));
      const tooMany = await call('GET', '/api/data-stores?projectId=p1&limit=201');

      expect(page).toMatchObject({ total: 3, limit: 2, offset: 1, items: everything.items.slice(1, 3) });
      expect(tooMany.status).toBe(400);
    });

    it('refuses a duplicate name with 409, an empty name with 400 and an unknown project with 404', async () => {
      stores.createStore({ projectId: 'p1', displayName: 'Inventory' });

      const duplicate = await call('POST', '/api/data-stores', { projectId: 'p1', displayName: 'Inventory' });
      const empty = await call('POST', '/api/data-stores', { projectId: 'p1', displayName: '   ' });
      const noName = await call('POST', '/api/data-stores', { projectId: 'p1' });
      const ghost = await call('POST', '/api/data-stores', { projectId: 'ghost', displayName: 'X' });

      expect(duplicate.status).toBe(409);
      expect(await duplicate.json()).toMatchObject({ error: 'duplicate_name' });
      expect(empty.status).toBe(400);
      expect(noName.status).toBe(400);
      expect(ghost.status).toBe(404);
      expect(await ghost.json()).toMatchObject({ error: 'project_not_found', kind: 'not_found', retry: 'never', message: 'the project does not exist.' });
    });

    it('refuses a store name over 200 characters with 400 and accepts exactly 200', async () => {
      const tooLong = await call('POST', '/api/data-stores', { projectId: 'p1', displayName: 'n'.repeat(201) });
      const atLimit = await call('POST', '/api/data-stores', { projectId: 'p1', displayName: 'n'.repeat(200) });

      expect(tooLong.status).toBe(400);
      expect(atLimit.status).toBe(201);
    });

    it.each(['', '%20', '-1', '1.5', 'abc'])('refuses limit=%j on a list with 400', async (limit) => {
      const response = await call('GET', `/api/data-stores?projectId=p1&limit=${limit}`);

      expect(response.status).toBe(400);
    });

    it('refuses a blank limit on the row changes with 400', async () => {
      const { store, name, qty } = seedStore();
      const [bolt] = (await insertRows(store.id, { name, qty }, [['bolt', 1]])).items;

      const response = await call('GET', `/api/data-stores/${store.id}/rows/${bolt!.id}/changes?projectId=p1&limit=`);

      expect(response.status).toBe(400);
    });

    it('shows a store with its columns in order', async () => {
      const { store, name, qty, status } = seedStore();

      const response = await call('GET', `/api/data-stores/${store.id}?projectId=p1`);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ...store, columns: [name, qty, status] });
    });

    it('answers 404 for a missing store', async () => {
      const response = await call('GET', '/api/data-stores/nope?projectId=p1');

      expect(response.status).toBe(404);
    });

    it('requires the project scope', async () => {
      const response = await call('GET', '/api/data-stores');

      expect(response.status).toBe(400);
    });
  });

  describe('user can add and edit rows', () => {
    it('inserts a batch and gets the rows back', async () => {
      const { store, name, qty } = seedStore();

      const response = await call('POST', `/api/data-stores/${store.id}/rows`, { projectId: 'p1', rows: [{ [name.id]: 'bolt', [qty.id]: 5 }, { [name.id]: 'nut' }] });
      const { items } = await json(response);

      expect(response.status).toBe(201);
      expect(items.map((row: any) => row.data)).toEqual([{ [name.id]: 'bolt', [qty.id]: 5 }, { [name.id]: 'nut' }]);
      expect(items[0]).toMatchObject({ storeId: store.id });
    });

    it('rejects a wrongly typed cell or an unknown column with 400 and inserts nothing', async () => {
      const { store, name, qty } = seedStore();

      const wrongType = await call('POST', `/api/data-stores/${store.id}/rows`, { projectId: 'p1', rows: [{ [name.id]: 'ok' }, { [qty.id]: 'not a number' }] });
      const unknownColumn = await call('POST', `/api/data-stores/${store.id}/rows`, { projectId: 'p1', rows: [{ ghost: 1 }] });
      const stored = await json(await call('GET', `/api/data-stores/${store.id}/rows?projectId=p1`));

      expect(wrongType.status).toBe(400);
      expect(unknownColumn.status).toBe(400);
      expect(stored.total).toBe(0);
    });

    it('rejects more than 500 rows in one batch with 400', async () => {
      const { store, name } = seedStore();

      const response = await call('POST', `/api/data-stores/${store.id}/rows`, { projectId: 'p1', rows: Array.from({ length: 501 }, () => ({ [name.id]: 'x' })) });

      expect(response.status).toBe(400);
    });

    it('accepts the row that reaches the store row cap and refuses the next one with 413', async () => {
      const { store, name } = seedStore();
      const rowsBelowCap = MAX_ROWS_PER_STORE - 1;
      for (let inserted = 0; inserted < rowsBelowCap; inserted += 500) {
        const batchSize = Math.min(500, rowsBelowCap - inserted);
        stores.insertRows(store.id, { projectId: 'p1', items: Array.from({ length: batchSize }, () => ({ [name.id]: 'x' })), actor: AGENT });
      }

      const reachingCap = await call('POST', `/api/data-stores/${store.id}/rows`, { projectId: 'p1', rows: [{ [name.id]: 'last one' }] });
      const pastCap = await call('POST', `/api/data-stores/${store.id}/rows`, { projectId: 'p1', rows: [{ [name.id]: 'one too many' }] });

      expect(reachingCap.status).toBe(201);
      expect(pastCap.status).toBe(413);
      expect(await pastCap.json()).toMatchObject({ error: 'row_cap' });
    }, FILL_TO_CAP_TIMEOUT_MS);

    it('patches rows and gets the updated rows back', async () => {
      const { store, name, qty } = seedStore();
      const [bolt, nut] = (await insertRows(store.id, { name, qty }, [['bolt', 1], ['nut', 2]])).items;

      const response = await call('PATCH', `/api/data-stores/${store.id}/rows`, {
        projectId: 'p1', updates: [{ rowId: bolt!.id, patch: { [qty.id]: 10 } }, { rowId: nut!.id, patch: { [name.id]: 'washer' } }],
      });
      const { items } = await json(response);

      expect(response.status).toBe(200);
      expect(items.map((row: any) => row.data)).toEqual([{ [name.id]: 'bolt', [qty.id]: 10 }, { [name.id]: 'washer', [qty.id]: 2 }]);
    });

    it('answers 404 for an unknown row and 400 for a bad patch, changing nothing', async () => {
      const { store, name, qty } = seedStore();
      const [bolt] = (await insertRows(store.id, { name, qty }, [['bolt', 1]])).items;

      const unknownRow = await call('PATCH', `/api/data-stores/${store.id}/rows`, { projectId: 'p1', updates: [{ rowId: bolt!.id, patch: { [qty.id]: 2 } }, { rowId: 'nope', patch: {} }] });
      const badPatch = await call('PATCH', `/api/data-stores/${store.id}/rows`, { projectId: 'p1', updates: [{ rowId: bolt!.id, patch: { [qty.id]: 'x' } }] });
      const stored = await json(await call('GET', `/api/data-stores/${store.id}/rows?projectId=p1`));

      expect(unknownRow.status).toBe(404);
      expect(badPatch.status).toBe(400);
      expect(stored.items[0].data[qty.id]).toBe(1);
    });
  });

  describe('user cannot write a daemon-set column', () => {
    function seedStoreWithCreatedAt() {
      const seeded = seedStore();
      const createdAt = stores.addColumn(seeded.store.id, { projectId: 'p1', displayName: 'created', columnType: 'date', autoValue: 'created_at' });
      return { ...seeded, createdAt };
    }

    it('answers 400 invalid_body when a patch sets the column, to a value or to null, changing nothing', async () => {
      const { store, name, qty, createdAt } = seedStoreWithCreatedAt();
      const [bolt] = (await insertRows(store.id, { name, qty }, [['bolt', 1]])).items;
      const before = await json(await call('GET', `/api/data-stores/${store.id}/rows?projectId=p1`));

      const toValue = await call('PATCH', `/api/data-stores/${store.id}/rows`, { projectId: 'p1', updates: [{ rowId: bolt!.id, patch: { [createdAt.id]: '2020-01-01T00:00:00.000Z' } }] });
      const toNull = await call('PATCH', `/api/data-stores/${store.id}/rows`, { projectId: 'p1', updates: [{ rowId: bolt!.id, patch: { [createdAt.id]: null } }] });
      const after = await json(await call('GET', `/api/data-stores/${store.id}/rows?projectId=p1`));

      expect(toValue.status).toBe(400);
      expect(await toValue.json()).toMatchObject({ error: 'invalid_body', kind: 'invalid_request', retry: 'never', detail: `Column ${createdAt.id} is set by the daemon and cannot be updated` });
      expect(toNull.status).toBe(400);
      expect(after).toEqual(before);
    });

    it('answers 400 and applies no item of a batch whose second item sets the column', async () => {
      const { store, name, qty, createdAt } = seedStoreWithCreatedAt();
      const [bolt, nut] = (await insertRows(store.id, { name, qty }, [['bolt', 1], ['nut', 2]])).items;
      const before = await json(await call('GET', `/api/data-stores/${store.id}/rows?projectId=p1`));

      const response = await call('PATCH', `/api/data-stores/${store.id}/rows`, {
        projectId: 'p1', updates: [{ rowId: bolt!.id, patch: { [qty.id]: 10 } }, { rowId: nut!.id, patch: { [createdAt.id]: '2020-01-01T00:00:00.000Z' } }],
      });
      const after = await json(await call('GET', `/api/data-stores/${store.id}/rows?projectId=p1`));

      expect(response.status).toBe(400);
      expect(after).toEqual(before);
    });

    it('answers 201 on an insert that supplies the column and stamps the daemon clock instead of the supplied value', async () => {
      const { store, name, createdAt } = seedStoreWithCreatedAt();
      const suppliedValue = '2020-01-01T00:00:00.000Z';

      const response = await call('POST', `/api/data-stores/${store.id}/rows`, { projectId: 'p1', rows: [{ [name.id]: 'bolt', [createdAt.id]: suppliedValue }] });
      const { items } = await json(response);

      expect(response.status).toBe(201);
      expect(items[0].data[createdAt.id]).toMatch(/^2026-01-01T/);
    });
  });

  describe('user can query rows', () => {
    it('filters, orders and pages, counting the matches before paging', async () => {
      const { store, name, qty } = seedStore();
      await insertRows(store.id, { name, qty }, [['a', 5], ['b', 1], ['c', 9], ['d', 3]]);

      const response = await call('GET', `/api/data-stores/${store.id}/rows?${q({
        projectId: 'p1', where: [{ columnId: qty.id, op: 'gte', value: 3 }], orderBy: [{ columnId: qty.id, dir: 'desc' }], limit: '2', offset: '1',
      })}`);
      const page = await json(response);

      expect(response.status).toBe(200);
      expect(page.items.map((row: any) => row.data[name.id])).toEqual(['a', 'd']);
      expect(page).toMatchObject({ total: 3, limit: 2, offset: 1 });
    });

    it('defaults to 100 rows a page and refuses a limit over 1000', async () => {
      const { store } = seedStore();

      const page = await json(await call('GET', `/api/data-stores/${store.id}/rows?projectId=p1`));
      const tooMany = await call('GET', `/api/data-stores/${store.id}/rows?projectId=p1&limit=1001`);

      expect(page).toMatchObject({ items: [], total: 0, limit: 100, offset: 0 });
      expect(tooMany.status).toBe(400);
    });

    it('refuses a malformed filter, an unknown column or a bad operator with 400', async () => {
      const { store } = seedStore();

      const notJson = await call('GET', `/api/data-stores/${store.id}/rows?projectId=p1&where=%7Bnope`);
      const unknownColumn = await call('GET', `/api/data-stores/${store.id}/rows?${q({ projectId: 'p1', where: [{ columnId: 'ghost', op: 'eq', value: 1 }] })}`);
      const badOperator = await call('GET', `/api/data-stores/${store.id}/rows?${q({ projectId: 'p1', where: [{ columnId: 'x', op: 'like', value: 1 }] })}`);
      const badOrder = await call('GET', `/api/data-stores/${store.id}/rows?${q({ projectId: 'p1', orderBy: [{ columnId: 'x', dir: 'up' }] })}`);

      expect([notJson.status, unknownColumn.status, badOperator.status, badOrder.status]).toEqual([400, 400, 400, 400]);
    });

    it('returns the same rows as the MCP query_data_store tool for the same filter', async () => {
      const { store, name, qty } = seedStore();
      await insertRows(store.id, { name, qty }, [['a', 5], ['b', 1], ['c', 9]]);
      const where = [{ columnId: qty.id, op: 'gt', value: 2 }];
      const orderBy = [{ columnId: qty.id, dir: 'asc' }];
      const client = new Client({ name: 'test', version: '0.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${mcpToken}` } } }));

      const viaMcp = JSON.parse(((await client.callTool({ name: 'query_data_store', arguments: { store: store.id, where, order_by: orderBy } })) as { content: { text: string }[] }).content[0]!.text);
      const viaHttp = await json(await call('GET', `/api/data-stores/${store.id}/rows?${q({ projectId: 'p1', where, orderBy })}`));

      expect(viaHttp.items).toMatchObject(viaMcp.rows);
    });
  });

  describe('user can read a row history and the views', () => {
    it('shows the changes newest first with who made them', async () => {
      const { store, name, qty } = seedStore();
      const [bolt] = (await insertRows(store.id, { name, qty }, [['bolt', 1]])).items;
      await call('PATCH', `/api/data-stores/${store.id}/rows`, { projectId: 'p1', updates: [{ rowId: bolt!.id, patch: { [qty.id]: 2 } }] });
      stores.updateRow(store.id, bolt!.id, { projectId: 'p1', patch: { [qty.id]: 3 }, actor: AGENT });

      const response = await call('GET', `/api/data-stores/${store.id}/rows/${bolt!.id}/changes?projectId=p1`);
      const { items, total } = await json(response);

      expect(response.status).toBe(200);
      expect(total).toBe(3);
      expect(items.map((entry: any) => [entry.actorKind, entry.actorLabel])).toEqual([['agent', '⛏️ Gimli'], ['human', 'You'], ['human', 'You']]);
      expect(items[0].change).toEqual({ [qty.id]: { from: 2, to: 3 } });
      expect(items[2].change).toEqual({ kind: 'create' });
    });

    it('bounds the history by limit while still counting every change, and refuses a limit over 500', async () => {
      const { store, name, qty } = seedStore();
      const [bolt] = (await insertRows(store.id, { name, qty }, [['bolt', 1]])).items;
      await call('PATCH', `/api/data-stores/${store.id}/rows`, { projectId: 'p1', updates: [{ rowId: bolt!.id, patch: { [qty.id]: 2 } }] });

      const page = await json(await call('GET', `/api/data-stores/${store.id}/rows/${bolt!.id}/changes?projectId=p1&limit=1`));
      const tooMany = await call('GET', `/api/data-stores/${store.id}/rows/${bolt!.id}/changes?projectId=p1&limit=501`);

      expect(page.items).toHaveLength(1);
      expect(page.total).toBe(2);
      expect(tooMany.status).toBe(400);
    });

    it('pages the history by offset and answers the page shape with the real total', async () => {
      const { store, name, qty } = seedStore();
      const [bolt] = (await insertRows(store.id, { name, qty }, [['bolt', 1]])).items;
      for (const quantity of [2, 3]) await call('PATCH', `/api/data-stores/${store.id}/rows`, { projectId: 'p1', updates: [{ rowId: bolt!.id, patch: { [qty.id]: quantity } }] });
      const changesPath = `/api/data-stores/${store.id}/rows/${bolt!.id}/changes?projectId=p1`;

      const everything = await json(await call('GET', changesPath));
      const secondNewest = await json(await call('GET', `${changesPath}&limit=1&offset=1`));

      expect(secondNewest).toEqual({ items: [everything.items[1]], total: 3, limit: 1, offset: 1 });
    });

    it('asks the repository for only the requested number of changes', async () => {
      const { store, name, qty } = seedStore();
      const [bolt] = (await insertRows(store.id, { name, qty }, [['bolt', 1]])).items;
      const rowHistory = vi.spyOn(storeRepo, 'rowHistory');

      await call('GET', `/api/data-stores/${store.id}/rows/${bolt!.id}/changes?projectId=p1&limit=5`);

      expect(rowHistory).toHaveBeenCalledWith(bolt!.id, expect.objectContaining({ limit: 5 }));
    });

    it('answers 404 for a row without history', async () => {
      const { store } = seedStore();

      const response = await call('GET', `/api/data-stores/${store.id}/rows/nope/changes?projectId=p1`);

      expect(response.status).toBe(404);
    });

    it('answers 404 for the history of a row that belongs to another store of the same project', async () => {
      const storeA = seedStore('A');
      const storeB = seedStore('B');
      const [rowOfB] = (await insertRows(storeB.store.id, storeB, [['bolt', 1]])).items;

      const underOwnStore = await call('GET', `/api/data-stores/${storeB.store.id}/rows/${rowOfB!.id}/changes?projectId=p1`);
      const underOtherStore = await call('GET', `/api/data-stores/${storeA.store.id}/rows/${rowOfB!.id}/changes?projectId=p1`);

      expect(underOwnStore.status).toBe(200);
      expect(underOtherStore.status).toBe(404);
    });

    it('lists the saved views of a store', async () => {
      const { store, status } = seedStore();
      const view = stores.createView(store.id, { projectId: 'p1', displayName: 'Board', viewType: 'kanban', config: { groupByColumnId: status.id } });

      const response = await call('GET', `/api/data-stores/${store.id}/views?projectId=p1`);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ items: [view] });
    });
  });

  it('user can create a store, fill it, query it filtered and ordered, update a row and read its history', async () => {
    const created = await json(await call('POST', '/api/data-stores', { projectId: 'p1', displayName: 'Stock' }));
    const name = stores.addColumn(created.id, { projectId: 'p1', displayName: 'name', columnType: 'text' });
    const qty = stores.addColumn(created.id, { projectId: 'p1', displayName: 'qty', columnType: 'number' });
    const inserted = await insertRows(created.id, { name, qty }, [['bolt', 5], ['nut', 1], ['screw', 9]]);
    const filtered = await json(await call('GET', `/api/data-stores/${created.id}/rows?${q({ projectId: 'p1', where: [{ columnId: qty.id, op: 'gt', value: 2 }], orderBy: [{ columnId: qty.id, dir: 'desc' }] })}`));
    const updated = await json(await call('PATCH', `/api/data-stores/${created.id}/rows`, { projectId: 'p1', updates: [{ rowId: inserted.items[1]!.id, patch: { [qty.id]: 50 } }] }));
    const history = await json(await call('GET', `/api/data-stores/${created.id}/rows/${inserted.items[1]!.id}/changes?projectId=p1`));

    expect(filtered.items.map((row: any) => row.data[name.id])).toEqual(['screw', 'bolt']);
    expect(updated.items[0].data[qty.id]).toBe(50);
    expect(history.items.map((entry: any) => entry.actorKind)).toEqual(['human', 'human']);
  });
});
