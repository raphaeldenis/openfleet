import { render, screen } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { isSignal, signal, type WritableSignal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionListComponent } from './session-list.component';
import { FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';

const sessions = [
  { id: 'm1', name: 'Lead', emoji: '🧭', role: 'manager', state: 'idle' },
  { id: 'c1', name: 'Gimli', emoji: '⚔️', parentId: 'm1', state: 'generating' },
  { id: 'g1', name: 'Nori', emoji: '🪓', parentId: 'c1', state: 'idle' },
  { id: 's2', name: 'Solo', emoji: '🦉', state: 'idle' },
];

const renderList = (listed: unknown[] | WritableSignal<unknown[]> = sessions) =>
  render(SessionListComponent, {
    providers: [
      provideRouter([]),
      { provide: FleetApiService, useValue: { listProjects: vi.fn().mockResolvedValue({ items: [] }) } },
      {
        provide: FleetEventsService,
        useValue: {
          sessions: isSignal(listed) ? listed : signal(listed),
          approvals: signal([]),
          managers: signal([]),
          workingStates: signal(new Map()),
          workingStatesReported: signal(false),
          workingStateMaxAgeMinutes: signal(30),
          workingStateMaxBytes: signal(6144),
        },
      },
    ],
  });

describe('SessionListComponent collapsible subtrees', () => {
  afterEach(() => localStorage.clear());

  it('user collapses a manager to hide its whole subtree and expands it again', async () => {
    await renderList();

    await userEvent.click(screen.getByRole('button', { name: 'Collapse children of Lead' }));

    expect(screen.queryByTestId('session-c1')).toBeNull();
    expect(screen.queryByTestId('session-g1')).toBeNull();
    expect(screen.getByTestId('session-m1')).toBeInTheDocument();
    expect(screen.getByTestId('session-s2')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Expand children of Lead' }));

    expect(screen.getByTestId('session-g1')).toBeInTheDocument();
  });

  it('user is told by a collapsed ancestor that a hidden descendant needs permission, and opens it from there', async () => {
    const gated = sessions.map((session) => (session.id === 'g1' ? { ...session, state: 'waiting_permission' } : session));
    const selected = vi.fn();
    const view = await renderList(gated);
    view.fixture.componentInstance.selected.subscribe(selected);
    expect(screen.queryByRole('button', { name: 'Nori needs permission' })).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Collapse children of Lead' }));
    await userEvent.click(screen.getByRole('button', { name: 'Nori needs permission' }));

    expect(selected).toHaveBeenCalledWith('g1');
  });

  it('user reaches each of two gated branches under one collapsed parent, and each signal leaves once resolved', async () => {
    const listed = signal([
      { id: 'm1', name: 'Lead', emoji: '🧭', role: 'manager', state: 'idle' },
      { id: 'a', name: 'Gimli', emoji: '⚔️', parentId: 'm1', state: 'idle' },
      { id: 'a1', name: 'Nori', emoji: '🪓', parentId: 'a', state: 'waiting_permission' },
      { id: 'b', name: 'Dori', emoji: '🏹', parentId: 'm1', state: 'waiting_permission' },
    ]);
    const resolve = (id: string) => listed.update((all) => all.map((session) => (session.id === id ? { ...session, state: 'idle' } : session)));
    const selected = vi.fn();
    const view = await renderList(listed);
    view.fixture.componentInstance.selected.subscribe(selected);
    await userEvent.click(screen.getByRole('button', { name: 'Collapse children of Lead' }));

    await userEvent.click(screen.getByRole('button', { name: 'Nori needs permission' }));
    expect(selected).toHaveBeenLastCalledWith('a1');
    await userEvent.click(screen.getByRole('button', { name: 'Dori needs permission' }));
    expect(selected).toHaveBeenLastCalledWith('b');

    resolve('a1');
    await view.fixture.whenStable();
    expect(screen.queryByRole('button', { name: 'Nori needs permission' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Dori needs permission' })).toBeInTheDocument();

    resolve('b');
    await view.fixture.whenStable();
    expect(screen.queryByRole('button', { name: /needs permission/ })).toBeNull();
  });

  it('user finds a chevron only on rows that have children', async () => {
    await renderList();

    expect(screen.queryByRole('button', { name: /children of Solo/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /children of Nori/ })).toBeNull();
  });

  it('user finds a collapsed subtree still collapsed after a reload', async () => {
    const first = await renderList();
    await userEvent.click(screen.getByRole('button', { name: 'Collapse children of Lead' }));
    first.fixture.destroy();
    TestBed.resetTestingModule();

    await renderList();

    expect(screen.getByRole('button', { name: 'Expand children of Lead' })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('session-c1')).toBeNull();
  });
});
