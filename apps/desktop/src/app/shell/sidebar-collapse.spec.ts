import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router, type Routes } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { fireEvent, within } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { silentWorkingStateSignals } from '../working-state/working-state-fixtures';
import { AppShellComponent } from './app-shell.component';
import { InMemorySessionTodosSource, SESSION_TODOS_SOURCE } from './todos/session-todos-source';

@Component({ selector: 'stub-page', template: 'page' })
class StubPageComponent {}

const routes: Routes = [
  {
    path: '',
    component: AppShellComponent,
    children: [{ path: '**', component: StubPageComponent }],
  },
];

const sessions = [
  { id: 's1', name: 'Gimli', emoji: '⛏️', state: 'generating' },
  { id: 'm1', name: 'Lead', emoji: '🧭', role: 'manager', state: 'idle' },
  { id: 'x1', name: 'Gone', emoji: '🪦', state: 'closed' },
];

const pendingGate = { id: 'a1', sessionId: 's1', toolName: 'Bash', toolInput: {}, status: 'pending', createdAt: 't' };

const sessionsWithGatedChild = [
  { id: 'p1', name: 'Thorin', emoji: '👑', state: 'generating' },
  { id: 'c1', name: 'Nori', emoji: '🗝️', parentId: 'p1', state: 'waiting_permission' },
];

async function openShell({ approvals = [] as unknown[], backgroundFailures = [] as unknown[], shownSessions = sessions as unknown[] } = {}) {
  const pendingApprovals = signal(approvals);
  TestBed.configureTestingModule({
    providers: [
      provideRouter(routes),
      {
        provide: FleetEventsService,
        useValue: {
          sessions: signal(shownSessions),
          managers: signal([]),
          approvals: pendingApprovals,
          connected: signal(true),
          ...silentWorkingStateSignals(),
          daemonIssues: signal([]),
          backgroundFailures: signal(backgroundFailures),
          workingStates: signal(new Map()),
          workingStatesReported: signal(false),
        },
      },
      { provide: FleetApiService, useValue: { listProjects: () => Promise.resolve({ items: [] }) } },
      { provide: SESSION_TODOS_SOURCE, useValue: new InMemorySessionTodosSource() },
    ],
  });
  const harness = await RouterTestingHarness.create('');
  await harness.fixture.whenStable();
  const shell = within(harness.routeNativeElement as HTMLElement);
  const settle = () => harness.fixture.whenStable();
  return { shell, settle, pendingApprovals };
}

const pressCommandB = () => fireEvent.keyDown(document, { code: 'KeyB', key: 'b', metaKey: true });

