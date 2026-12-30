import { render, screen } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router, RouterOutlet, withComponentInputBinding } from '@angular/router';
import type { DataStore } from '@openfleet/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FleetApiService } from '../core/fleet-api.service';
import { TablesViewComponent } from './tables-view.component';

const NOW = '2026-09-29T10:00:00.000Z';
const store = (projectId: string): DataStore => ({ id: `s-${projectId}`, projectId, displayName: `table of ${projectId}`, createdAt: NOW, updatedAt: NOW });
const page = <T>(items: T[]) => ({ items, total: items.length, limit: 100, offset: 0 });
const projectsNamed = (...ids: string[]) => page(ids.map((id) => ({ id, name: `project ${id}`, docsFolderPath: null })));

function fakeApi() {
  return {
    listProjects: vi.fn().mockResolvedValue(projectsNamed('p1', 'p2')),
    listDataStores: vi.fn().mockImplementation((projectId: string) => Promise.resolve(page([store(projectId)]))),
    getDataStore: vi.fn().mockImplementation(({ projectId }: { projectId: string }) => Promise.resolve({ ...store(projectId), columns: [] })),
    queryDataStore: vi.fn().mockResolvedValue(page([])),
    listViews: vi.fn().mockResolvedValue({ items: [] }),
  };
}

@Component({ template: 'inbox' })
class ElsewhereComponent {}

@Component({ imports: [RouterOutlet], template: '<router-outlet />' })
class HostComponent {}

async function openApp(url: string, api = fakeApi()) {
  const routes = [{ path: 'tables', component: TablesViewComponent }, { path: 'inbox', component: ElsewhereComponent }];
  await render(HostComponent, { providers: [{ provide: FleetApiService, useValue: api }, provideRouter(routes, withComponentInputBinding())] });
  const router = TestBed.inject(Router);
  const goTo = (target: string) => router.navigateByUrl(target);
  await goTo(url);
  return { api, router, goTo };
}

const projectSelect = () => screen.findByTestId<HTMLSelectElement>('tables-project-scope');

describe('TablesViewComponent project memory', () => {
  beforeEach(() => localStorage.clear());

  it('shows the project chosen in the select again after leaving Tables and coming back', async () => {
    const { goTo } = await openApp('/tables');
    await screen.findByText('“table of p1” has no rows');
    await userEvent.selectOptions(await projectSelect(), 'p2');
    await screen.findByText('“table of p2” has no rows');

    await goTo('/inbox');
    await goTo('/tables');

    expect(await screen.findByText('“table of p2” has no rows')).toBeVisible();
    expect(await projectSelect()).toHaveValue('p2');
  });

  it('writes the chosen project in the URL, dropping the table of the previous project', async () => {
    const { router } = await openApp('/tables?projectId=p1&storeId=s-p1');
    await screen.findByText('“table of p1” has no rows');

    await userEvent.selectOptions(await projectSelect(), 'p2');

    await vi.waitFor(() => expect(router.url).toBe('/tables?projectId=p2'));
    expect(await screen.findByText('“table of p2” has no rows')).toBeVisible();
  });

  it('prefers the project of a link to the remembered one', async () => {
    const { goTo } = await openApp('/tables');
    await userEvent.selectOptions(await projectSelect(), 'p2');
    await screen.findByText('“table of p2” has no rows');

    await goTo('/tables?projectId=p1');

    expect(await screen.findByText('“table of p1” has no rows')).toBeVisible();
  });

  it('opens the first project when the remembered one no longer exists', async () => {
    const api = fakeApi();
    const { goTo } = await openApp('/tables', api);
    await userEvent.selectOptions(await projectSelect(), 'p2');
    await goTo('/inbox');
    api.listProjects.mockResolvedValue(projectsNamed('p1'));

    await goTo('/tables');

    expect(await screen.findByText('“table of p1” has no rows')).toBeVisible();
  });

  it('offers no new table while the project of the link is unknown', async () => {
    await openApp('/tables?projectId=p-gone');
    await screen.findByText('Project not found', { exact: true });
    const addTable = screen.getByRole('button', { name: 'New table' });

    expect(addTable).toBeDisabled();

    await userEvent.selectOptions(await projectSelect(), 'p2');

    await vi.waitFor(() => expect(addTable).toBeEnabled());
  });

  it('says the project is not found, showing none, when the link names an unknown project', async () => {
    const { api } = await openApp('/tables?projectId=p-gone');

    expect(await screen.findByText('Project not found', { exact: true })).toBeVisible();
    expect(await projectSelect()).toHaveDisplayValue('Pick a project');
    expect(screen.queryByText(/has no rows/)).toBeNull();
    expect(screen.queryByTestId('tables-add-first-row')).toBeNull();

    await userEvent.selectOptions(await projectSelect(), 'p2');

    expect(await screen.findByText('“table of p2” has no rows')).toBeVisible();
    expect(screen.queryByText('Project not found')).toBeNull();
    expect(api.listDataStores).toHaveBeenLastCalledWith('p2');
  });
});
