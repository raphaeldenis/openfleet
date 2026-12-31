import { render, screen, waitFor } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { provideRouter } from '@angular/router';
import type { Approval, Session } from '@openfleet/shared';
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
