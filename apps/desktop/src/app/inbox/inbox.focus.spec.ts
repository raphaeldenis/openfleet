import { signal } from '@angular/core';
import { provideRouter } from '@angular/router';
import { render, screen, waitFor, within } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import type { Approval, EscalationView, WorkingState } from '@openfleet/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { fakeWorkingStateEvents } from '../testing/working-state-events.testing';
import { sessionOf, stateOf } from '../working-state/working-state-fixtures';
import { InboxComponent } from './inbox.component';

const approvalOf = (id: string, toolName: string) => ({ id, sessionId: 's1', toolName, toolInput: {}, createdAt: new Date().toISOString() }) as unknown as Approval;

const statesById = (states: WorkingState[]) => new Map(states.map((state) => [state.sessionId, state]));

async function renderInbox({ approvals = [], states = [], escalations = [] }: { approvals?: Approval[]; states?: WorkingState[]; escalations?: EscalationView[] }) {
  const sessions = ['s1', 's2', 's3'].map((id) => sessionOf({ id, name: `Agent ${id}` }));
  const approvalsSignal = signal(approvals);
  const events = Object.assign(fakeWorkingStateEvents({ sessions, states, escalations }), { approvals: approvalsSignal, connected: signal(true) });
  const api = { decide: vi.fn().mockResolvedValue({}), sendMessage: vi.fn().mockResolvedValue({ status: 'delivered', messageId: 'm1' }) };
  const view = await render(InboxComponent, {
    providers: [provideRouter([]), { provide: FleetApiService, useValue: api }, { provide: FleetEventsService, useValue: events }],
  });
  return { ...view, events, api, approvals: approvalsSignal };
}

const gateCards = () => screen.getAllByTestId('inbox-gate-card');
const gateCard = (toolName: string) => screen.getByRole('article', { name: `Agent s1 Wants to run ${toolName}.` });
const approveOf = (card: HTMLElement) => within(card).getByRole('button', { name: 'Approve' });
const allFilter = () => screen.getByRole('button', { name: /^All/ });
const inboxHeading = () => screen.getByRole('heading', { name: /^Inbox/ });
const threeGates = () => [approvalOf('a1', 'Read'), approvalOf('a2', 'Bash'), approvalOf('a3', 'Write')];
const questionOfSession = (sessionId: string) => stateOf({ sessionId, questionsForHuman: [`question of ${sessionId}?`] });
const threeQuestions = () => ['s1', 's2', 's3'].map(questionOfSession);
const messageFields = () => screen.getAllByRole('textbox', { name: 'Message this session' });
const questionCard = (sessionName: string) => screen.getByRole('article', { name: sessionName });

