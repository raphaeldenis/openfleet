import { render, screen, within } from '@testing-library/angular/zoneless';
import { signal } from '@angular/core';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject, EMPTY, Subject } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { ManagerDashboardComponent } from './manager-dashboard.component';
import { FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';

const SESSION = { id: 'm1', name: 'Lead', emoji: '🧭', role: 'manager', state: 'idle', harness: 'claude-cli', projectId: 'p1' };
const MANAGER = { sessionId: 'm1', pulseSeconds: 1800, pulseEnabled: true, childrenCap: 2, missionText: 'x', nextPulseAt: new Date(Date.now() + 42_000).toISOString(), childrenCount: 0 };

const TIME_COLUMN = { id: 'col-time', displayName: 'Time', columnType: 'date' };
const ENTRY_COLUMN = { id: 'col-entry', displayName: 'Entry', columnType: 'text' };
const storeWith = (columns: object[], displayName = 'Manager journal') => ({ id: 'log', projectId: 'p1', displayName, columns });
const JOURNAL_STORE = storeWith([TIME_COLUMN, ENTRY_COLUMN]);

interface FakeRow { id: string; data: Record<string, string>; createdAt: string }
interface RowQuery { orderBy?: { columnId: string; dir: 'asc' | 'desc' }[]; limit?: number; offset?: number }

/** Rows in the order they are created: entry 1 is the oldest. */
const rowsNumbered = (count: number): FakeRow[] =>
  Array.from({ length: count }, (_, index) => {
    const time = `2026-12-29T14:${String(index).padStart(2, '0')}:00`;
    return { id: `r${index + 1}`, data: { 'col-time': time, 'col-entry': `entry ${index + 1}` }, createdAt: time };
  });

/** Answers as the rows route does: creation order unless an order is asked, then offset and limit, and the count of all rows. */
const pageOf = (rows: FakeRow[]) => ({ orderBy, limit = 100, offset = 0 }: RowQuery) => {
  const [order] = orderBy ?? [];
  const sorted = order ? [...rows].sort((a, b) => a.data[order.columnId].localeCompare(b.data[order.columnId]) * (order.dir === 'desc' ? -1 : 1)) : rows;
  return Promise.resolve({ items: sorted.slice(offset, offset + limit), total: rows.length, limit, offset });
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((onResolve, onReject) => { resolve = onResolve; reject = onReject; });
  return { promise, resolve, reject };
}

const governanceApi = {
  getManagerGovernance: () => Promise.resolve({ resourceGrants: [], pending: [], queued: [], denied: [], history: [], governanceEvictedDenials: 0 }),
  getManagerProfile: () => Promise.resolve({ manager: MANAGER, scapeImport: 'not_imported' }),
  listProjects: () => Promise.resolve({ items: [] }),
};

interface Binding { logStoreId?: string; missionNoteId?: string }

async function renderManagerBoundTo(binding: Binding, api: object, secondBinding: Binding = {}) {
  const paramMap = new BehaviorSubject(convertToParamMap({ id: 'm1' }));
  const noteChanges = new Subject<unknown>();
  const events = {
    sessions: signal([SESSION, { ...SESSION, id: 'm2', name: 'Second' }]),
    managers: signal([{ ...MANAGER, ...binding }, { ...MANAGER, sessionId: 'm2', ...secondBinding }]),
    approvals: signal([]), proposals: signal([]), escalations: signal([]),
    knownEscalationIds: signal(new Set()), queuedCountOf: () => 0, reconnectCount: signal(0), lawChanges: EMPTY, noteChanges,
    snapshotReceived: signal(true), deliveredMessageIds: signal(new Set<string>()), workingStates: signal(new Map()), workingStatesReported: signal(false),
    workingStateMaxAgeMinutes: signal(30), workingStateMaxBytes: signal(6144),
  };
  const { fixture } = await render(ManagerDashboardComponent, {
    providers: [
      provideRouter([]),
      { provide: ActivatedRoute, useValue: { paramMap } },
      { provide: FleetEventsService, useValue: events },
      { provide: FleetApiService, useValue: { ...governanceApi, ...api } },
    ],
  });
  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await fixture.whenStable();
  };
  await settle();
  const openSecondManager = async () => {
    paramMap.next(convertToParamMap({ id: 'm2' }));
    await settle();
  };
  const announceNoteChange = async () => {
    noteChanges.next({ type: 'note.updated' });
    await settle();
  };
  return { settle, openSecondManager, announceNoteChange };
}

