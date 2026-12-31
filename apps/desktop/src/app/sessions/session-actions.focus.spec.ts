import { render, screen, waitFor } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { Component, inputBinding, signal } from '@angular/core';
import type { SessionState } from '@openfleet/shared';
import { describe, expect, it, vi } from 'vitest';
import { FleetApiService } from '../core/fleet-api.service';
import { deferred } from '../testing/session-view.testing';
import { SessionActionsComponent } from './session-actions.component';

const fakeApi = (closeSession = vi.fn().mockResolvedValue({})) => ({
  closeSession,
  sendInput: vi.fn().mockResolvedValue({}),
  getHandoffTarget: vi.fn().mockResolvedValue({ available: false }),
});

async function renderActions(initialState: SessionState, api = fakeApi()) {
  const state = signal<SessionState>(initialState);
  const view = await render(SessionActionsComponent, {
    bindings: [
      inputBinding('sessionId', () => 's1'),
      inputBinding('state', state),
      inputBinding('stateSince', () => 't1'),
      inputBinding('sessionName', () => 'Gimli'),
    ],
    providers: [{ provide: FleetApiService, useValue: api }],
  });
  return { ...view, state };
}

/** The actions sit in a row with other controls: the session details row, or the tab bar under the terminal. */
@Component({
  selector: 'of-actions-row-host',
  imports: [SessionActionsComponent],
  template: `
    <div>
      <button type="button" [attr.aria-current]="currentTab()">Gimli tab</button>
      <of-session-actions sessionId="s1" [state]="state()" stateSince="t1" sessionName="Gimli" [closeVisible]="closeVisible()" />
    </div>
    <button type="button">Elsewhere</button>
  `,
})
class ActionsRowHostComponent {
  readonly state = signal<SessionState>('generating');
  readonly closeVisible = signal(true);
  readonly currentTab = signal<'page' | null>(null);
}

async function renderInRow({ closeVisible, currentTab }: { closeVisible: boolean; currentTab: 'page' | null }, api = fakeApi()) {
  const view = await render(ActionsRowHostComponent, { providers: [{ provide: FleetApiService, useValue: api }] });
  const host = view.fixture.componentInstance;
  host.closeVisible.set(closeVisible);
  host.currentTab.set(currentTab);
  await view.fixture.whenStable();
  return host;
}

const interruptButton = () => screen.getByRole('button', { name: 'Interrupt' });
const closeButton = () => screen.getByRole('button', { name: 'Close…' });
const rowButton = () => screen.getByRole('button', { name: 'Gimli tab' });

async function confirmCloseFromDialog(): Promise<void> {
  await userEvent.click(closeButton());
  await userEvent.click(screen.getByRole('button', { name: 'Close session' }));
}

describe('SessionActionsComponent focus', () => {
  it('passes the focus from Interrupt to Close when the turn ends', async () => {
    const { state } = await renderActions('generating');
    interruptButton().focus();

    state.set('idle');

    await waitFor(() => expect(closeButton()).toHaveFocus());
  });

  it('passes the focus from Interrupt to the shown tab of its bar when it has no Close', async () => {
    const host = await renderInRow({ closeVisible: false, currentTab: 'page' });
    await userEvent.click(interruptButton());

    host.state.set('idle');

    await waitFor(() => expect(rowButton()).toHaveFocus());
  });

  it('leaves the focus where the user moved it before the turn ended', async () => {
    const host = await renderInRow({ closeVisible: true, currentTab: null });
    await userEvent.click(interruptButton());
    const elsewhere = screen.getByRole('button', { name: 'Elsewhere' });
    await userEvent.click(elsewhere);

    host.state.set('idle');

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Interrupt' })).toBeNull());
    expect(elsewhere).toHaveFocus();
  });

  it('puts the focus on Close, still actionable for the keyboard, while the confirmed close runs', async () => {
    const close = deferred();
    await renderActions('idle', fakeApi(vi.fn(() => close.promise)));

    await confirmCloseFromDialog();

    await waitFor(() => expect(closeButton()).toHaveFocus());
    expect(closeButton()).toBeEnabled();
    expect(closeButton()).toHaveAttribute('aria-disabled', 'true');
    await userEvent.keyboard('{Enter}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('passes the focus to the control of its row once the session is closed and Close leaves', async () => {
    const host = await renderInRow({ closeVisible: true, currentTab: null });
    await confirmCloseFromDialog();
    await waitFor(() => expect(closeButton()).toHaveFocus());

    host.state.set('closed');

    await waitFor(() => expect(rowButton()).toHaveFocus());
  });

  it('passes the focus to the control of its row when the session closes under the open dialog', async () => {
    const host = await renderInRow({ closeVisible: true, currentTab: null });
    await userEvent.click(closeButton());

    host.state.set('closed');

    await waitFor(() => expect(rowButton()).toHaveFocus());
  });
});
