import { render, screen, waitFor } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { provideRouter } from '@angular/router';
import type { Approval, EscalationView, GovernanceProposalView } from '@openfleet/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InboxComponent } from './inbox.component';
import { FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { connectToScriptedDaemon } from './governance-events-harness';
import { sessionOf, stateOf } from '../working-state/working-state-fixtures';

const approvalOf = (id: string, command: string) =>
  ({ id, sessionId: 's1', toolName: 'Bash', toolInput: { command }, status: 'pending', createdAt: new Date().toISOString() }) as Approval;

const snapshot = {
  sessions: [sessionOf({ state: 'waiting_permission' })],
  approvals: [approvalOf('a1', 'rm -rf dist')],
};

async function renderInboxWithPendingGate(initial = snapshot) {
  const daemon = await connectToScriptedDaemon(initial);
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
    expect(api.decide).not.toHaveBeenCalled();
  });

  it('disables both buttons of a gate whose decision is still in flight', async () => {
    const { api, disconnectFromDaemon } = await renderInboxWithPendingGate();
    api.decide.mockReturnValue(new Promise(() => {}));
    await userEvent.click(approveButton());

    disconnectFromDaemon();

    await waitFor(() => expect(approveButton()).toBeDisabled());
    expect(denyButton()).toBeDisabled();
    await waitFor(() => expect(screen.getByRole('article')).toHaveFocus());
  });

  it('gives the focus to the card of the focused button, not to the first card', async () => {
    const twoGates = { ...snapshot, approvals: [approvalOf('a1', 'rm -rf dist'), approvalOf('a2', 'git push')] };
    const { disconnectFromDaemon } = await renderInboxWithPendingGate(twoGates);
    screen.getAllByRole('button', { name: 'Deny' })[1].focus();

    disconnectFromDaemon();

    await waitFor(() => expect(screen.getAllByRole('article')[1]).toHaveFocus());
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

const permissionProposal: GovernanceProposalView = {
  id: 'p2', managerId: 'm1', kind: 'permission', status: 'pending', incident: 'Needs to tag releases',
  payload: { action: 'git tag', scope: 'release branches', condition: 'CI is green', exclusions: 'hotfix branches' }, createdAt: new Date().toISOString(),
};

const managerSnapshot = {
  sessions: [sessionOf({ id: 'm1', name: 'Lloyd', emoji: '🧭', role: 'manager', projectId: 'project-1' })],
  proposals: [lawProposal],
  escalations: [escalation],
};

async function renderInboxWithManagerDecisions(initial = managerSnapshot) {
  const daemon = await connectToScriptedDaemon(initial);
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

  it('leaves Cancel and Dismiss usable, as they decide nothing on the daemon', async () => {
    const { api, disconnectFromDaemon } = await renderInboxWithManagerDecisions({ ...managerSnapshot, proposals: [lawProposal, permissionProposal] });
    await userEvent.click(screen.getByRole('button', { name: /^Approve permission proposal/ }));
    await userEvent.click(screen.getByRole('button', { name: /^Deny law proposal/ }));
    const cancel = () => screen.getByRole('button', { name: 'Cancel' });
    const dismiss = () => screen.getByRole('button', { name: /^Dismiss permission proposal/ });

    disconnectFromDaemon();

    await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm denial' })).toBeDisabled());
    expect(cancel()).toBeEnabled();
    expect(dismiss()).toBeEnabled();
    await userEvent.click(cancel());
    await userEvent.click(screen.getByRole('button', { name: /^Dismiss permission proposal/ }));
    expect(screen.queryByRole('textbox', { name: 'Reason for denying' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Dismiss permission proposal/ })).not.toBeInTheDocument();
    expect(api.decideProposal).toHaveBeenCalledTimes(1);
  });

  it.each([
    { way: 'Cancel', leaveTheForm: () => userEvent.click(screen.getByRole('button', { name: 'Cancel' })) },
    { way: 'Escape', leaveTheForm: () => userEvent.type(screen.getByRole('textbox', { name: 'Reason for denying' }), '{Escape}') },
  ])('keeps the focus on the card when the denial form is closed with $way', async ({ leaveTheForm }) => {
    const { disconnectFromDaemon } = await renderInboxWithManagerDecisions();
    await userEvent.click(screen.getByRole('button', { name: /^Deny law proposal/ }));
    disconnectFromDaemon();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm denial' })).toBeDisabled());

    await leaveTheForm();

    await waitFor(() => expect(proposalCard()).toHaveFocus());
    expect(screen.queryByRole('textbox', { name: 'Reason for denying' })).not.toBeInTheDocument();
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

const questionSnapshotOf = (state: 'idle' | 'generating') => ({
  sessions: [sessionOf({ state })],
  workingStates: [stateOf({ questionsForHuman: ['Which port?'] })],
});

async function renderInboxWithQuestion(snapshot = questionSnapshotOf('idle')) {
  const daemon = await connectToScriptedDaemon(snapshot);
  const api = { sendMessage: vi.fn().mockResolvedValue({ status: 'delivered', messageId: 'm1' }) };
  await render(InboxComponent, { providers: [provideRouter([]), { provide: FleetApiService, useValue: api }, { provide: FleetEventsService, useValue: daemon.events }] });
  return { ...daemon, api };
}

const replyField = () => screen.getByRole('textbox', { name: 'Message this session' });

describe('InboxComponent question replies while the daemon connection is lost', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
    sessionStorage.clear();
  });

  it.each([
    { state: 'idle' as const, label: 'Send answer' },
    { state: 'generating' as const, label: 'Queue' },
  ])('keeps the reply from being sent with "$label", and gives it back with the connection', async ({ state, label }) => {
    const snapshot = questionSnapshotOf(state);
    const { api, disconnectFromDaemon, reconnectOnDaemon } = await renderInboxWithQuestion(snapshot);
    await userEvent.type(replyField(), 'Port 8080');
    const send = () => screen.getByRole('button', { name: label });
    send().focus();

    disconnectFromDaemon();

    await waitFor(() => expect(send()).toBeDisabled());
    await waitFor(() => expect(screen.getByRole('article')).toHaveFocus());
    await userEvent.click(send());
    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(replyField()).toHaveValue('Port 8080');

    reconnectOnDaemon(snapshot);

    await waitFor(() => expect(send()).toBeEnabled());
    await userEvent.click(send());
    expect(api.sendMessage).toHaveBeenCalledWith('s1', 'Port 8080', expect.any(String));
  });

  it('keeps Enter from sending the reply, which stays editable and is sent by Enter once the connection is back', async () => {
    const { api, disconnectFromDaemon, reconnectOnDaemon } = await renderInboxWithQuestion();
    await userEvent.type(replyField(), 'Port 8080');

    disconnectFromDaemon();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send answer' })).toBeDisabled());
    await userEvent.type(replyField(), '{Enter}');
    await userEvent.type(replyField(), ' only');

    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(replyField()).toHaveValue('Port 8080 only');

    reconnectOnDaemon(questionSnapshotOf('idle'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send answer' })).toBeEnabled());
    await userEvent.type(replyField(), '{Enter}');

    expect(api.sendMessage).toHaveBeenCalledWith('s1', 'Port 8080 only', expect.any(String));
  });

  it('shows the unsent reply again once the session is back after a daemon shutdown, without sending it', async () => {
    const { api, closeSessionOnDaemon, disconnectFromDaemon, reconnectOnDaemon } = await renderInboxWithQuestion();
    await userEvent.type(replyField(), 'Port 8080');

    closeSessionOnDaemon('s1', 'daemon_shutdown');
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
    disconnectFromDaemon();
    reconnectOnDaemon(questionSnapshotOf('idle'));

    await waitFor(() => expect(replyField()).toHaveValue('Port 8080'));
    expect(api.sendMessage).not.toHaveBeenCalled();
  });

  it.each(['closed_by_user', 'harness_exit'] as const)('forgets the unsent reply of a session closed with %s', async (reason) => {
    const { closeSessionOnDaemon, disconnectFromDaemon, reconnectOnDaemon } = await renderInboxWithQuestion();
    await userEvent.type(replyField(), 'Port 8080');

    closeSessionOnDaemon('s1', reason);
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
    disconnectFromDaemon();
    reconnectOnDaemon(questionSnapshotOf('idle'));

    await waitFor(() => expect(replyField()).toHaveValue(''));
  });
});
