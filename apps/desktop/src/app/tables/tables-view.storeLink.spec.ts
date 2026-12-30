import { render, screen, waitFor } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { inputBinding, signal } from '@angular/core';
import { provideRouter } from '@angular/router';
import type { DataStore } from '@openfleet/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FleetApiService } from '../core/fleet-api.service';
import { TablesViewComponent } from './tables-view.component';

const NOW = '2026-09-29T10:00:00.000Z';

afterEach(() => localStorage.clear());
const store = (id: string, displayName: string): DataStore => ({ id, projectId: 'p1', displayName, createdAt: NOW, updatedAt: NOW });
const page = <T>(items: T[]) => ({ items, total: items.length, limit: 100, offset: 0 });

function fakeApiWithTwoEmptyTables() {
  const stores = [store('s1', 'backlog'), store('s2', 'releases')];
  return {
    listProjects: vi.fn().mockResolvedValue(page([{ id: 'p1', name: 'openfleet', docsFolderPath: null }])),
    listDataStores: vi.fn().mockResolvedValue(page(stores)),
    getDataStore: vi.fn().mockImplementation(({ storeId }: { storeId: string }) => Promise.resolve({ ...stores.find((candidate) => candidate.id === storeId), columns: [] })),
    queryDataStore: vi.fn().mockResolvedValue(page([])),
    listViews: vi.fn().mockResolvedValue({ items: [] }),
  };
}

function createTableElsewhere(api: ReturnType<typeof fakeApiWithTwoEmptyTables>, created: DataStore) {
  api.listDataStores.mockResolvedValue(page([store('s1', 'backlog'), store('s2', 'releases'), created]));
  api.getDataStore.mockResolvedValue({ ...created, columns: [] });
}

async function renderViewOnBacklog() {
  const api = fakeApiWithTwoEmptyTables();
  const linkedStoreId = signal<string | undefined>('s1');
  await render(TablesViewComponent, {
    providers: [{ provide: FleetApiService, useValue: api }, provideRouter([])],
    bindings: [inputBinding('projectId', () => 'p1'), inputBinding('storeId', linkedStoreId)],
  });
  await screen.findByText('“backlog” has no rows');
  return { api, linkedStoreId };
}

const renderViewLinkedTo = (storeId: string | undefined) =>
  render(TablesViewComponent, {
    providers: [{ provide: FleetApiService, useValue: fakeApiWithTwoEmptyTables() }, provideRouter([])],
    bindings: [inputBinding('projectId', () => 'p1'), inputBinding('storeId', () => storeId)],
  });