const journalRegion = () => screen.findByRole('region', { name: /^Journal/ });
const missionCard = () => screen.findByRole('region', { name: 'Mission note' });
const textsOfItems = (container: HTMLElement) => within(container).queryAllByRole('listitem').map((item) => item.textContent?.replace(/\s+/g, ' ').trim() ?? '');
const entriesShownIn = (container: HTMLElement) => textsOfItems(container).map((text) => text.replace(/^\d\d:\d\d /, ''));
const entriesFrom = (newest: number, oldest: number) => Array.from({ length: newest - oldest + 1 }, (_, index) => `entry ${newest - index}`);

describe('the journal of a manager', () => {
  const journalApi = (rows: FakeRow[], store = JOURNAL_STORE) => ({ getDataStore: () => Promise.resolve(store), queryDataStore: vi.fn(pageOf(rows)) });

  it('user reads the 20 newest entries with their time, and how many more rows there are', async () => {
    await renderManagerBoundTo({ logStoreId: 'log' }, journalApi(rowsNumbered(25)));

    const journal = await journalRegion();

    expect(journal).toHaveTextContent('Manager journal');
    expect(journal).toHaveTextContent('latest 20');
    expect(textsOfItems(journal)[0]).toBe('14:24 entry 25');
    expect(entriesShownIn(journal)).toEqual(entriesFrom(25, 6));
    expect(journal).toHaveTextContent('+ 5 more rows');
    expect(within(journal).getByRole('link', { name: 'Open table' })).toHaveAttribute('href', '/tables?projectId=p1&storeId=log');
  });

  it('user reads the 20 newest entries, newest first, of a log table without a time column', async () => {
    await renderManagerBoundTo({ logStoreId: 'log' }, journalApi(rowsNumbered(25), storeWith([ENTRY_COLUMN])));

    const journal = await journalRegion();

    expect(entriesShownIn(journal)).toEqual(entriesFrom(25, 6));
    expect(journal).toHaveTextContent('+ 5 more rows');
  });

  it('user reads that a log table has no column the journal can show', async () => {
    await renderManagerBoundTo({ logStoreId: 'log' }, journalApi(rowsNumbered(2), storeWith([TIME_COLUMN, { ...ENTRY_COLUMN, displayName: 'Summary' }])));

    const journal = await journalRegion();

    expect(journal).toHaveTextContent('This table has no “Journal” or “Entry” text column.');
    expect(entriesShownIn(journal)).toEqual([]);
  });

  it('user reads that the journal could not be loaded', async () => {
    await renderManagerBoundTo({ logStoreId: 'log' }, { getDataStore: () => Promise.reject(new Error('down')) });

    expect(within(await journalRegion()).getByRole('alert')).toBeVisible();
  });

  it('user does not read the error of one manager journal on the next one while it loads', async () => {
    const api = { getDataStore: ({ storeId }: { storeId: string }) => (storeId === 'log' ? Promise.reject(new Error('down')) : new Promise(() => undefined)) };
    const { openSecondManager } = await renderManagerBoundTo({ logStoreId: 'log' }, api, { logStoreId: 'log2' });

    await openSecondManager();

    expect(within(await journalRegion()).queryByRole('alert')).toBeNull();
  });

  it('user keeps the journal of the manager on screen when the previous one answers late', async () => {
    const late = deferred<object>();
    const api = {
      getDataStore: ({ storeId }: { storeId: string }) => (storeId === 'log' ? late.promise : Promise.resolve(storeWith([ENTRY_COLUMN], 'Second journal'))),
      queryDataStore: pageOf(rowsNumbered(1)),
    };
    const { openSecondManager, settle } = await renderManagerBoundTo({ logStoreId: 'log' }, api, { logStoreId: 'log2' });
    await openSecondManager();

    late.resolve(storeWith([ENTRY_COLUMN], 'First journal'));
    await settle();

    expect(await journalRegion()).toHaveTextContent('Second journal');
  });

  it('user reads that an empty log table has no entry', async () => {
    await renderManagerBoundTo({ logStoreId: 'log' }, journalApi([]));

    expect(await screen.findByText('No journal entries yet.')).toBeVisible();
  });
});

