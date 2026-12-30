import { provideRouter } from '@angular/router';
import { render, screen } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import type { DataStore, DsColumn, DsRow, DsRowHistoryEntry } from '@openfleet/shared';
import { describe, expect, it, vi } from 'vitest';
import { ApiError, FleetApiService } from '../core/fleet-api.service';
import { TablesViewComponent } from './tables-view.component';

const NOW = '2026-09-29T10:00:00.000Z';

const store = (id: string, displayName: string): DataStore => ({ id, projectId: 'p1', displayName, createdAt: NOW, updatedAt: NOW });
const page = <T>(items: T[], total = items.length) => ({ items, total, limit: 100, offset: 0 });
const row = (id: string, data: Record<string, unknown>): DsRow => ({ id, storeId: 's1', data, rev: 1, createdAt: NOW, updatedAt: NOW });
const columns: DsColumn[] = [
  { id: 'c-title', storeId: 's1', displayName: 'Title', columnType: 'text', format: 'longText', options: null, sortOrder: 0 },
  { id: 'c-status', storeId: 's1', displayName: 'Status', columnType: 'select', sortOrder: 1, options: [{ id: 'todo', label: 'todo' }] },
];
const staleRows = [row('r1', { 'c-title': 'First', 'c-status': 'archived' }), row('r2', { 'c-title': 'Second', 'c-status': 'archived' })];
const freshRows = [row('r1', { 'c-title': 'First', 'c-status': 'todo' })];

function fakeApi(rows: DsRow[] = freshRows) {
  return {
    listProjects: vi.fn().mockResolvedValue(page([{ id: 'p1', name: 'openfleet', docsFolderPath: null }])),
    listDataStores: vi.fn().mockResolvedValue(page([store('s1', 'backlog')])),
    createDataStore: vi.fn().mockResolvedValue(store('s3', 'sprint')),
    getDataStore: vi.fn().mockResolvedValue({ ...store('s1', 'backlog'), columns }),
    queryDataStore: vi.fn().mockResolvedValue(page(rows)),
    insertRows: vi.fn().mockResolvedValue({ items: [] }),
    updateRows: vi.fn().mockResolvedValue({ items: [] }),
    listRowChanges: vi.fn().mockResolvedValue({ items: [], total: 0 }),
    listViews: vi.fn().mockResolvedValue({ items: [] }),
  };
}

const renderView = (api: ReturnType<typeof fakeApi>) => render(TablesViewComponent, { providers: [{ provide: FleetApiService, useValue: api }, provideRouter([])] });

describe('confirming "Clear those values"', () => {
  const askToClear = async () => userEvent.click(await screen.findByTestId('tables-clear-mismatches'));
  const confirmation = () => screen.getByRole('group', { name: 'Confirm clearing values' });
  const cancelHasFocus = () => vi.waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus());

  it('user is asked first, with the number of values, on Cancel', async () => {
    const api = fakeApi(staleRows);
    await renderView(api);

    await askToClear();

    expect(confirmation()).toHaveTextContent('Clear 2 values?');
    expect(confirmation()).not.toHaveTextContent('loaded rows');
    await cancelHasFocus();
    expect(api.updateRows).not.toHaveBeenCalled();
  });

  it('user presses Escape, nothing is cleared and focus returns to the clear button', async () => {
    const api = fakeApi(staleRows);
    await renderView(api);
    await askToClear();
    await cancelHasFocus();

    await userEvent.keyboard('{Escape}');

    expect(screen.queryByRole('group', { name: 'Confirm clearing values' })).toBeNull();
    await vi.waitFor(() => expect(screen.getByTestId('tables-clear-mismatches')).toHaveFocus());
    expect(api.updateRows).not.toHaveBeenCalled();
  });

  it('user confirms and the values are cleared', async () => {
    const api = fakeApi(staleRows);
    await renderView(api);
    await askToClear();

    await userEvent.click(screen.getByRole('button', { name: 'Confirm clearing' }));

    expect(api.updateRows).toHaveBeenCalledTimes(1);
  });

  it('user is told that only the loaded rows are cleared when more rows exist', async () => {
    const api = fakeApi();
    api.queryDataStore.mockResolvedValue(page(staleRows, 1200));
    await renderView(api);

    await askToClear();

    expect(confirmation()).toHaveTextContent('Only the 2 loaded rows of 1200 are cleared.');
  });

  it('user clearing a single value is asked about "1 value"', async () => {
    await renderView(fakeApi([staleRows[0]!]));

    await askToClear();

    expect(confirmation()).toHaveTextContent('Clear 1 value?');
  });

  it('user who opens the rows instead is no longer being asked', async () => {
    await renderView(fakeApi(staleRows));
    await askToClear();

    await userEvent.click(screen.getByTestId('tables-view-rows'));

    expect(screen.queryByRole('group', { name: 'Confirm clearing values' })).toBeNull();
    await vi.waitFor(() => expect(screen.getByTestId('tables-clear-mismatches')).toHaveFocus());
  });

  it('user who loads more rows is asked again, with the new number of values', async () => {
    const api = fakeApi();
    api.queryDataStore
      .mockResolvedValueOnce(page([staleRows[0]!], 2))
      .mockResolvedValueOnce(page([staleRows[1]!], 2));
    await renderView(api);
    await askToClear();

    await userEvent.click(screen.getByTestId('tables-load-more'));

    expect(screen.queryByRole('group', { name: 'Confirm clearing values' })).toBeNull();
    await askToClear();
    expect(confirmation()).toHaveTextContent('Clear 2 values?');
    expect(api.updateRows).not.toHaveBeenCalled();
  });
});

