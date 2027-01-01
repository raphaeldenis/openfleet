import { isInaccessible, render, screen, within } from '@testing-library/angular/zoneless';
import { signal } from '@angular/core';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { beforeEach, describe, expect, it } from 'vitest';
import { escalationItemOf, type Approval, type WorkingState } from '@openfleet/shared';
import { ManagerDashboardComponent } from './manager-dashboard.component';
import { FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { fakeFleetEvents } from '../testing/fleet-events.testing';
import { stateOf } from '../working-state/working-state-fixtures';

const MANAGER_SESSION = { id: 'm1', name: 'Lead', emoji: '🧭', role: 'manager', state: 'idle', harness: 'claude-cli' };
const CHILD_SESSION = { id: 'c1', name: 'Worker', emoji: '🔧', parentId: 'm1', state: 'waiting_input', harness: 'claude-cli' };

const gatedPush: Approval = { id: 'a1', sessionId: 'c1', toolName: 'Bash', toolInput: { command: 'git push' }, status: 'pending', createdAt: new Date().toISOString() };

const BLOCKED_ON_PERMISSION = { ...CHILD_SESSION, state: 'waiting_permission' };

interface Fleet { child?: typeof CHILD_SESSION; states?: WorkingState[]; approvals?: Approval[]; openEscalationIds?: string[]; settledEscalationIds?: string[] }

async function renderChildRow({ child = CHILD_SESSION, states = [], approvals = [], openEscalationIds = [], settledEscalationIds = [] }: Fleet = {}) {
  const events = fakeFleetEvents({
    sessions: signal([MANAGER_SESSION, child]),
    approvals: signal(approvals),
    escalations: signal(openEscalationIds.map((id) => ({ id }))),
    knownEscalationIds: signal<ReadonlyMap<string, string>>(new Map([...openEscalationIds, ...settledEscalationIds].map((id) => [id, 'CCM-1']))),
    snapshotReceived: signal(true),
    workingStates: signal(new Map(states.map((state) => [state.sessionId, state]))),
    workingStatesReported: signal(true),
    workingStateMaxAgeMinutes: signal<number | undefined>(30),
    workingStateMaxBytes: signal<number | undefined>(6144),
  });
  const api = { getManagerGovernance: () => Promise.resolve({ resourceGrants: [], pending: [], queued: [], denied: [], history: [], governanceEvictedDenials: 0 }) };
  await render(ManagerDashboardComponent, {
    providers: [
      provideRouter([]),
      { provide: ActivatedRoute, useValue: { paramMap: of(convertToParamMap({ id: 'm1' })) } },
      { provide: FleetEventsService, useValue: events },
      { provide: FleetApiService, useValue: api },
    ],
  });
  return within(screen.getByTestId('manager-dashboard-child-c1'));
}

const childState = (patch: Partial<WorkingState>) => stateOf({ sessionId: 'c1', ...patch });

describe('ManagerDashboardComponent children table, what each child waits on', () => {
  beforeEach(() => localStorage.clear());

  it('user reads the open questions of a child in the "Pending question" column', async () => {
    const row = await renderChildRow({ states: [childState({ questionsForHuman: ['Block or dismiss banner?', 'Which cap?'] })] });

    expect(screen.getByText('Pending question')).toBeTruthy();
    expect(row.getByText('Block or dismiss banner?')).toBeTruthy();
    expect(row.getByText('Which cap?')).toBeTruthy();
  });

  it('user reads the gated call a child waits on, marked apart from its text, with the full line on hover', async () => {
    const row = await renderChildRow({ child: BLOCKED_ON_PERMISSION, approvals: [gatedPush] });

    const line = within(row.getByTitle('Bash: git push (gated)'));
    expect(line.getByText('Bash: git push')).toBeTruthy();
    expect(line.getByText('(gated)')).toBeTruthy();
  });

  it('user reads no gated call once the child no longer waits for a permission', async () => {
    const row = await renderChildRow({ approvals: [gatedPush] });

    expect(row.queryByText(/gated/)).toBeNull();
  });

  it('user reads no gated call for an approval that is already decided', async () => {
    const row = await renderChildRow({ child: BLOCKED_ON_PERMISSION, approvals: [{ ...gatedPush, status: 'allowed' }] });

    expect(row.queryByText(/gated/)).toBeNull();
  });

  it('user never reads "undefined" for a gated call that carries no input', async () => {
    const row = await renderChildRow({ child: BLOCKED_ON_PERMISSION, approvals: [{ ...gatedPush, toolInput: undefined }] });

    expect(row.getByTitle('Bash: (gated)').textContent).not.toContain('undefined');
  });

  it('user reads the question of an open escalation and that it is in the Inbox', async () => {
    const row = await renderChildRow({ states: [childState({ questionsForHuman: [escalationItemOf({ id: 'e1', ticket: 'CCM-1' })] })], openEscalationIds: ['e1'] });

    const question = 'Escalation on CCM-1: a human answer is needed, see the Inbox';
    const line = within(row.getByTitle(`${question} (in the Inbox)`));
    expect(line.getByText(question)).toBeTruthy();
    expect(line.getByText('(in the Inbox)')).toBeTruthy();
  });

  it('user reads a dash when a child waits on nothing', async () => {
    const row = await renderChildRow({ states: [childState({})] });

    expect(row.getByTestId('child-pending-question').textContent?.trim()).toBe('—');
    expect(row.getByTestId('child-last-turn').textContent?.trim()).toBe('—');
  });

  it('user sees "blocked" for a child whose state lists a blocker, with the blocker on hover', async () => {
    const row = await renderChildRow({ states: [childState({ blockers: ['Disk is full'] })] });

    expect(row.getByText('blocked').closest('[title]')?.getAttribute('title')).toBe('Disk is full');
  });

  it('keeps the hover text of the blocked mark out of the reading, the group around it already naming the reasons', async () => {
    const row = await renderChildRow({ states: [childState({ blockers: ['Disk is full'] })] });

    expect(isInaccessible(row.getByTitle('Disk is full'))).toBe(true);
  });

  it('user does not see the line of a settled escalation as a pending question', async () => {
    const row = await renderChildRow({ states: [childState({ questionsForHuman: [escalationItemOf({ id: 'e1', ticket: 'CCM-1' })] })], settledEscalationIds: ['e1'] });

    expect(row.queryByText(/Escalation on CCM-1/)).toBeNull();
  });

  it('user does not see a question again once their reply to it is delivered', async () => {
    localStorage.setItem('openfleet.answeredReplies', JSON.stringify({ c1: { deliveredAt: new Date(Date.now() + 60_000).toISOString(), answeredLines: ['Which cap?'] } }));
    const row = await renderChildRow({ states: [childState({ questionsForHuman: ['Which cap?'] })] });

    expect(row.queryByText('Which cap?')).toBeNull();
  });
});
