import { render, screen, within } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { signal } from '@angular/core';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Approval, WorkingState } from '@openfleet/shared';
import { ManagerDashboardComponent } from './manager-dashboard.component';
import { FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { fakeFleetEvents } from '../testing/fleet-events.testing';
import { stateOf } from '../working-state/working-state-fixtures';

const MANAGER = { id: 'm1', name: 'Zorbulax', emoji: '🧭', role: 'manager', state: 'idle', harness: 'claude-cli' };
const CHILD = { id: 'c1', name: 'quenthira', emoji: '🔧', parentId: 'm1', state: 'waiting_permission', harness: 'claude-cli' };
const GATED_PUSH: Approval = { id: 'a1', sessionId: CHILD.id, toolName: 'Bash', toolInput: { command: 'git push' }, status: 'pending', createdAt: new Date().toISOString() };
const MAX_TAB_PRESSES = 100;

const childState = (patch: Partial<WorkingState>) => new Map([[CHILD.id, stateOf({ sessionId: CHILD.id, ...patch })]]);

async function renderDashboard(patch: Partial<WorkingState>) {
  const events = fakeFleetEvents({
    sessions: signal([MANAGER, CHILD]),
    approvals: signal<Approval[]>([]),
    snapshotReceived: signal(true),
    workingStates: signal(childState(patch)),
    workingStatesReported: signal(true),
    workingStateMaxAgeMinutes: signal<number | undefined>(30),
    workingStateMaxBytes: signal<number | undefined>(6144),
  });
  const api = { getManagerGovernance: () => Promise.resolve({ resourceGrants: [], pending: [], queued: [], denied: [], history: [], governanceEvictedDenials: 0 }) };
  const { fixture } = await render(ManagerDashboardComponent, {
    providers: [
      provideRouter([]),
      { provide: ActivatedRoute, useValue: { paramMap: of(convertToParamMap({ id: MANAGER.id })) } },
      { provide: FleetEventsService, useValue: events },
      { provide: FleetApiService, useValue: api },
    ],
  });
  return { events, settle: () => fixture.whenStable() };
}

async function tabTo(accessibleName: string): Promise<HTMLElement> {
  const user = userEvent.setup();
  const target = screen.getByRole('group', { name: accessibleName });
  for (let press = 0; press < MAX_TAB_PRESSES && document.activeElement !== target; press++) await user.tab();
  expect(document.activeElement).toBe(target);
  return target;
}

const focusedName = () => document.activeElement?.getAttribute('aria-label');

describe('ManagerDashboardComponent children table, read with the keyboard', () => {
  beforeEach(() => localStorage.clear());

  it('user tabs to the blocked mark of a child and reads whose it is and every blocker', async () => {
    await renderDashboard({ blockers: ['Disk is full', 'The zorbulax mirror is down'] });

    const blocked = await tabTo('quenthira, blocked: Disk is full; The zorbulax mirror is down');

    const childRow = within(blocked.closest<HTMLElement>('[data-testid^="manager-dashboard-child-"]')!);
    expect(childRow.getByText('Disk is full')).toBeTruthy();
    expect(childRow.getByText('The zorbulax mirror is down')).toBeTruthy();
  });

  it('keeps a blocker reason out of the reading order after the cost, the row already naming it in its last turn', async () => {
    await renderDashboard({ blockers: ['Disk is full'] });

    const row = within(screen.getByTestId('manager-dashboard-child-c1'));
    expect(row.getByRole('group', { name: 'quenthira, blocked: Disk is full' })).toBeTruthy();
    const readASecondTime = row.queryAllByText('Disk is full').filter((copy) => copy.closest('[aria-hidden="true"]') === null);
    expect(readASecondTime).toEqual([]);
  });

  it('user tabs to each pending question of a child and reads whose it is and the whole text', async () => {
    await renderDashboard({ questionsForHuman: ['Block or dismiss the banner?', 'Which cap?'] });

    await tabTo('quenthira: Block or dismiss the banner?');
    await tabTo('quenthira: Which cap?');
  });

  it('user keeps reading the same question when a gated call arrives above it', async () => {
    const { events, settle } = await renderDashboard({ questionsForHuman: ['Which cap?'] });
    await tabTo('quenthira: Which cap?');

    events.approvals.set([GATED_PUSH]);
    await settle();

    expect(screen.getByRole('group', { name: 'quenthira: Bash: git push (gated)' })).toBeTruthy();
    expect(focusedName()).toBe('quenthira: Which cap?');
  });

  it('user keeps the focus on their question when the one above it is withdrawn', async () => {
    const { events, settle } = await renderDashboard({ questionsForHuman: ['Block or dismiss the banner?', 'Which cap?'] });
    await tabTo('quenthira: Which cap?');

    events.workingStates.set(childState({ questionsForHuman: ['Which cap?'] }));
    await settle();

    expect(screen.queryByRole('group', { name: 'quenthira: Block or dismiss the banner?' })).toBeNull();
    expect(focusedName()).toBe('quenthira: Which cap?');
  });

  it('user reads a question asked twice on two lines', async () => {
    await renderDashboard({ questionsForHuman: ['Which cap?', 'Which cap?'] });

    expect(screen.getAllByRole('group', { name: 'quenthira: Which cap?' })).toHaveLength(2);
  });
});