describe('a failed action says why', () => {
  const timeout = new DOMException('signal timed out', 'TimeoutError');

  it.each([
    { failure: 'a 413', error: new ApiError(413, 'POST → 413', 'payload_too_large'), copy: 'The request is too large.' },
    { failure: 'a bare 413', error: new ApiError(413, 'POST → 413'), copy: 'The request is too large.' },
    { failure: 'a 429', error: new ApiError(429, 'POST → 429'), copy: 'Too many requests — try again in a moment.' },
    { failure: 'a timeout', error: timeout, copy: 'Can’t reach the OpenFleet daemon' },
  ])('when adding a row fails with $failure', async ({ error, copy }) => {
    const api = fakeApi();
    api.insertRows.mockRejectedValue(error);
    await renderView(api);
    await screen.findByTestId('table-grid');

    await userEvent.click(screen.getByTestId('tables-add-row'));

    expect(await screen.findByTestId('tables-action-error')).toHaveTextContent(`That change could not be saved. ${copy}`);
  });

  it('when creating a table fails with a 429', async () => {
    const api = fakeApi();
    api.createDataStore.mockRejectedValue(new ApiError(429, 'POST → 429'));
    await renderView(api);
    await screen.findByTestId('table-grid');
    await userEvent.click(screen.getByTestId('table-add'));

    await userEvent.type(screen.getByTestId('tables-new-name'), 'sprint{Enter}');

    expect(await screen.findByTestId('tables-create-error')).toHaveTextContent('Could not create the table. Too many requests — try again in a moment.');
  });

  it('when saving a cell fails with a 413', async () => {
    const api = fakeApi();
    api.updateRows.mockRejectedValue(new ApiError(413, 'PATCH → 413'));
    await renderView(api);
    await userEvent.click(await screen.findByRole('button', { name: 'Edit Title in row r1' }));
    await userEvent.type(screen.getByLabelText('Title'), ' more');

    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('The request is too large.')).toBeTruthy();
  });

  it('when loading a table is refused with a 429', async () => {
    const api = fakeApi();
    api.getDataStore.mockRejectedValue(new ApiError(429, 'GET → 429'));

    await renderView(api);

    expect(await screen.findByTestId('tables-load-error')).toHaveTextContent('Too many requests — try again in a moment.');
  });
});

describe('a table created while the table list still loads', () => {
  it('keeps its pill and stays open when the older list arrives', async () => {
    const api = fakeApi();
    let deliverList!: (list: unknown) => void;
    api.listDataStores.mockReturnValue(new Promise((resolve) => { deliverList = resolve; }));
    const { fixture } = await renderView(api);
    await vi.waitFor(() => expect(api.listDataStores).toHaveBeenCalled());
    await userEvent.click(await screen.findByTestId('table-add'));
    await userEvent.type(screen.getByTestId('tables-new-name'), 'sprint{Enter}');
    await screen.findByTestId('table-pill-s3');

    deliverList(page([store('s1', 'backlog')]));
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();

    expect(screen.getByTestId('table-pill-s1')).toBeTruthy();
    expect(screen.getByTestId('table-pill-s3')).toHaveTextContent('sprint');
    expect(api.queryDataStore).toHaveBeenLastCalledWith(expect.objectContaining({ storeId: 's3' }));
  });
});

describe('a table list that already holds the table being created', () => {
  it('shows its pill once', async () => {
    const api = fakeApi();
    let finishCreating!: (created: DataStore) => void;
    api.createDataStore.mockReturnValue(new Promise((resolve) => { finishCreating = resolve; }));
    api.listDataStores.mockResolvedValue(page([store('s1', 'backlog'), store('s3', 'sprint')]));
    const { fixture } = await renderView(api);
    await screen.findByTestId('table-grid');
    await userEvent.click(screen.getByTestId('table-add'));
    await userEvent.type(screen.getByTestId('tables-new-name'), 'sprint{Enter}');

    finishCreating(store('s3', 'sprint'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();

    expect(screen.getAllByTestId('table-pill-s3')).toHaveLength(1);
  });
});

describe('history longer than one page', () => {
  const entries = (count: number): DsRowHistoryEntry[] =>
    Array.from({ length: count }, (_unused, index) => ({ seq: index, id: `h${index}`, rowId: 'r1', actorKind: 'agent', actorLabel: 'Gimli', createdAt: NOW, change: { kind: 'create' } }) as DsRowHistoryEntry);

  it.each([
    { total: 7, notice: 'Showing the latest 3 of 7 changes.' },
    { total: 3, notice: null },
  ])('says it is cut only when the daemon holds more ($total changes)', async ({ total, notice }) => {
    const api = fakeApi();
    api.listRowChanges.mockResolvedValue({ items: entries(3), total });
    await renderView(api);

    await userEvent.click(await screen.findByTestId('grid-row-r1'));
    await screen.findByTestId('history-entry-h0');

    expect(screen.queryByTestId('history-truncated')?.textContent?.trim() ?? null).toBe(notice);
  });
});
