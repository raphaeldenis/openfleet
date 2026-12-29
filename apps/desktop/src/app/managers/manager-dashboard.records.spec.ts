import { render, screen, within } from '@testing-library/angular/zoneless';
import { signal } from '@angular/core';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { EMPTY, of } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { ManagerDashboardComponent } from './manager-dashboard.component';
import { FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';

const SESSION = { id: 'm1', name: 'Lead', emoji: '🧭', role: 'manager', state: 'idle', harness: 'claude-cli', projectId: 'p1' };
const MANAGER = { sessionId: 'm1', pulseSeconds: 1800, pulseEnabled: true, childrenCap: 2, missionText: 'x', nextPulseAt: new Date(Date.now() + 42_000).toISOString(), childrenCount: 0 };

const JOURNAL_STORE = {
  id: 'log', projectId: 'p1', displayName: 'Manager journal',
  columns: [
    { id: 'col-time', displayName: 'Time', columnType: 'date' },
    { id: 'col-entry', displayName: 'Entry', columnType: 'text' },
  ],
};
const rowOf = (id: string, time: string, entry: string) => ({ id, storeId: 'log', data: { 'col-time': time, 'col-entry': entry }, createdAt: time });

const governanceApi = {
  getManagerGovernance: () => Promise.resolve({ resourceGrants: [], pending: [], queued: [], denied: [], history: [], governanceEvictedDenials: 0 }),
  getManagerProfile: () => Promise.resolve({ manager: MANAGER, scapeImport: 'not_imported' }),
  listProjects: () => Promise.resolve({ items: [] }),
};

async function renderManagerBoundTo(binding: { logStoreId?: string; missionNoteId?: string }, api: object) {
  const events = {
    sessions: signal([SESSION]), managers: signal([{ ...MANAGER, ...binding }]), approvals: signal([]), proposals: signal([]), escalations: signal([]),
    knownEscalationIds: signal(new Set()), queuedCountOf: () => 0, reconnectCount: signal(0), lawChanges: EMPTY, noteChanges: EMPTY,
    snapshotReceived: signal(true), workingStates: signal(new Map()), workingStatesReported: signal(false),
    workingStateMaxAgeMinutes: signal(30), workingStateMaxBytes: signal(6144),
  };
  const { fixture } = await render(ManagerDashboardComponent, {
    providers: [
      provideRouter([]),
      { provide: ActivatedRoute, useValue: { paramMap: of(convertToParamMap({ id: 'm1' })) } },
      { provide: FleetEventsService, useValue: events },
      { provide: FleetApiService, useValue: { ...governanceApi, ...api } },
    ],
  });
  await fixture.whenStable();
}

describe('the journal of a manager', () => {
  const journalApi = () => ({
    getDataStore: vi.fn().mockResolvedValue(JOURNAL_STORE),
    queryDataStore: vi.fn().mockResolvedValue({ items: [rowOf('r2', '2026-12-29T14:10:00', 'Gimli gated on git push'), rowOf('r1', '2026-12-29T14:04:00', 'Spawned Nori')], total: 14, limit: 20, offset: 0 }),
  });

  it('user reads the latest entries of the log table with their time, and how many more rows there are', async () => {
    const api = journalApi();
    await renderManagerBoundTo({ logStoreId: 'log' }, api);

    const journal = await screen.findByRole('region', { name: /^Journal/ });

    expect(journal).toHaveTextContent('Manager journal');
    expect(journal).toHaveTextContent('latest 20');
    expect(within(journal).getAllByRole('listitem').map((entry) => entry.textContent?.replace(/\s+/g, ' ').trim())).toEqual(['14:10 Gimli gated on git push', '14:04 Spawned Nori']);
    expect(journal).toHaveTextContent('+ 12 more rows');
    expect(within(journal).getByRole('link', { name: 'Open table' })).toHaveAttribute('href', '/tables?projectId=p1&storeId=log');
    expect(api.queryDataStore).toHaveBeenCalledWith({ projectId: 'p1', storeId: 'log', orderBy: [{ columnId: 'col-time', dir: 'desc' }], limit: 20 });
  });

  it('user reads that the journal could not be loaded', async () => {
    await renderManagerBoundTo({ logStoreId: 'log' }, { getDataStore: () => Promise.reject(new Error('down')) });

    const journal = await screen.findByRole('region', { name: /^Journal/ });

    expect(within(journal).getByRole('alert')).toBeVisible();
  });

  it('user reads that an empty log table has no entry', async () => {
    await renderManagerBoundTo({ logStoreId: 'log' }, { getDataStore: () => Promise.resolve(JOURNAL_STORE), queryDataStore: () => Promise.resolve({ items: [], total: 0, limit: 20, offset: 0 }) });

    expect(await screen.findByText('No journal entries yet.')).toBeVisible();
  });
});

describe('the mission note of a manager', () => {
  const BODY = '# Q3 desktop parity\n\nShip reconnect and budgets.\n\nSee @note:n2, @table:t1, @playbook:pb1, @repo:r1 and @note:n2 again.';
  const noteApi = () => ({
    getNote: vi.fn((_projectId: string, noteId: string) =>
      noteId === 'mission' ? Promise.resolve({ id: 'mission', title: 'Q3 desktop parity', bodyMd: BODY }) : Promise.resolve({ id: 'n2', title: 'daemon-protocol', bodyMd: '' })),
    listDataStores: () => Promise.resolve({ items: [{ id: 't1', displayName: 'backlog' }] }),
    queryDataStore: () => Promise.resolve({ items: [], total: 12, limit: 1, offset: 0 }),
    listPlaybooks: () => Promise.resolve([{ id: 'pb1', name: 'open-pr', flow: { cells: [{}, {}, {}, {}, {}] } }]),
  });

  it('user reads its title, its first paragraph and a link to edit it', async () => {
    await renderManagerBoundTo({ missionNoteId: 'mission' }, noteApi());

    const card = await screen.findByRole('region', { name: 'Mission note' });

    expect(card).toHaveTextContent('Q3 desktop parity');
    expect(card).toHaveTextContent('Ship reconnect and budgets.');
    expect(within(card).getByRole('link', { name: 'Edit note' })).toHaveAttribute('href', '/notes?projectId=p1&noteId=mission');
  });

  it('user reads each mentioned item once, by name, and which one cannot be resolved', async () => {
    await renderManagerBoundTo({ missionNoteId: 'mission' }, noteApi());

    const card = await screen.findByRole('region', { name: 'Mission note' });
    const mentioned = await within(card).findAllByRole('listitem');

    expect(mentioned.map((item) => item.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
      '▸ @note daemon-protocol',
      '▸ @table backlog 12 rows',
      '▸ @playbook open-pr 5 cells',
      '▸ @repo r1 not resolved',
    ]);
  });

  it('user reads that the mission note could not be loaded', async () => {
    await renderManagerBoundTo({ missionNoteId: 'mission' }, { getNote: () => Promise.reject(new Error('down')) });

    const card = await screen.findByRole('region', { name: 'Mission note' });

    expect(within(card).getByRole('alert')).toBeVisible();
  });
});
