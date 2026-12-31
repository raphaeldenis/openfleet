import { signal } from '@angular/core';
import { provideRouter } from '@angular/router';
import { render, screen, waitFor, within } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import type { Approval, WorkingState } from '@openfleet/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { fakeWorkingStateEvents } from '../testing/working-state-events.testing';
import { sessionOf, stateOf } from '../working-state/working-state-fixtures';
import { InboxComponent } from './inbox.component';

const approvalOf = (id: string, toolName: string) => ({ id, sessionId: 's1', toolName, toolInput: {}, createdAt: new Date().toISOString() }) as unknown as Approval;

const statesById = (states: WorkingState[]) => new Map(states.map((state) => [state.sessionId, state]));

async function renderInbox({ approvals = [], states = [] }: { approvals?: Approval[]; states?: WorkingState[] }) {
  const sessions = ['s1', 's2'].map((id) => sessionOf({ id, name: `Agent ${id}` }));
  const approvalsSignal = signal(approvals);
  const events = Object.assign(fakeWorkingStateEvents({ sessions, states }), { approvals: approvalsSignal });
  const api = { decide: vi.fn().mockResolvedValue({}), sendMessage: vi.fn() };
  const view = await render(InboxComponent, {
    providers: [provideRouter([]), { provide: FleetApiService, useValue: api }, { provide: FleetEventsService, useValue: events }],
  });
  return { ...view, events, api, approvals: approvalsSignal };
}

const gateCards = () => screen.getAllByTestId('inbox-gate-card');
const approveOf = (card: HTMLElement) => within(card).getByRole('button', { name: 'Approve' });
const allFilter = () => screen.getByRole('button', { name: /^All/ });
const bothGates = () => [approvalOf('a1', 'Read'), approvalOf('a2', 'Bash')];
const bothQuestions = () => [stateOf({ sessionId: 's1', questionsForHuman: ['which port?'] }), stateOf({ sessionId: 's2', questionsForHuman: ['which region?'] })];
const messageFields = () => screen.getAllByRole('textbox', { name: 'Message this session' });

describe('InboxComponent focus when a card leaves', () => {
  beforeEach(() => localStorage.clear());

  it('passes the focus to the next gate card itself, so a second Enter decides nothing', async () => {
    const { approvals, api } = await renderInbox({ approvals: bothGates() });
    await userEvent.click(approveOf(gateCards()[0]!));

    approvals.set(bothGates().slice(1));

    await waitFor(() => expect(screen.getByRole('article', { name: /Agent s1.*Bash/s })).toHaveFocus());
    await userEvent.keyboard('{Enter}');
    expect(api.decide).toHaveBeenCalledOnce();
  });

  it.each([
    { position: 'last of the list', answered: 1, remaining: bothGates().slice(0, 1) },
    { position: 'only one', answered: 0, remaining: [] },
  ])('passes the focus to the Inbox heading when the answered gate was the $position', async ({ answered, remaining }) => {
    const { approvals, api } = await renderInbox({ approvals: bothGates().slice(0, answered + 1) });
    await userEvent.click(approveOf(gateCards()[answered]!));

    approvals.set(remaining);

    await waitFor(() => expect(screen.getByRole('heading', { name: /^Inbox/ })).toHaveFocus());
    await userEvent.keyboard('{Enter}');
    expect(api.decide).toHaveBeenCalledOnce();
  });

  it('leaves the focus where the user moved it before the gate left', async () => {
    const { approvals, fixture } = await renderInbox({ approvals: bothGates() });
    await userEvent.click(approveOf(gateCards()[0]!));
    const elsewhere = screen.getByRole('button', { name: /^Questions/ });
    await userEvent.click(elsewhere);
    await userEvent.click(allFilter());

    approvals.set(bothGates().slice(1));

    await waitFor(() => expect(gateCards()).toHaveLength(1));
    await fixture.whenStable();
    expect(allFilter()).toHaveFocus();
  });

  it('passes the focus to the message field of the next question card once one is answered', async () => {
    const { events } = await renderInbox({ states: bothQuestions() });
    await userEvent.type(messageFields()[0]!, '8080');

    events.workingStates.set(statesById(bothQuestions().slice(1)));

    await waitFor(() => expect(messageFields()).toHaveLength(1));
    await waitFor(() => expect(messageFields()[0]).toHaveFocus());
  });

  it('passes the focus to the selected filter when the last question card leaves', async () => {
    const { events } = await renderInbox({ states: bothQuestions().slice(0, 1) });
    await userEvent.type(messageFields()[0]!, '8080');

    events.workingStates.set(new Map());

    await waitFor(() => expect(allFilter()).toHaveFocus());
  });
});
