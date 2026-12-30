import { render, screen } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { signal } from '@angular/core';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { EMPTY, of } from 'rxjs';
import { beforeEach, describe, expect, it } from 'vitest';
import type { WorkingState } from '@openfleet/shared';
import { ManagerDashboardComponent } from './manager-dashboard.component';
import { FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { stateOf } from '../working-state/working-state-fixtures';

const MANAGER = { id: 'm1', name: 'Zorbulax', emoji: '🧭', role: 'manager', state: 'idle', harness: 'claude-cli' };
const CHILD = { id: 'c1', name: 'quenthira', emoji: '🔧', parentId: 'm1', state: 'waiting_input', harness: 'claude-cli' };
const MAX_TAB_PRESSES = 100;

async function renderDashboard(patch: Partial<WorkingState>) {
  const state = stateOf({ sessionId: CHILD.id, ...patch });
  const events = {
    sessions: signal([MANAGER, CHILD]),
    approvals: signal([]),
    proposals: signal([]),
    escalations: signal([]),
    knownEscalationIds: signal<ReadonlySet<string>>(new Set()),
    queuedCountOf: () => 0,
    reconnectCount: signal(0),
    lawChanges: EMPTY,
    managers: signal([]),
    snapshotReceived: signal(true),
    workingStates: signal(new Map([[CHILD.id, state]])),
    workingStatesReported: signal(true),
    workingStateMaxAgeMinutes: signal<number | undefined>(30),
    workingStateMaxBytes: signal<number | undefined>(6144),
    deliveredMessageIds: signal<ReadonlySet<string>>(new Set()),
  };
  const api = { getManagerGovernance: () => Promise.resolve({ resourceGrants: [], pending: [], queued: [], denied: [], history: [], governanceEvictedDenials: 0 }) };
  await render(ManagerDashboardComponent, {
    providers: [
      provideRouter([]),
      { provide: ActivatedRoute, useValue: { paramMap: of(convertToParamMap({ id: MANAGER.id })) } },
      { provide: FleetEventsService, useValue: events },
      { provide: FleetApiService, useValue: api },
    ],
  });
}

async function tabTo(accessibleName: string): Promise<HTMLElement> {
  const user = userEvent.setup();
  const target = screen.getByRole('group', { name: accessibleName });
  for (let press = 0; press < MAX_TAB_PRESSES && document.activeElement !== target; press++) await user.tab();
  expect(document.activeElement).toBe(target);
  return target;
}

describe('ManagerDashboardComponent children table, read with the keyboard', () => {
  beforeEach(() => localStorage.clear());

  it('user tabs to the blocked mark of a child and reads every blocker', async () => {
    await renderDashboard({ blockers: ['Disk is full', 'The zorbulax mirror is down'] });

    const blocked = await tabTo('blocked: Disk is full; The zorbulax mirror is down');

    expect(blocked.textContent).toContain('Disk is full');
    expect(blocked.textContent).toContain('The zorbulax mirror is down');
  });

  it('user tabs to each pending question of a child and reads it whole', async () => {
    await renderDashboard({ questionsForHuman: ['Block or dismiss the quenthira banner?', 'Which cap?'] });

    await tabTo('Block or dismiss the quenthira banner?');
    await tabTo('Which cap?');
  });
});
