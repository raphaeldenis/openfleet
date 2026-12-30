import { render, screen } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { provideRouter } from '@angular/router';
import type { DsColumn, DsRow } from '@openfleet/shared';
import { describe, expect, it, vi } from 'vitest';
import { FleetApiService } from '../core/fleet-api.service';
import { TablesViewComponent } from './tables-view.component';

const NOW = '2026-09-29T10:00:00.000Z';
const page = <T>(items: T[]) => ({ items, total: items.length, limit: 100, offset: 0 });
const row = (id: string, data: Record<string, unknown>): DsRow => ({ id, storeId: 's1', data, rev: 1, createdAt: NOW, updatedAt: NOW });

const titleColumn: DsColumn = { id: 'c-title', storeId: 's1', displayName: 'Title', columnType: 'text', options: null, sortOrder: 0 };
const statusColumn: DsColumn = {
  id: 'c-status', storeId: 's1', displayName: 'Status', columnType: 'select', sortOrder: 1,
  options: [{ id: 'todo', label: 'todo' }, { id: 'done', label: 'done' }],
};

const openRow = row('r1', { 'c-title': 'Usage budgets', 'c-status': 'todo' });
const doneRow = row('r2', { 'c-title': 'Desktop reconnect', 'c-status': 'done' });
const statusNotDone = [{ columnId: 'c-status', op: 'neq', value: 'done' }];

async function renderTable({ columns = [titleColumn, statusColumn], filteredRows = [openRow], allRows = [openRow, doneRow] } = {}) {
  const store = (id: string, displayName: string) => ({ id, projectId: 'p1', displayName, createdAt: NOW, updatedAt: NOW });
  const api = {
    listProjects: vi.fn().mockResolvedValue(page([{ id: 'p1', name: 'openfleet', docsFolderPath: null }])),
    listDataStores: vi.fn().mockResolvedValue(page([store('s1', 'backlog'), store('s2', 'releases')])),
    getDataStore: vi.fn().mockImplementation(({ storeId }: { storeId: string }) => Promise.resolve({ ...store(storeId, storeId), columns })),
    queryDataStore: vi.fn().mockImplementation(({ where }: { where?: unknown }) => Promise.resolve(page(where ? filteredRows : allRows))),
    listViews: vi.fn().mockResolvedValue({ items: [] }),
    listRowChanges: vi.fn().mockResolvedValue({ items: [], total: 0 }),
  };
  await render(TablesViewComponent, { providers: [{ provide: FleetApiService, useValue: api }, provideRouter([])] });
  await screen.findByText('Desktop reconnect');
  return { api };
}

const filter = () => screen.getByRole<HTMLSelectElement>('combobox', { name: 'Filter rows' });
const chooseStatusNotDone = () => userEvent.selectOptions(filter(), 'Filter · Status ≠ done');

describe('TablesViewComponent row filter', () => {
  it('asks the daemon for the rows whose value differs from the chosen option', async () => {
    const { api } = await renderTable();

    await chooseStatusNotDone();

    await vi.waitFor(() => expect(screen.queryByText('Desktop reconnect')).not.toBeInTheDocument());
    expect(screen.getByText('Usage budgets')).toBeInTheDocument();
    expect(api.queryDataStore).toHaveBeenLastCalledWith(expect.objectContaining({ where: statusNotDone }));
  });

  it('shows every row again once the filter is removed', async () => {
    await renderTable();
    await chooseStatusNotDone();
    await vi.waitFor(() => expect(screen.queryByText('Desktop reconnect')).not.toBeInTheDocument());

    await userEvent.selectOptions(filter(), 'Filter');

    expect(await screen.findByText('Desktop reconnect')).toBeInTheDocument();
  });

  it('says that no row matches, not that the table is empty, and offers to clear the filter', async () => {
    await renderTable({ filteredRows: [] });

    await chooseStatusNotDone();

    expect(await screen.findByText('No row matches the filter')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Clear filter' }));
    expect(await screen.findByText('Desktop reconnect')).toBeInTheDocument();
  });

  it('drops the filter when another table opens', async () => {
    const { api } = await renderTable();
    await chooseStatusNotDone();

    await userEvent.click(screen.getByRole('button', { name: /releases/ }));

    await vi.waitFor(() => expect(api.queryDataStore.mock.lastCall![0]).toMatchObject({ storeId: 's2', where: undefined }));
    expect(filter().selectedOptions[0]).toHaveTextContent('Filter');
    expect(filter().value).toBe('');
  });

  const statusNotDoneToggle = () => screen.getByRole('button', { name: 'Filter · status ≠ done' });

  it('hides the done rows in one click, and shows them again in a second', async () => {
    const { api } = await renderTable();
    expect(statusNotDoneToggle()).toHaveAttribute('aria-pressed', 'false');

    await userEvent.click(statusNotDoneToggle());

    await vi.waitFor(() => expect(screen.queryByText('Desktop reconnect')).not.toBeInTheDocument());
    expect(api.queryDataStore).toHaveBeenLastCalledWith(expect.objectContaining({ where: statusNotDone }));
    expect(statusNotDoneToggle()).toHaveAttribute('aria-pressed', 'true');
    expect(filter().selectedOptions[0]).toHaveTextContent('Filter · Status ≠ done');

    await userEvent.click(statusNotDoneToggle());

    expect(await screen.findByText('Desktop reconnect')).toBeInTheDocument();
    expect(statusNotDoneToggle()).toHaveAttribute('aria-pressed', 'false');
    expect(filter().value).toBe('');
  });

  it('shows the one-click filter as on when the same choice comes from the select', async () => {
    await renderTable();

    await chooseStatusNotDone();

    expect(statusNotDoneToggle()).toHaveAttribute('aria-pressed', 'true');
  });

  it.each([
    ['no status column', { ...statusColumn, displayName: 'Priority' }],
    ['no done option', { ...statusColumn, options: [{ id: 'todo', label: 'todo' }, { id: 'doing', label: 'doing' }] }],
  ])('offers no one-click filter on a table with %s', async (_case, selectColumn) => {
    const doingRow = row('r2', { 'c-title': 'Desktop reconnect', 'c-status': 'todo' });
    await renderTable({ columns: [titleColumn, selectColumn], allRows: [openRow, doingRow] });

    expect(filter()).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Filter · status ≠ done' })).not.toBeInTheDocument();
  });

  it('offers no filter on a table without a select column', async () => {
    await renderTable({ columns: [titleColumn] });

    expect(screen.queryByRole('combobox', { name: 'Filter rows' })).not.toBeInTheDocument();
  });
});