describe('the mission note of a manager', () => {
  const BODY = '# Q3 desktop parity\n\nShip reconnect and budgets.\n\nSee @note:n2, @table:t1, @playbook:pb1, @repo:r1 and @note:n2 again.';
  const noteOf = (title: string, bodyMd: string) => ({ title, bodyMd });
  const tableMentions = (count: number) => Array.from({ length: count }, (_, index) => `@table:t${index}`).join(' ');
  const tables = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `t${index}`, displayName: `table ${index}` }));
  const noteApi = (body = BODY) => ({
    getNote: vi.fn((_projectId: string, noteId: string) => Promise.resolve(noteId === 'mission' ? noteOf('Q3 desktop parity', body) : noteOf('daemon-protocol', ''))),
    listDataStores: vi.fn(() => Promise.resolve({ items: [{ id: 't1', displayName: 'backlog' }] })),
    queryDataStore: vi.fn(() => Promise.resolve({ items: [], total: 12, limit: 1, offset: 0 })),
    listPlaybooks: vi.fn(() => Promise.resolve([{ id: 'pb1', name: 'open-pr', flow: { cells: [{}, {}, {}, {}, {}] } }])),
  });

  it('user reads its title, its first paragraph only and a link to edit it', async () => {
    await renderManagerBoundTo({ missionNoteId: 'mission' }, noteApi());

    const card = await missionCard();

    expect(card).toHaveTextContent('Q3 desktop parity');
    expect(card).toHaveTextContent('Ship reconnect and budgets.');
    expect(card).not.toHaveTextContent('See');
    expect(card).not.toHaveTextContent('again');
    expect(within(card).getByRole('link', { name: 'Edit note' })).toHaveAttribute('href', '/notes?projectId=p1&noteId=mission');
  });

  it('user reads each mentioned item once, by name, and which one cannot be resolved', async () => {
    await renderManagerBoundTo({ missionNoteId: 'mission' }, noteApi());

    expect(textsOfItems(await missionCard())).toEqual([
      '▸ @note daemon-protocol',
      '▸ @table backlog 12 rows',
      '▸ @playbook open-pr 5 cells',
      '▸ @repo r1 not resolved',
    ]);
  });

  it('asks for the tables and playbooks of the project once, whatever the number of mentions', async () => {
    const api = noteApi('@table:t1 @table:t2 @table:t3 @playbook:pb1 @playbook:pb2');
    await renderManagerBoundTo({ missionNoteId: 'mission' }, api);

    expect(api.listDataStores).toHaveBeenCalledTimes(1);
    expect(api.listPlaybooks).toHaveBeenCalledTimes(1);
  });

  it('resolves at most 6 mentions at a time', async () => {
    const counts: ReturnType<typeof deferred<object>>[] = [];
    const api = {
      ...noteApi(tableMentions(20)),
      listDataStores: () => Promise.resolve({ items: tables(20) }),
      queryDataStore: () => {
        const count = deferred<object>();
        counts.push(count);
        return count.promise;
      },
    };

    await renderManagerBoundTo({ missionNoteId: 'mission' }, api);

    expect(counts).toHaveLength(6);
  });

  it('stops resolving the mentions of a note once another manager is on screen', async () => {
    const late = deferred<object>();
    const api = { ...noteApi(), getNote: vi.fn((_projectId: string, noteId: string) => (noteId === 'mission' ? late.promise : Promise.resolve(noteOf('Second note', 'Second paragraph.')))) };
    const { openSecondManager, settle } = await renderManagerBoundTo({ missionNoteId: 'mission' }, api, { missionNoteId: 'mission2' });
    await openSecondManager();

    late.resolve(noteOf('First note', '@table:t1'));
    await settle();

    expect(api.listDataStores).not.toHaveBeenCalled();
    expect(await missionCard()).toHaveTextContent('Second paragraph.');
    expect(await missionCard()).not.toHaveTextContent('First note');
  });

  it('user keeps the newest version of the note when an older resolution ends late', async () => {
    const late = deferred<object>();
    const api = { ...noteApi('@table:t1'), queryDataStore: vi.fn(() => late.promise) };
    const { announceNoteChange, settle } = await renderManagerBoundTo({ missionNoteId: 'mission' }, api);
    api.getNote.mockImplementation(() => Promise.resolve(noteOf('Rewritten', 'New paragraph.')));
    await announceNoteChange();

    late.resolve({ total: 1 });
    await settle();

    expect(await missionCard()).toHaveTextContent('Rewritten');
    expect(textsOfItems(await missionCard())).toEqual([]);
  });

  it('user reads that the mission note could not be loaded', async () => {
    await renderManagerBoundTo({ missionNoteId: 'mission' }, { getNote: () => Promise.reject(new Error('down')) });

    expect(within(await missionCard()).getByRole('alert')).toBeVisible();
  });

  it('user does not read the error of one manager mission note on the next one while it loads', async () => {
    const api = { getNote: (_projectId: string, noteId: string) => (noteId === 'mission' ? Promise.reject(new Error('down')) : new Promise(() => undefined)) };
    const { openSecondManager } = await renderManagerBoundTo({ missionNoteId: 'mission' }, api, { missionNoteId: 'mission2' });

    await openSecondManager();

    expect(within(await missionCard()).queryByRole('alert')).toBeNull();
  });
});
