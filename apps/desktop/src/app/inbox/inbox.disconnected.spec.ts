import { render, screen, waitFor } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { provideRouter } from '@angular/router';
import type { Approval, EscalationView, GovernanceProposalView, Session } from '@openfleet/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InboxComponent } from './inbox.component';
import { FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { connectToScriptedDaemon } from './governance-events-harness';

const snapshot = {
  sessions: [{ id: 's1', name: 'Gimli', emoji: '⚔️', state: 'waiting_permission' } as Session],
  approvals: [{ id: 'a1', sessionId: 's1', toolName: 'Bash', toolInput: { command: 'rm -rf dist' }, status: 'pending', createdAt: new Date().toISOString() } as Approval],
};

async function renderInboxWithPendingGate() {
  const daemon = await connectToScriptedDaemon(snapshot);
  const api = { decide: vi.fn().mockResolvedValue({}) };
  await render(InboxComponent, { providers: [provideRouter([]), { provide: FleetApiService, useValue: api }, { provide: FleetEventsService, useValue: daemon.events }] });
  return { ...daemon, api };
}

const approveButton = () => screen.getByRole('button', { name: 'Approve' });
const denyButton = () => screen.getByRole('button', { name: 'Deny' });

describe('InboxComponent while the daemon connection is lost', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('disables Approve and Deny, so a click decides nothing', async () => {
    const { api, disconnectFromDaemon } = await renderInboxWithPendingGate();

    disconnectFromDaemon();

    await waitFor(() => expect(approveButton()).toBeDisabled());
    expect(denyButton()).toBeDisabled();
    await userEvent.click(approveButton());
    await userEvent.click(denyButton());
    expect(api.decide).not.toHaveBeenCalled();
  });

  it('moves the focus from Approve to its card, where Enter and Space decide nothing', async () => {
    const { api, disconnectFromDaemon } = await renderInboxWithPendingGate();
    approveButton().focus();

    disconnectFromDaemon();

    await waitFor(() => expect(screen.getByRole('article')).toHaveFocus());
    await userEvent.keyboard('{Enter} ');
    await userEvent.tab();
    expect(approveButton()).not.toHaveFocus();
    expect(denyButton()).not.toHaveFocus();
    expect(api.decide).not.toHaveBeenCalled();
  });

  it('enables Approve and Deny again once the connection is back', async () => {
    const { api, disconnectFromDaemon, reconnectOnDaemon } = await renderInboxWithPendingGate();
    disconnectFromDaemon();
    await waitFor(() => expect(approveButton()).toBeDisabled());

    reconnectOnDaemon(snapshot);

    await waitFor(() => expect(approveButton()).toBeEnabled());
    expect(denyButton()).toBeEnabled();
    await userEvent.click(denyButton());
    expect(api.decide).toHaveBeenCalledWith('a1', 'deny');
  });
});

const lawProposal: GovernanceProposalView = {
  id: 'p1', managerId: 'm1', kind: 'law', status: 'pending', incident: 'Deploy broke twice',
  payload: { text: 'Never deploy on Friday' }, createdAt: new Date().toISOString(),
};

const escalation: EscalationView = {
  id: 'e1', managerId: 'm1', ticket: 'CCM-1', status: 'pending', body: 'One question', createdAt: new Date().toISOString(),
  questions: [{ questionId: 'q1', text: 'Which version?', declaredClass: 'technical', effectiveClasses: ['contract'], status: 'pending_human' }],
  handoverRefusal: { reason: 'arbiter_unavailable', refusal: 'questions_for_human is full', at: new Date().toISOString() },
};

const managerSnapshot = {
  sessions: [{ id: 'm1', name: 'Lloyd', emoji: '🧭', state: 'idle', role: 'manager', projectId: 'project-1' } as Session],
  proposals: [lawProposal],
  escalations: [escalation],
};

async function renderInboxWithManagerDecisions() {
  const daemon = await connectToScriptedDaemon(managerSnapshot);
  const api = {
    decideProposal: vi.fn().mockResolvedValue({}),
    answerEscalation: vi.fn().mockResolvedValue({}),
    retryEscalationHandover: vi.fn().mockReturnValue(new Promise(() => {})),
  };
  await render(InboxComponent, { providers: [provideRouter([]), { provide: FleetApiService, useValue: api }, { provide: FleetEventsService, useValue: daemon.events }] });
  return { ...daemon, api };
}

async function expectUnusableWhileDisconnected(button: () => HTMLElement, card: () => HTMLElement, { disconnectFromDaemon, reconnectOnDaemon }: Awaited<ReturnType<typeof renderInboxWithManagerDecisions>>) {
  button().focus();

  disconnectFromDaemon();

  await waitFor(() => expect(button()).toBeDisabled());
  await waitFor(() => expect(card()).toHaveFocus());
  await userEvent.keyboard('{Enter} ');
  await userEvent.click(button());

  reconnectOnDaemon(managerSnapshot);
  await waitFor(() => expect(button()).toBeEnabled());
}

const proposalCard = () => screen.getByTestId('governance-card');
const escalationCard = () => screen.getByTestId('escalation-card');

describe('InboxComponent manager decisions while the daemon connection is lost', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    sessionStorage.clear();
  });

  it('keeps a governance proposal from being approved', async () => {
    const inbox = await renderInboxWithManagerDecisions();
    const approve = () => screen.getByRole('button', { name: /^Approve law proposal/ });

    await expectUnusableWhileDisconnected(approve, proposalCard, inbox);

    expect(inbox.api.decideProposal).not.toHaveBeenCalled();
  });

  it('keeps the denial of a governance proposal from being started', async () => {
    const inbox = await renderInboxWithManagerDecisions();
    const deny = () => screen.getByRole('button', { name: /^Deny law proposal/ });

    await expectUnusableWhileDisconnected(deny, proposalCard, inbox);

    expect(screen.queryByRole('textbox', { name: 'Reason for denying' })).not.toBeInTheDocument();
  });

  it('keeps a written denial from being confirmed, with its reason kept', async () => {
    const inbox = await renderInboxWithManagerDecisions();
    await userEvent.click(screen.getByRole('button', { name: /^Deny law proposal/ }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Reason for denying' }), 'Too strict');
    const confirm = () => screen.getByRole('button', { name: 'Confirm denial' });

    await expectUnusableWhileDisconnected(confirm, proposalCard, inbox);

    expect(inbox.api.decideProposal).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox', { name: 'Reason for denying' })).toHaveValue('Too strict');
  });

  it('keeps the answers to an escalation from being sent', async () => {
    const inbox = await renderInboxWithManagerDecisions();
    await userEvent.type(screen.getByRole('textbox', { name: 'Which version?' }), 'The latest');
    const send = () => screen.getByRole('button', { name: 'Send answers for CCM-1' });

    await expectUnusableWhileDisconnected(send, escalationCard, inbox);

    expect(inbox.api.answerEscalation).not.toHaveBeenCalled();
  });

  it('keeps a refused hand-over from being retried again, and the focus off the answer field', async () => {
    const inbox = await renderInboxWithManagerDecisions();
    const retry = () => screen.getByRole('button', { name: 'Retry hand-over for CCM-1' });
    await userEvent.click(retry());

    await expectUnusableWhileDisconnected(retry, escalationCard, inbox);

    expect(inbox.api.retryEscalationHandover).toHaveBeenCalledTimes(1);
  });
});