describe('InboxComponent focus when a card leaves', () => {
  beforeEach(() => localStorage.clear());

  it('passes the focus to the next gate card itself, so a second Enter decides nothing', async () => {
    const { approvals, api } = await renderInbox({ approvals: threeGates() });
    await userEvent.click(approveOf(gateCards()[0]!));

    approvals.set(threeGates().slice(1));

    await waitFor(() => expect(gateCard('Bash')).toHaveFocus());
    await userEvent.keyboard('{Enter}');
    expect(api.decide).toHaveBeenCalledOnce();
  });

  it('passes the focus to the gate that follows, also when an earlier gate left first', async () => {
    const { approvals, fixture } = await renderInbox({ approvals: threeGates() });
    approveOf(gateCards()[1]!).focus();
    approvals.set(threeGates().slice(1));
    await fixture.whenStable();

    approvals.set(threeGates().slice(2));

    await waitFor(() => expect(gateCard('Write')).toHaveFocus());
  });

  it.each([
    { position: 'last of the list', answered: 1, remaining: threeGates().slice(0, 1) },
    { position: 'only one', answered: 0, remaining: [] },
  ])('passes the focus to the Inbox heading when the answered gate was the $position', async ({ answered, remaining }) => {
    const { approvals, api } = await renderInbox({ approvals: threeGates().slice(0, answered + 1) });
    await userEvent.click(approveOf(gateCards()[answered]!));

    approvals.set(remaining);

    await waitFor(() => expect(inboxHeading()).toHaveFocus());
    await userEvent.keyboard('{Enter}');
    expect(api.decide).toHaveBeenCalledOnce();
  });

  it('leaves the focus where the user moved it before the gate left', async () => {
    const { approvals, fixture } = await renderInbox({ approvals: threeGates() });
    await userEvent.click(approveOf(gateCards()[0]!));
    await userEvent.click(screen.getByRole('button', { name: /^Questions/ }));
    await userEvent.click(allFilter());

    approvals.set(threeGates().slice(1));

    await waitFor(() => expect(gateCards()).toHaveLength(2));
    await fixture.whenStable();
    expect(allFilter()).toHaveFocus();
  });

  it('keeps what the person types in a leaving question card out of the next session', async () => {
    const { events, api } = await renderInbox({ states: threeQuestions() });
    await userEvent.type(messageFields()[1]!, 'unsent draft for s2');
    await userEvent.type(messageFields()[0]!, 'half an answer');

    events.workingStates.set(statesById(threeQuestions().slice(1)));

    await waitFor(() => expect(questionCard('Agent s2')).toHaveFocus());
    await userEvent.keyboard(' and the rest{Enter}');
    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(messageFields()[0]).toHaveValue('unsent draft for s2');
  });

  it('sends one answer only when Enter is pressed again after answering', async () => {
    const { events, api } = await renderInbox({ states: threeQuestions() });
    await userEvent.type(messageFields()[1]!, 'unsent draft for s2');
    await userEvent.type(messageFields()[0]!, '8080{Enter}');

    events.workingStates.set(statesById(threeQuestions().slice(1)));
    await waitFor(() => expect(questionCard('Agent s2')).toHaveFocus());
    await userEvent.keyboard('{Enter}');

    expect(api.sendMessage).toHaveBeenCalledOnce();
    expect(api.sendMessage).toHaveBeenCalledWith('s1', '8080', expect.anything());
  });

  it('passes the focus to the question card that follows, also when an earlier one left first', async () => {
    const { events, fixture } = await renderInbox({ states: threeQuestions() });
    messageFields()[1]!.focus();
    events.workingStates.set(statesById(threeQuestions().slice(1)));
    await fixture.whenStable();

    events.workingStates.set(statesById(threeQuestions().slice(2)));

    await waitFor(() => expect(questionCard('Agent s3')).toHaveFocus());
  });

  it('passes the focus to the gate that arrived after the focused one took the focus', async () => {
    const { approvals, fixture } = await renderInbox({ approvals: threeGates().slice(0, 1) });
    approveOf(gateCards()[0]!).focus();
    approvals.set(threeGates().slice(0, 2));
    await fixture.whenStable();

    approvals.set(threeGates().slice(1, 2));

    await waitFor(() => expect(gateCard('Bash')).toHaveFocus());
  });

  it('passes the focus to the question card that arrived after the focused one took the focus', async () => {
    const { events, fixture } = await renderInbox({ states: threeQuestions().slice(0, 1) });
    messageFields()[0]!.focus();
    events.workingStates.set(statesById(threeQuestions().slice(0, 2)));
    await fixture.whenStable();

    events.workingStates.set(statesById(threeQuestions().slice(1, 2)));

    await waitFor(() => expect(questionCard('Agent s2')).toHaveFocus());
  });

  it('draws on the heading the focus ring of the cards', async () => {
    await renderInbox({});

    expect(inboxHeading()).toHaveClass('of-card-focus-ring');
  });

  it('passes the focus to the Inbox heading, not to a filter, when the last escalation card leaves', async () => {
    const escalation: EscalationView = {
      id: 'e1', managerId: 's1', ticket: 'CCM-1', status: 'pending', body: 'Body', createdAt: new Date().toISOString(),
      questions: [{ questionId: 'q1', text: 'Which port?', declaredClass: 'contract', effectiveClasses: ['contract'], status: 'pending_human' }],
    };
    const { events } = await renderInbox({ escalations: [escalation] });
    screen.getByRole('textbox', { name: 'Which port?' }).focus();

    events.escalations.set([]);

    await waitFor(() => expect(inboxHeading()).toHaveFocus());
  });

  it('passes the focus to the Inbox heading when the last question card leaves', async () => {
    const { events } = await renderInbox({ states: threeQuestions().slice(0, 1) });
    await userEvent.type(messageFields()[0]!, '8080');

    events.workingStates.set(new Map());

    await waitFor(() => expect(inboxHeading()).toHaveFocus());
  });
});