describe('Sidebar collapse', () => {
  beforeEach(() => localStorage.clear());

  it('user collapses the sidebar to an icon rail and expands it again with the buttons', async () => {
    const { shell, settle } = await openShell();

    await userEvent.click(shell.getByRole('button', { name: 'Collapse sidebar' }));
    await settle();

    expect(shell.queryByRole('button', { name: 'Sessions' })).toBeNull();
    expect(shell.getByRole('button', { name: 'Gimli: generating' })).toBeInTheDocument();
    expect(shell.queryByRole('button', { name: 'Gone: closed' })).toBeNull();
    expect(shell.getByRole('link', { name: 'Inbox' })).toBeInTheDocument();

    await userEvent.click(shell.getByRole('button', { name: 'Expand sidebar' }));
    await settle();

    expect(shell.getByRole('button', { name: 'Sessions' })).toBeInTheDocument();
  });

  it('user toggles the sidebar with ⌘B, while ⌥⌘B stays with the right panel', async () => {
    const { shell, settle } = await openShell();

    pressCommandB();
    await settle();
    expect(shell.getByRole('button', { name: 'Expand sidebar' })).toBeInTheDocument();

    pressCommandB();
    await settle();
    expect(shell.getByRole('button', { name: 'Collapse sidebar' })).toBeInTheDocument();

    fireEvent.keyDown(document, { code: 'KeyB', key: '∫', metaKey: true, altKey: true });
    await settle();
    expect(shell.getByRole('button', { name: 'Collapse sidebar' })).toBeInTheDocument();
  });

  it('user with the rail still sees how many items need them, a pending gate included', async () => {
    const { shell, settle } = await openShell({ approvals: [pendingGate] });
    pressCommandB();
    await settle();

    const inbox = shell.getByRole('link', { name: /^Inbox, 1 / });

    expect(inbox).toHaveTextContent('1');
  });

  it('user with the rail sees the count follow two gates as they switch session and both get resolved', async () => {
    const secondGate = { ...pendingGate, id: 'a2', sessionId: 'm1' };
    const { shell, settle, pendingApprovals } = await openShell({ approvals: [pendingGate, secondGate] });
    pressCommandB();
    await settle();
    expect(shell.getByRole('link', { name: /^Inbox, 2 / })).toBeInTheDocument();

    await userEvent.click(shell.getByRole('button', { name: 'Gimli: generating' }));
    pendingApprovals.set([secondGate]);
    await settle();
    expect(shell.getByRole('link', { name: /^Inbox, 1 / })).toBeInTheDocument();

    pendingApprovals.set([]);
    await settle();
    expect(shell.getByRole('link', { name: 'Inbox' })).toHaveTextContent(/^\S$/);
  });

  it('user with the rail still sees that the Inbox has issues', async () => {
    const { shell, settle } = await openShell({ backgroundFailures: [{ id: 'f1' }] });
    pressCommandB();
    await settle();

    expect(shell.getByRole('link', { name: 'Inbox, Inbox has issues' })).toBeInTheDocument();
  });

  it('user with the rail can still reach Settings and switch the theme', async () => {
    const { shell, settle } = await openShell();
    pressCommandB();
    await settle();

    expect(shell.getByRole('button', { name: /theme/i })).toBeInTheDocument();
    await userEvent.click(shell.getByRole('button', { name: 'Settings' }));
    await settle();

    expect(TestBed.inject(Router).url).toBe('/settings');
  });

  it('user collapsing from the keyboard keeps focus on the toggle', async () => {
    const { shell, settle } = await openShell();
    shell.getByRole('button', { name: 'Collapse sidebar' }).focus();

    await userEvent.keyboard('{Enter}');
    await settle();

    expect(shell.getByRole('button', { name: 'Expand sidebar' })).toHaveFocus();
  });

  it('user collapsing from the "!" mark of a session row lands on the toggle', async () => {
    const { shell, settle } = await openShell({ shownSessions: sessionsWithGatedChild });
    await userEvent.click(shell.getByRole('button', { name: 'Collapse children of Thorin' }));
    await settle();
    shell.getByRole('button', { name: 'Nori needs permission' }).focus();

    pressCommandB();
    await settle();

    expect(shell.getByRole('button', { name: 'Expand sidebar' })).toHaveFocus();
  });

  it('user expanding from a rail tile lands on the toggle', async () => {
    const { shell, settle } = await openShell();
    pressCommandB();
    await settle();
    shell.getByRole('button', { name: 'Gimli: generating' }).focus();

    pressCommandB();
    await settle();

    expect(shell.getByRole('button', { name: 'Collapse sidebar' })).toHaveFocus();
  });

  it.each([
    { tile: 'Gimli: generating', url: '/session/s1' },
    { tile: 'Lead: idle', url: '/manager/m1' },
  ])('user opens $url from the rail', async ({ tile, url }) => {
    const { shell, settle } = await openShell();
    pressCommandB();
    await settle();

    await userEvent.click(shell.getByRole('button', { name: tile }));
    await settle();

    expect(TestBed.inject(Router).url).toBe(url);
  });

  it('user finds the sidebar still collapsed after a reload', async () => {
    await openShell();
    pressCommandB();
    TestBed.resetTestingModule();

    const { shell } = await openShell();

    expect(shell.getByRole('button', { name: 'Expand sidebar' })).toBeInTheDocument();
  });
});
