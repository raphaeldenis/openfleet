import { render, screen } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject, map } from 'rxjs';
import { describe, expect, it } from 'vitest';
import type { Session } from '@openfleet/shared';
import { ManagerDashboardComponent } from './manager-dashboard.component';
import { ApiError, FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { SessionTabComponent } from '../sessions/session-tab.component';
import { fakeFleetEvents } from '../testing/fleet-events.testing';
import { deferred, settleRequests } from '../testing/session-view.testing';

/** The manager screen as the shell lays it out: the dashboard, and the right panel's Session tab for the same manager. */
@Component({
  selector: 'of-manager-screen-host',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ManagerDashboardComponent, SessionTabComponent],
  template: `<of-manager-dashboard /><of-session-tab [sessionId]="shownId()" /><button type="button">Elsewhere</button>`,
})
class ManagerScreenHostComponent {
  protected readonly shownId = toSignal(inject(ActivatedRoute).paramMap.pipe(map((params) => params.get('id') ?? '')));
}

const closedManager = (id: string, name: string) =>
  ({ id, name, emoji: '🧭', role: 'manager', state: 'closed', exitCode: 0, harness: 'claude-cli', stateSince: 't', permissionMode: 'manual', directory: '/repo' }) as unknown as Session;

async function renderManagerScreen() {
  const request = deferred();
  const managerId = new BehaviorSubject('m1');
  const sessions = signal<Session[]>([closedManager('m1', 'Lead'), closedManager('m2', 'Second')]);
  const { fixture } = await render(ManagerScreenHostComponent, {
    providers: [
      provideRouter([]),
      { provide: ActivatedRoute, useValue: { paramMap: managerId.pipe(map((id) => convertToParamMap({ id }))) } },
      { provide: FleetApiService, useValue: { reopenSession: () => request.promise, listProjects: () => Promise.resolve({ items: [] }) } },
      { provide: FleetEventsService, useValue: fakeFleetEvents({ sessions, snapshotReceived: signal(true) }) },
    ],
  });
  const settle = () => settleRequests(fixture);
  const reopened = async (id: string) => {
    sessions.update((all) => all.map((session) => (session.id === id ? { ...session, state: 'idle' } : session)));
    await settle();
  };
  const show = async (id: string) => {
    managerId.next(id);
    await settle();
  };
  return { request, reopened, show, settle };
}

const CONTROLS = {
  'details Resume': () => screen.getByTestId('session-details-resume'),
  'dashboard Resume': () => screen.getByTestId('manager-dashboard-resume'),
  'dashboard Reopen': () => screen.getByTestId('manager-dashboard-reopen'),
};
const managerIdentity = (name: string) => screen.getByRole('group', { name: `Manager ${name}` });
const elsewhere = () => screen.getByRole('button', { name: 'Elsewhere' });

/** A browser drops the focus of a control that gets disabled; jsdom keeps it there, so the test drops it. */
function dropFocusAsABrowserDoes(): void {
  const passing = document.body.appendChild(document.createElement('button'));
  passing.focus();
  passing.remove();
}

async function pressByKeyboard(button: HTMLElement) {
  button.focus();
  await userEvent.keyboard('{Enter}');
  dropFocusAsABrowserDoes();
}

describe.each(Object.entries(CONTROLS))('the focus after %s on the manager screen', (_control, control) => {
  it('goes to the identity of the resumed manager', async () => {
    const { request, reopened, settle } = await renderManagerScreen();
    await pressByKeyboard(control());

    request.resolve({});
    await settle();
    await reopened('m1');

    expect(document.activeElement).toBe(managerIdentity('Lead'));
  });

  it('goes back to the pressed button after a refusal', async () => {
    const { request, settle } = await renderManagerScreen();
    const pressed = control();
    await pressByKeyboard(pressed);

    request.reject(new ApiError(409, 'boom', 'directory_missing'));
    await settle();

    expect(document.activeElement).toBe(pressed);
  });

  it('stays where the user moved meanwhile', async () => {
    const { request, reopened, settle } = await renderManagerScreen();
    await pressByKeyboard(control());
    elsewhere().focus();

    request.resolve({});
    await settle();
    await reopened('m1');

    expect(document.activeElement).toBe(elsewhere());
  });

  it.each(['m1', 'm2'])('never moves to another closed manager selected meanwhile, when %s reopens', async (reopenedId) => {
    const { request, reopened, show, settle } = await renderManagerScreen();
    await pressByKeyboard(control());
    await show('m2');
    dropFocusAsABrowserDoes();

    request.resolve({});
    await settle();
    await reopened(reopenedId);

    expect(document.activeElement).toBe(document.body);
  });

  it('does not move for a mouse user', async () => {
    const { request, reopened, settle } = await renderManagerScreen();
    await userEvent.click(control());
    dropFocusAsABrowserDoes();

    request.resolve({});
    await settle();
    await reopened('m1');

    expect(document.activeElement).toBe(document.body);
  });

  it('does not move once the user takes the mouse during the request', async () => {
    const { request, reopened, settle } = await renderManagerScreen();
    await pressByKeyboard(control());
    await userEvent.click(document.body);

    request.resolve({});
    await settle();
    await reopened('m1');

    expect(document.activeElement).toBe(document.body);
  });
});

describe('the focus on a manager reopened by someone else', () => {
  it('stays where it is', async () => {
    const { reopened } = await renderManagerScreen();

    await reopened('m1');

    expect(document.activeElement).toBe(document.body);
  });
});
