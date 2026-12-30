import { inputBinding, signal } from '@angular/core';
import { render, screen } from '@testing-library/angular/zoneless';
import { describe, expect, it, vi } from 'vitest';
import { FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { fakeWorkingStateEvents } from '../testing/working-state-events.testing';
import { sessionOf, stateOf } from '../working-state/working-state-fixtures';
import { SessionTabComponent } from './session-tab.component';

const connectedDaemonEvents = (options: Parameters<typeof fakeWorkingStateEvents>[0]) => Object.assign(fakeWorkingStateEvents(options), { connected: signal(true) });

async function renderTab(sessionId: string | undefined) {
  const events = connectedDaemonEvents({ sessions: [sessionOf({ id: 's1', name: 'Gimli' })], states: [stateOf({ plan: ['ship it'] })] });
  const view = await render(SessionTabComponent, {
    bindings: [inputBinding('sessionId', () => sessionId)],
    providers: [{ provide: FleetApiService, useValue: {} }, { provide: FleetEventsService, useValue: events }],
  });
  return { ...view, events };
}

describe('SessionTabComponent', () => {
  it('shows the identity of the session, then its State, with the sections readable without any click', async () => {
    await renderTab('s1');

    expect((screen.getByTestId('session-name-input') as HTMLInputElement).value).toBe('Gimli');
    expect(screen.getByTestId('state-panel')).toBeTruthy();
    expect(screen.getByTestId('state-section-plan')).toHaveTextContent('ship it');
    expect(screen.queryByTestId('state-panel-toggle')).toBeNull();
  });

  it('asks to select a session when none is watched', async () => {
    await renderTab(undefined);

    expect(screen.getByTestId('session-tab-no-session')).toHaveTextContent('Select a session or a manager to see its details.');
    expect(screen.queryByTestId('state-panel')).toBeNull();
  });

  it('does not ask to select a session when the watched id matches no session: the selection is gone', async () => {
    await renderTab('ghost');

    expect(screen.getByTestId('session-tab-no-session')).toHaveTextContent('This session no longer exists.');
    expect(screen.queryByText(/Select a session/)).toBeNull();
  });

  it('follows the watched session to another one', async () => {
    const watched = signal<string | undefined>('s1');
    const events = connectedDaemonEvents({
      sessions: [sessionOf({ id: 's1', name: 'Gimli' }), sessionOf({ id: 's2', name: 'Legolas' })],
      states: [stateOf({ sessionId: 's1', plan: ['first plan'] }), stateOf({ sessionId: 's2', plan: ['second plan'] })],
    });
    const { fixture } = await render(SessionTabComponent, {
      bindings: [inputBinding('sessionId', watched)],
      providers: [{ provide: FleetApiService, useValue: {} }, { provide: FleetEventsService, useValue: events }],
    });

    watched.set('s2');
    await fixture.whenStable();

    await vi.waitFor(() => expect((screen.getByTestId('session-name-input') as HTMLInputElement).value).toBe('Legolas'));
    expect(screen.getByTestId('state-section-plan')).toHaveTextContent('second plan');
  });
});