describe('TablesViewComponent opened on a linked table', () => {
  it('opens the linked table instead of the first one', async () => {
    await renderViewLinkedTo('s2');

    expect(await screen.findByText('“releases” has no rows')).toBeVisible();
  });

  it('says the table is not found, opening none, when the link names no table of the project', async () => {
    await renderViewLinkedTo('s-from-another-project');

    expect(await screen.findByTestId('tables-not-found')).toBeVisible();
    expect(screen.queryByText('“backlog” has no rows')).toBeNull();
  });

  it('labels an unknown table "Table not found" and asks for no rows of it', async () => {
    const api = fakeApiWithTwoEmptyTables();
    await render(TablesViewComponent, {
      providers: [{ provide: FleetApiService, useValue: api }, provideRouter([])],
      bindings: [inputBinding('projectId', () => 'p1'), inputBinding('storeId', () => 's-deleted')],
    });

    expect(await screen.findByText('Table not found', { exact: true })).toBeVisible();
    expect(api.queryDataStore).not.toHaveBeenCalled();
    expect(api.getDataStore).not.toHaveBeenCalled();
    expect(api.listDataStores).toHaveBeenCalledTimes(2);
  });

  it('opens a linked table that was created while the view was open', async () => {
    const linkedStoreId = signal<string | undefined>(undefined);
    const api = fakeApiWithTwoEmptyTables();
    await render(TablesViewComponent, {
      providers: [{ provide: FleetApiService, useValue: api }, provideRouter([])],
      bindings: [inputBinding('projectId', () => 'p1'), inputBinding('storeId', linkedStoreId)],
    });
    expect(await screen.findByText('“backlog” has no rows')).toBeVisible();
    createTableElsewhere(api, store('s3', 'sprint'));

    linkedStoreId.set('s3');

    expect(await screen.findByText('“sprint” has no rows')).toBeVisible();
    expect(screen.queryByTestId('tables-not-found')).toBeNull();
  });

  it('opens a linked table that the first list does not hold yet', async () => {
    const api = fakeApiWithTwoEmptyTables();
    api.listDataStores.mockResolvedValueOnce(page([store('s1', 'backlog')]));
    await render(TablesViewComponent, {
      providers: [{ provide: FleetApiService, useValue: api }, provideRouter([])],
      bindings: [inputBinding('projectId', () => 'p1'), inputBinding('storeId', () => 's2')],
    });

    expect(await screen.findByText('“releases” has no rows')).toBeVisible();
  });

  it('ignores the answer of an earlier visit to the same link', async () => {
    const { api, linkedStoreId } = await renderViewOnBacklog();
    const answers: ((value: ReturnType<typeof page<DataStore>>) => void)[] = [];
    api.listDataStores.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    for (const [visit, storeId] of ['s3', 's-gone', 's3'].entries()) {
      linkedStoreId.set(storeId);
      await waitFor(() => expect(answers).toHaveLength(visit + 1));
    }
    api.getDataStore.mockResolvedValue({ ...store('s3', 'sprint'), columns: [] });

    answers[0]!(page([store('s1', 'backlog')]));
    await new Promise((resolve) => setTimeout(resolve));
    answers[2]!(page([store('s1', 'backlog'), store('s3', 'sprint')]));

    expect(await screen.findByText('“sprint” has no rows')).toBeVisible();
    expect(screen.queryByTestId('tables-not-found')).toBeNull();
  });

  it.each([
    { linked: 's2', name: 'releases' },
    { linked: 's1', name: 'backlog' },
  ])('shows the linked table “$name” after the list could not be reloaded for another link', async ({ linked, name }) => {
    const { api, linkedStoreId } = await renderViewOnBacklog();
    api.listDataStores.mockRejectedValueOnce(new Error('offline'));
    linkedStoreId.set('s-gone');
    await screen.findByTestId('tables-load-error');

    linkedStoreId.set(linked);

    expect(await screen.findByText(`“${name}” has no rows`)).toBeVisible();
    expect(screen.queryByTestId('tables-load-error')).toBeNull();
  });

  it('opens the table the user picks from the not-found state', async () => {
    await renderViewLinkedTo('s-deleted');
    await screen.findByTestId('tables-not-found');

    await userEvent.click(screen.getByTestId('table-pill-s2'));

    expect(await screen.findByText('“releases” has no rows')).toBeVisible();
    expect(screen.queryByTestId('tables-not-found')).toBeNull();
  });

  it('opens the first table when the link no longer names the missing one', async () => {
    const linkedStoreId = signal<string | undefined>('s-deleted');
    await render(TablesViewComponent, {
      providers: [{ provide: FleetApiService, useValue: fakeApiWithTwoEmptyTables() }, provideRouter([])],
      bindings: [inputBinding('projectId', () => 'p1'), inputBinding('storeId', linkedStoreId)],
    });
    await screen.findByTestId('tables-not-found');

    linkedStoreId.set(undefined);

    expect(await screen.findByText('“backlog” has no rows')).toBeVisible();
  });

  it('opens the first table of the project the user switches to after a not-found link', async () => {
    const api = fakeApiWithTwoEmptyTables();
    api.listProjects.mockResolvedValue(page([{ id: 'p1', name: 'openfleet', docsFolderPath: null }, { id: 'p2', name: 'other', docsFolderPath: null }]));
    await render(TablesViewComponent, {
      providers: [{ provide: FleetApiService, useValue: api }, provideRouter([])],
      bindings: [inputBinding('projectId', () => 'p1'), inputBinding('storeId', () => 's-deleted')],
    });
    await screen.findByTestId('tables-not-found');

    await userEvent.selectOptions(screen.getByTestId('tables-project-scope'), 'p2');

    expect(await screen.findByText('“backlog” has no rows')).toBeVisible();
    expect(screen.queryByTestId('tables-not-found')).toBeNull();
  });

  it('opens the linked table when the link changes while the view stays on the same project', async () => {
    const linkedStoreId = signal<string | undefined>(undefined);
    await render(TablesViewComponent, {
      providers: [{ provide: FleetApiService, useValue: fakeApiWithTwoEmptyTables() }, provideRouter([])],
      bindings: [inputBinding('projectId', () => 'p1'), inputBinding('storeId', linkedStoreId)],
    });
    expect(await screen.findByText('“backlog” has no rows')).toBeVisible();

    linkedStoreId.set('s2');

    expect(await screen.findByText('“releases” has no rows')).toBeVisible();
  });

  it('replaces the open table with the not-found state when the changed link names no table of the project', async () => {
    const linkedStoreId = signal<string | undefined>(undefined);
    const api = fakeApiWithTwoEmptyTables();
    await render(TablesViewComponent, {
      providers: [{ provide: FleetApiService, useValue: api }, provideRouter([])],
      bindings: [inputBinding('projectId', () => 'p1'), inputBinding('storeId', linkedStoreId)],
    });
    expect(await screen.findByText('“backlog” has no rows')).toBeVisible();

    linkedStoreId.set('s-from-another-project');

    expect(await screen.findByTestId('tables-not-found')).toBeVisible();
    expect(screen.queryByText('“backlog” has no rows')).toBeNull();
    expect(api.getDataStore).not.toHaveBeenCalledWith(expect.objectContaining({ storeId: 's-from-another-project' }));
  });

  it('opens the first table when no table is linked', async () => {
    await renderViewLinkedTo(undefined);

    expect(await screen.findByText('“backlog” has no rows')).toBeVisible();
  });
});
