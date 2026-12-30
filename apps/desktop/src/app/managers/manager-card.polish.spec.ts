import { render, screen } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { inputBinding, signal, type Type } from '@angular/core';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import type { ManagerView } from '@openfleet/shared';
import { EMPTY, of } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { ApiError, FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { SessionListComponent } from '../sessions/session-list.component';
import { ManagerCardComponent } from './manager-card.component';
import { ManagerDashboardComponent } from './manager-dashboard.component';
import { ManagerLinksComponent } from './manager-links.component';

const linkedManager: ManagerView = {
  sessionId: 'm1', pulseSeconds: 1800, pulseEnabled: true, childrenCap: 2, missionText: 'x',
  nextPulseAt: '2026-01-01T00:30:00.000Z', childrenCount: 1,
  missionNoteId: 'note-mission', pinMissionNote: true, logStoreId: 'store-log',
};
const managerSession = { id: 'm1', name: 'Lead', emoji: '🧭', role: 'manager', state: 'idle', harness: 'claude-cli', projectId: 'p1' };

function shippedStylesOf(component: Type<unknown>): string {
  const { styles } = (component as unknown as { ɵcmp: { styles: string[] } }).ɵcmp;
  return styles.join('\n').replace(/\[_ngcontent-%COMP%\]/g, '').replaceAll('%NS%', '').replace(/(?<![\d])0\./g, '.').replace(/\s+/g, ' ');
}

const renderLinks = () =>
  render(ManagerLinksComponent, { bindings: [inputBinding('manager', () => linkedManager)], providers: [provideRouter([])] });

const renderCard = (providers: unknown[] = []) =>
  render(ManagerCardComponent, {
    bindings: [inputBinding('manager', () => linkedManager)],
    providers: [provideRouter([]), ...(providers as never[])],
  });

const failingPauseApi = () => ({
  setPulsePaused: vi.fn(),
  updateManager: vi.fn().mockRejectedValue(new ApiError(500, 'boom')),
  getNote: () => Promise.resolve({ title: 'Mission', bodyMd: '' }),
  getManagerGovernance: () =>Promise.resolve({ resourceGrants: [], pending: [], queued: [], denied: [], history: [], governanceEvictedDenials: 0 }),
});

const eventsOfOneManager = () => ({
  sessions: signal([managerSession]),
  approvals: signal([]),
  proposals: signal([]),
  escalations: signal([]),
  knownEscalationIds: signal<ReadonlySet<string>>(new Set()),
  queuedCountOf: () => 0,
  reconnectCount: signal(0),
  lawChanges: EMPTY,
  noteChanges: EMPTY,
  managers: signal([linkedManager]),
  snapshotReceived: signal(true),
  workingStates: signal(new Map()),
  workingStatesReported: signal(false),
  workingStateMaxAgeMinutes: signal<number | undefined>(30),
  workingStateMaxBytes: signal<number | undefined>(6144),
});

const renderSidebar = () =>
  render(SessionListComponent, {
    providers: [
      provideRouter([]),
      { provide: FleetApiService, useValue: { listProjects: vi.fn().mockResolvedValue({ items: [{ id: 'p1', name: 'Fleet' }] }) } },
      { provide: FleetEventsService, useValue: eventsOfOneManager() },
    ],
  });

const renderDashboard = () =>
  render(ManagerDashboardComponent, {
    providers: [
      provideRouter([]),
      { provide: ActivatedRoute, useValue: { paramMap: of(convertToParamMap({ id: 'm1' })) } },
      { provide: FleetApiService, useValue: failingPauseApi() },
      { provide: FleetEventsService, useValue: eventsOfOneManager() },
    ],
  });

describe('manager links layout', () => {
  it('wraps the links as one group, so "Log table" never sits alone on a line', async () => {
    const { fixture } = await renderLinks();

    const group = getComputedStyle(fixture.nativeElement as HTMLElement);
    expect([group.display, group.whiteSpace]).toEqual(['inline-flex', 'nowrap']);
  });

  it('shows "pinned" as a rounded badge', async () => {
    await renderLinks();

    expect(getComputedStyle(screen.getByText('pinned')).borderRadius).toBe('0.25rem');
  });

  it.each(['Mission note', 'Log table'])('gives the "%s" link a target at least 24px tall', async (name) => {
    await renderLinks();

    expect(getComputedStyle(screen.getByRole('link', { name })).minHeight).toBe('1.5rem');
  });

  it('gives the sidebar project link a target at least 24px tall', async () => {
    await renderSidebar();

    expect(getComputedStyle(await screen.findByRole('link', { name: '⌂ Fleet' })).minHeight).toBe('1.5rem');
  });

  // Kept until TEST-KEYBOARD-FOCUS-GUARD01 replaces them with browser tests.
  it('shows "pinned" as a bordered badge', () => {
    expect(shippedStylesOf(ManagerLinksComponent)).toMatch(/\.pinned \{[^}]*border: 1px solid var\(--line-2\); border-radius: \.25rem/);
  });

  it('strengthens the link colour against the sidebar', () => {
    expect(shippedStylesOf(ManagerLinksComponent)).toMatch(/\.link \{[^}]*color: color-mix\(in oklch, var\(--accent\) 80%, var\(--fg\)\)/);
  });

  it.each([
    ['card links', ManagerLinksComponent, 'link'],
    ['sidebar project link', SessionListComponent, 'project-home'],
  ])('rings the %s with a 2px accent outline at 2px offset from the keyboard', (_name, component, className) => {
    expect(shippedStylesOf(component)).toMatch(
      new RegExp(`\\.${className}:focus-visible \\{[^}]*outline: \\.125rem solid var\\(--accent\\); outline-offset: \\.125rem`),
    );
  });
});

describe('manager card buttons and failure message', () => {
  it('uses compact secondary buttons', async () => {
    await renderCard();

    expect(screen.getByRole('button', { name: 'Pulse now' })).toHaveClass('of-btn--compact');
    expect(screen.getByRole('button', { name: /pause pulses/i })).toHaveClass('of-btn--compact');
  });

  it.each([
    ['card', () => renderCard([{ provide: FleetApiService, useValue: failingPauseApi() }])],
    ['dashboard', renderDashboard],
  ])('shows a failed pause request of the %s as an alert in the error colour', async (_name, renderView) => {
    await renderView();

    await userEvent.click(screen.getByRole('button', { name: /pause pulses/i }));

    const failure = await screen.findByTestId(/pulse-message$/);
    expect(failure).toHaveAttribute('role', 'alert');
    expect(getComputedStyle(failure).color).toBe('var(--state-error-fill)');
  });
});
