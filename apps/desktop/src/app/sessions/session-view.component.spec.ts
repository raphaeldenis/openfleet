import { render, screen, waitFor, fireEvent, within } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { inputBinding, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { SessionRequestsService } from '../core/session-requests';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeReasonOfExitCode, type Approval, type Session } from '@openfleet/shared';
import { SessionViewComponent } from './session-view.component';
import { ApiError, FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { expectActionable } from '../../testing/busy-control.testing';
import { settleRequests } from '../testing/session-view.testing';
import { fakeFleetEvents } from '../testing/fleet-events.testing';

function session(patch: Partial<Session> = {}): Session {
  return {
    id: 's1', name: 'Gimli', emoji: '⛏️', directory: '/repo', model: 'claude-sonnet-5',
    harness: 'claude-cli', state: 'idle', stateSince: 't', permissionMode: 'manual', createdAt: 't', ...patch,
  } as Session;
}

function approval(patch: Partial<Approval> = {}): Approval {
  return { id: 'a1', sessionId: 's1', toolName: 'Bash', toolInput: { command: 'ls' }, status: 'pending', createdAt: 't', ...patch };
}

function fakeEvents(sessions: Session[], approvals: Approval[] = []) {
  return fakeFleetEvents({
    sessions: signal(sessions.map((s) => ({ ...s, closeReason: s.closeReason ?? closeReasonOfExitCode(s.exitCode) }))),
    approvals: signal(approvals),
    connected: signal(true),
  });
}

function fakeApi() {
  return {
    updateModel: vi.fn().mockResolvedValue({ status: 'deferred' }),
    updatePermissionMode: vi.fn().mockResolvedValue({ status: 'deferred' }),
    renameSession: vi.fn().mockResolvedValue({}),
    decide: vi.fn().mockResolvedValue({}),
    sendMessage: vi.fn().mockResolvedValue({ status: 'delivered', messageId: 'm1' }),
    closeSession: vi.fn().mockResolvedValue({}),
    sendInput: vi.fn().mockResolvedValue({}),
    reopenSession: vi.fn().mockResolvedValue({}),
  };
}

describe('SessionViewComponent chrome', () => {
  const renderViewOf = (sessionPatch: Partial<Session> = {}) =>
    render(SessionViewComponent, {
      bindings: [inputBinding('sessionId', () => 's1')],
      providers: [{ provide: FleetApiService, useValue: fakeApi() }, { provide: FleetEventsService, useValue: fakeEvents([session(sessionPatch)]) }],
    });

  it('user finds no session header above the terminal: no identity row, no Details toggle', async () => {
    await renderViewOf();

    expect(screen.queryByTestId('session-header')).toBeNull();
    expect(screen.queryByTestId('session-name-input')).toBeNull();
    expect(screen.queryByTestId('session-header-details-toggle')).toBeNull();
    expect(screen.queryByRole('button', { name: /details/i })).toBeNull();
  });

  it('user finds no State panel row in the session view, its state lives in the right panel', async () => {
    await renderViewOf();

    expect(screen.queryByTestId('state-panel')).toBeNull();
    expect(screen.queryByTestId('state-panel-toggle')).toBeNull();
  });

  it('user finds Interrupt in the terminal tab bar while the session is generating', async () => {
    await renderViewOf({ state: 'generating' });

    expect(within(screen.getByTestId('terminal-tab-bar')).getByTestId('session-interrupt')).toBeTruthy();
  });

  it.each(['idle', 'waiting_permission', 'starting'] as const)('user finds no Interrupt while the session is %s', async (state) => {
    await renderViewOf({ state });

    expect(screen.queryByTestId('session-interrupt')).toBeNull();
  });

  it('user finds no Interrupt and no Close on a closed session, only the closed footer', async () => {
    await renderViewOf({ state: 'closed', exitCode: 0 });

    expect(screen.queryByTestId('session-interrupt')).toBeNull();
    expect(screen.queryByTestId('session-close')).toBeNull();
    expect(screen.getByTestId('session-closed-footer')).toBeTruthy();
  });

  it('user finds Interrupt leave the tab bar when the generating turn ends', async () => {
    const events = fakeEvents([session({ state: 'generating' })]);
    const { fixture } = await render(SessionViewComponent, {
      bindings: [inputBinding('sessionId', () => 's1')],
      providers: [{ provide: FleetApiService, useValue: fakeApi() }, { provide: FleetEventsService, useValue: events }],
    });
    expect(screen.getByTestId('session-interrupt')).toBeTruthy();

    events.sessions.set([{ ...session({ state: 'idle', stateSince: 't2' }), closeReason: undefined }]);
    await fixture.whenStable();

    expect(screen.queryByTestId('session-interrupt')).toBeNull();
  });

  it('user pressing Interrupt in the tab bar sends Escape to the session', async () => {
    const api = fakeApi();
    await render(SessionViewComponent, {
      bindings: [inputBinding('sessionId', () => 's1')],
      providers: [{ provide: FleetApiService, useValue: api }, { provide: FleetEventsService, useValue: fakeEvents([session({ state: 'generating' })]) }],
    });

    await userEvent.click(screen.getByTestId('session-interrupt'));

    expect(api.sendInput).toHaveBeenCalledWith('s1', '\x1b');
  });

  it('user sees a failed Interrupt once, in the tab bar', async () => {
    const api = fakeApi();
    api.sendInput = vi.fn().mockRejectedValue(new Error('network'));
    await render(SessionViewComponent, {
      bindings: [inputBinding('sessionId', () => 's1')],
      providers: [{ provide: FleetApiService, useValue: api }, { provide: FleetEventsService, useValue: fakeEvents([session({ state: 'generating' })]) }],
    });

    await userEvent.click(screen.getByTestId('session-interrupt'));

    expect(await within(screen.getByTestId('terminal-tab-bar')).findByTestId('session-action-error')).toBeTruthy();
    expect(screen.getAllByTestId('session-action-error')).toHaveLength(1);
  });
});


describe('SessionViewComponent right panel toggle', () => {
  it('user finds the right panel toggle on the bar above the terminal and presses it', async () => {
    vi.stubGlobal('localStorage', { getItem: () => 'false', setItem: () => undefined });
    await render(SessionViewComponent, {
      bindings: [inputBinding('sessionId', () => 's1')],
      providers: [{ provide: FleetApiService, useValue: fakeApi() }, { provide: FleetEventsService, useValue: fakeEvents([session()]) }],
    });
    const toggle = screen.getByRole('button', { name: 'Right panel' });
    expect(toggle.compareDocumentPosition(screen.getByTestId('terminal')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(toggle.getAttribute('aria-pressed')).toBe('false');

    await userEvent.click(toggle);

    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    vi.unstubAllGlobals();
  });
});

describe('SessionViewComponent', () => {
  it('renders the terminal and no header for an open session', async () => {
    await render(SessionViewComponent, {
      bindings: [inputBinding('sessionId', () => 's1')],
      providers: [{ provide: FleetApiService, useValue: fakeApi() }, { provide: FleetEventsService, useValue: fakeEvents([session()]) }],
    });
    expect(screen.queryByTestId('session-header')).toBeNull();
    expect(screen.getByTestId('terminal')).toBeTruthy();
  });

  it('renders the permission gate card inline while waiting on a permission', async () => {
    await render(SessionViewComponent, {
      bindings: [inputBinding('sessionId', () => 's1')],
      providers: [
        { provide: FleetApiService, useValue: fakeApi() },
        { provide: FleetEventsService, useValue: fakeEvents([session({ state: 'waiting_permission' })], [approval()]) },
      ],
    });
    expect(screen.getByTestId('permission-gate-card')).toBeTruthy();
  });

  it('shows a neutral banner and an enabled Resume action when the session closed cleanly', async () => {
    await render(SessionViewComponent, {
      bindings: [inputBinding('sessionId', () => 's1')],
      providers: [{ provide: FleetApiService, useValue: fakeApi() }, { provide: FleetEventsService, useValue: fakeEvents([session({ state: 'closed', exitCode: 0 })]) }],
    });
    expect(screen.getByTestId('session-closed-footer')).toHaveAttribute('data-variant', 'neutral');
    expect(screen.queryByTestId('composer-input')).toBeNull();
    const resume = screen.getByTestId('resume-session') as HTMLButtonElement;
    expect(resume.disabled).toBe(false);
  });

  it('resumes a closed session by calling reopenSession', async () => {
    const api = fakeApi();
    await render(SessionViewComponent, {
      bindings: [inputBinding('sessionId', () => 's1')],
      providers: [{ provide: FleetApiService, useValue: api }, { provide: FleetEventsService, useValue: fakeEvents([session({ state: 'closed', exitCode: 0 })]) }],
    });

    await userEvent.click(screen.getByTestId('resume-session'));

    expect(api.reopenSession).toHaveBeenCalledWith('s1');
  });

  it('sends only one reopen request when Resume is double-clicked before the request resolves', async () => {
    let resolveReopen: (value: unknown) => void = () => {};
    const api = fakeApi();
    api.reopenSession = vi.fn(() => new Promise((resolve) => { resolveReopen = resolve; }));
    await render(SessionViewComponent, {
      bindings: [inputBinding('sessionId', () => 's1')],
      providers: [{ provide: FleetApiService, useValue: api }, { provide: FleetEventsService, useValue: fakeEvents([session({ state: 'closed', exitCode: 0 })]) }],
    });
    const resumeButton = screen.getByTestId('resume-session') as HTMLButtonElement;

    fireEvent.click(resumeButton);
    fireEvent.click(resumeButton);
    resolveReopen({});
    await waitFor(() => expectActionable(resumeButton));

    expect(api.reopenSession).toHaveBeenCalledTimes(1);
  });

  it('clears a previous session\'s resume error when navigating to a different session', async () => {
    const sessionId = signal('s1');
    const api = fakeApi();
    api.reopenSession = vi.fn().mockRejectedValue(new ApiError(409, 'boom', 'not_closed'));
    await render(SessionViewComponent, {
      bindings: [inputBinding('sessionId', sessionId)],
      providers: [
        { provide: FleetApiService, useValue: api },
        {
          provide: FleetEventsService,
          useValue: fakeEvents([session({ id: 's1', state: 'closed', exitCode: 0 }), session({ id: 's2', name: 'Legolas', state: 'closed', exitCode: 0 })]),
        },
      ],
    });

    await userEvent.click(screen.getByTestId('resume-session'));
    await waitFor(() => expect(screen.getByTestId('lifecycle-message')).toBeTruthy());

    sessionId.set('s2');

    await waitFor(() => expect(screen.queryByTestId('lifecycle-message')).toBeNull());
  });

  it('a resume request for a previous session settling late does not surface its error on the new session, nor release the new session\'s own busy flag', async () => {
    const sessionId = signal('s1');
    let rejectA: (reason?: unknown) => void = () => {};
    let resolveB: (value: unknown) => void = () => {};
    const api = fakeApi();
    api.reopenSession = vi.fn()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectA = reject; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveB = resolve; }));
    const { fixture } = await render(SessionViewComponent, {
      bindings: [inputBinding('sessionId', sessionId)],
      providers: [
        { provide: FleetApiService, useValue: api },
        {
          provide: FleetEventsService,
          useValue: fakeEvents([session({ id: 's1', state: 'closed', exitCode: 0 }), session({ id: 's2', name: 'Legolas', state: 'closed', exitCode: 0 })]),
        },
      ],
    });

    await userEvent.click(screen.getByTestId('resume-session')); // session A's resume is now in flight, unresolved

    sessionId.set('s2');
    await fixture.whenStable();
    const resumeButton = screen.getByTestId('resume-session') as HTMLButtonElement;
    expectActionable(resumeButton);

    await userEvent.click(resumeButton); // session B's own resume, also in flight
    expect(resumeButton).toHaveAttribute('aria-disabled', 'true');

    rejectA(new ApiError(409, 'boom', 'not_closed'));
    await settleRequests(fixture);

    expect(screen.queryByTestId('lifecycle-message')).toBeNull();
    expect(resumeButton).toHaveAttribute('aria-disabled', 'true'); // B's own in-flight request must still be tracked as busy

    resolveB({});
    await waitFor(() => expectActionable(resumeButton));
  });

  it.each([
    ['not_closed', 'This session is not closed — nothing to resume.'],
    ['directory_missing', "This session's directory no longer exists — nothing to resume into."],
    ['directory_changed', "This session's directory changed since it closed — resume refused for safety."],
    ['directory_unreadable', "This session's directory can't be read — check its permissions."],
    ['launch_failed', 'The harness failed to relaunch — try again.'],
  ] as const)('shows a readable error for a %s reopen failure', async (code, message) => {
    const api = fakeApi();
    api.reopenSession = vi.fn().mockRejectedValue(new ApiError(code === 'launch_failed' ? 500 : 409, 'boom', code));
    await render(SessionViewComponent, {
      bindings: [inputBinding('sessionId', () => 's1')],
      providers: [{ provide: FleetApiService, useValue: api }, { provide: FleetEventsService, useValue: fakeEvents([session({ state: 'closed', exitCode: 0 })]) }],
    });

    await userEvent.click(screen.getByTestId('resume-session'));

    await waitFor(() => expect(screen.getByTestId('lifecycle-message')).toHaveTextContent(message));
  });

  it('asks to check the connection when the daemon cannot be reached on resume', async () => {
    const api = fakeApi();
    api.reopenSession = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    await render(SessionViewComponent, {
      bindings: [inputBinding('sessionId', () => 's1')],
      providers: [{ provide: FleetApiService, useValue: api }, { provide: FleetEventsService, useValue: fakeEvents([session({ state: 'closed', exitCode: 0 })]) }],
    });

    await userEvent.click(screen.getByTestId('resume-session'));

    await waitFor(() => expect(screen.getByTestId('lifecycle-message')).toHaveTextContent('Could not resume the session — check your connection, then try again.'));
  });

  it('shows an error banner when the session closed with a non-zero exit code', async () => {
    await render(SessionViewComponent, {
      bindings: [inputBinding('sessionId', () => 's1')],
      providers: [{ provide: FleetApiService, useValue: fakeApi() }, { provide: FleetEventsService, useValue: fakeEvents([session({ state: 'closed', exitCode: 1 })]) }],
    });
    expect(screen.getByTestId('session-closed-footer')).toHaveAttribute('data-variant', 'error');
  });

  it('does not call a close with an undefined exit code an error', async () => {
    await render(SessionViewComponent, {
      bindings: [inputBinding('sessionId', () => 's1')],
      providers: [{ provide: FleetApiService, useValue: fakeApi() }, { provide: FleetEventsService, useValue: fakeEvents([session({ state: 'closed', exitCode: undefined })]) }],
    });

    expect(screen.getByTestId('session-closed-footer')).toHaveAttribute('data-variant', 'neutral');
  });

  it.each(['idle', 'generating'] as const)('offers the terminal as the only input of an open %s session', async (state) => {
    await render(SessionViewComponent, {
      bindings: [inputBinding('sessionId', () => 's1')],
      providers: [{ provide: FleetApiService, useValue: fakeApi() }, { provide: FleetEventsService, useValue: fakeEvents([session({ state })]) }],
    });
    expect(screen.getByTestId('terminal')).toBeTruthy();
    expect(screen.queryByTestId('composer-input')).toBeNull();
    expect(screen.queryByTestId('composer-send')).toBeNull();
  });

  describe('resume lifecycle banners', () => {
    const CLOSED_AT = '2026-09-26T10:00:00.000Z';

    it('shows a Resuming banner while the daemon relaunches a session that had closed', async () => {
      await render(SessionViewComponent, {
        bindings: [inputBinding('sessionId', () => 's1')],
        providers: [{ provide: FleetApiService, useValue: fakeApi() }, { provide: FleetEventsService, useValue: fakeEvents([session({ state: 'starting', closedAt: CLOSED_AT })]) }],
      });

      const banner = screen.getByTestId('lifecycle-banner');
      expect(banner).toHaveAttribute('data-variant', 'resuming');
      expect(banner).toHaveTextContent('Resuming…');
    });

    it('shows no lifecycle banner for a brand-new session that is starting for the first time', async () => {
      await render(SessionViewComponent, {
        bindings: [inputBinding('sessionId', () => 's1')],
        providers: [{ provide: FleetApiService, useValue: fakeApi() }, { provide: FleetEventsService, useValue: fakeEvents([session({ state: 'starting' })]) }],
      });

      expect(screen.queryByTestId('lifecycle-banner')).toBeNull();
    });

    it('shows a Resume failed banner with the reason when the reopen request is rejected', async () => {
      const api = fakeApi();
      api.reopenSession = vi.fn().mockRejectedValue(new ApiError(409, 'boom', 'directory_missing'));
      await render(SessionViewComponent, {
        bindings: [inputBinding('sessionId', () => 's1')],
        providers: [{ provide: FleetApiService, useValue: api }, { provide: FleetEventsService, useValue: fakeEvents([session({ state: 'closed', exitCode: 0, closedAt: CLOSED_AT })]) }],
      });

      await userEvent.click(screen.getByTestId('resume-session'));

      await waitFor(() => expect(screen.getByTestId('lifecycle-banner')).toHaveAttribute('data-variant', 'error'));
      expect(screen.getByTestId('lifecycle-banner')).toHaveTextContent('Resume failed');
      expect(screen.getByTestId('lifecycle-message')).toHaveTextContent("This session's directory no longer exists");
    });

    it.each([
      [-1, 'Resume timed out', 'The session did not come back in time — try again.'],
      [-2, 'Agent could not start', 'The agent could not start — check that the claude CLI is installed'],
    ] as const)('names the failure of a session the daemon closed with resume exit code %i', async (exitCode, title, message) => {
      await render(SessionViewComponent, {
        bindings: [inputBinding('sessionId', () => 's1')],
        providers: [{ provide: FleetApiService, useValue: fakeApi() }, { provide: FleetEventsService, useValue: fakeEvents([session({ state: 'closed', exitCode, closedAt: CLOSED_AT })]) }],
      });

      expect(screen.getByTestId('lifecycle-banner')).toHaveTextContent(title);
      expect(screen.getByTestId('lifecycle-message')).toHaveTextContent(message);
    });

    it('does not call an ordinary non-zero exit a failed resume', async () => {
      await render(SessionViewComponent, {
        bindings: [inputBinding('sessionId', () => 's1')],
        providers: [{ provide: FleetApiService, useValue: fakeApi() }, { provide: FleetEventsService, useValue: fakeEvents([session({ state: 'closed', exitCode: 1, closedAt: CLOSED_AT })]) }],
      });

      expect(screen.getByTestId('lifecycle-banner')).toHaveTextContent('Agent process exited');
      expect(screen.getByTestId('lifecycle-banner')).not.toHaveTextContent(/resume (failed|timed out)/i);
    });

    it('retries the reopen from the closed card after a Resume failed and swaps the strip for the Resuming banner', async () => {
      let resolveRetry: (value: unknown) => void = () => {};
      const api = fakeApi();
      api.reopenSession = vi.fn()
        .mockRejectedValueOnce(new ApiError(500, 'boom', 'launch_failed'))
        .mockImplementationOnce(() => new Promise((resolve) => { resolveRetry = resolve; }));
      await render(SessionViewComponent, {
        bindings: [inputBinding('sessionId', () => 's1')],
        providers: [{ provide: FleetApiService, useValue: api }, { provide: FleetEventsService, useValue: fakeEvents([session({ state: 'closed', exitCode: 0, closedAt: CLOSED_AT })]) }],
      });
      await userEvent.click(screen.getByTestId('resume-session'));
      await waitFor(() => expect(screen.getByTestId('lifecycle-banner')).toHaveTextContent('Resume failed'));

      await userEvent.click(screen.getByTestId('resume-session'));

      expect(api.reopenSession).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('lifecycle-banner')).toHaveTextContent('Resuming…');
      resolveRetry({});
    });

  });

  describe('closed footer call-to-actions', () => {
    it.each([
      ['closed', 0],
      ['closed_error', 1],
    ] as const)('offers "Resume in worktree" and an enabled "Reopen fresh" for a %s session', async (_variant, exitCode) => {
      await render(SessionViewComponent, {
        bindings: [inputBinding('sessionId', () => 's1')],
        providers: [{ provide: FleetApiService, useValue: fakeApi() }, { provide: FleetEventsService, useValue: fakeEvents([session({ state: 'closed', exitCode, worktree: 'quenthira' })]) }],
      });

      expect(screen.getByTestId('resume-session')).toHaveTextContent('Resume in worktree');
      const reopenFresh = screen.getByTestId('reopen-fresh-session');
      expect(reopenFresh).toHaveTextContent('Reopen fresh');
      expect(reopenFresh).toBeEnabled();
    });
  });

  it('shows a not-found message when the session id matches nothing in the snapshot', async () => {
    await render(SessionViewComponent, {
      bindings: [inputBinding('sessionId', () => 'missing')],
      providers: [{ provide: FleetApiService, useValue: fakeApi() }, { provide: FleetEventsService, useValue: fakeEvents([session()]) }],
    });
    expect(screen.getByTestId('session-view-not-found')).toBeTruthy();
  });
});

describe('SessionViewComponent — the closed card while its request is in flight', () => {
  const resume = () => screen.getByTestId('resume-session');
  const reopenFresh = () => screen.getByTestId('reopen-fresh-session');

  async function renderClosed(reopenSession: ReturnType<typeof vi.fn>) {
    const api = { ...fakeApi(), reopenSession };
    await render(SessionViewComponent, {
      bindings: [inputBinding('sessionId', () => 's1')],
      providers: [{ provide: FleetApiService, useValue: api }, { provide: FleetEventsService, useValue: fakeEvents([session({ state: 'closed', exitCode: 0 })]) }],
    });
  }

  async function activate(control: HTMLElement) {
    control.focus();
    await userEvent.keyboard('{Enter}');
  }

  it('keeps the keyboard focus on Resume, shows it unavailable and sends one request however often it is activated', async () => {
    const reopenSession = vi.fn(() => new Promise<never>(() => undefined));
    await renderClosed(reopenSession);

    await activate(resume());
    await waitFor(() => expect(resume()).toHaveAttribute('aria-disabled', 'true'));
    await userEvent.keyboard('{Enter}');

    expect(resume()).toHaveFocus();
    expect(reopenSession).toHaveBeenCalledTimes(1);
  });

  it('keeps Reopen fresh focusable, shows it unavailable and asks nothing while a resume is in flight', async () => {
    await renderClosed(vi.fn(() => new Promise<never>(() => undefined)));
    await activate(resume());
    await waitFor(() => expect(reopenFresh()).toHaveAttribute('aria-disabled', 'true'));

    await activate(reopenFresh());

    expect(reopenFresh()).toHaveFocus();
    expect(screen.queryByTestId('reopen-fresh-confirm')).toBeNull();
  });

  it('keeps announcing a fresh start when Resume is activated while it is in flight', async () => {
    await renderClosed(vi.fn(() => new Promise<never>(() => undefined)));
    await activate(reopenFresh());
    await userEvent.click(screen.getByTestId('reopen-fresh-confirm-accept'));

    await activate(resume());

    expect(screen.getByTestId('lifecycle-banner')).toHaveTextContent('Starting…');
  });

  it('closes the fresh-start question and starts nothing when a resume sent from elsewhere is in flight', async () => {
    const reopenSession = vi.fn(() => new Promise<never>(() => undefined));
    await renderClosed(reopenSession);
    await activate(reopenFresh());
    void TestBed.inject(SessionRequestsService).run({ sessionId: 's1', kind: 'resume', message: 'refused', action: reopenSession });

    await userEvent.click(screen.getByTestId('reopen-fresh-confirm-accept'));

    expect(screen.queryByTestId('reopen-fresh-confirm')).toBeNull();
    expect(screen.getByTestId('lifecycle-banner')).toHaveTextContent('Resuming…');
    expect(reopenFresh()).toHaveFocus();
    expect(reopenSession).toHaveBeenCalledTimes(1);
  });

  it('lets Resume and Reopen fresh be activated again once the request has failed', async () => {
    const reopenSession = vi.fn().mockRejectedValue(new ApiError(500, 'boom'));
    await renderClosed(reopenSession);
    await activate(resume());

    await waitFor(() => expectActionable(resume()));
    expectActionable(reopenFresh());
    await activate(resume());

    expect(reopenSession).toHaveBeenCalledTimes(2);
  });
});

describe('SessionViewComponent permission gate while the connection is down', () => {
  async function renderGate({ isConnectedAtFirst = true } = {}) {
    const api = fakeApi();
    const events = fakeEvents([session({ state: 'waiting_permission' })], [approval()]);
    events.connected.set(isConnectedAtFirst);
    const { fixture } = await render(SessionViewComponent, {
      bindings: [inputBinding('sessionId', () => 's1')],
      providers: [{ provide: FleetApiService, useValue: api }, { provide: FleetEventsService, useValue: events }],
    });
    const setConnected = async (isConnected: boolean) => {
      events.connected.set(isConnected);
      await fixture.whenStable();
    };
    // The clock is faked from the arrival on, so the card stays disarmed for as long as the test looks at it.
    const receive = (approvals: Approval[]) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      events.approvals.set(approvals);
      fixture.detectChanges();
    };
    return { api, events, setConnected, receive };
  }
  afterEach(() => void vi.useRealTimers());
  const terminalInput = () => screen.getByRole('textbox', { name: 'Terminal input' });
  const approve = () => screen.getByRole('button', { name: 'Approve' });

  it('sends nothing on Tab from the terminal then Enter, and lets Approve decide again after reconnecting', async () => {
    const { api, events, setConnected } = await renderGate();
    await setConnected(false);
    terminalInput().focus();

    await userEvent.tab();
    await userEvent.keyboard('{Enter}');

    expect(api.decide).not.toHaveBeenCalled();
    expect(api.sendInput).not.toHaveBeenCalled();
    expect(events.sendInput).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Toggle sidebar' })).toHaveFocus();

    await setConnected(true);
    await userEvent.click(approve());

    expect(api.decide).toHaveBeenCalledTimes(1);
  });

  it.each(['Approve', 'Deny'])('passes the focus from %s to the permission card when the connection drops', async (name) => {
    const { setConnected } = await renderGate();
    screen.getByRole('button', { name }).focus();

    await setConnected(false);

    expect(screen.getByRole('group', { name: 'Permission needed' })).toHaveFocus();
  });

  it('ignores a click on Approve that lands just after the next request arrives', async () => {
    const { api, receive } = await renderGate();

    receive([approval({ id: 'a2' })]);
    approve().click();

    expect(api.decide).not.toHaveBeenCalled();
  });

  it('leaves the focus in the terminal when another request arrives', async () => {
    const { receive } = await renderGate();
    terminalInput().focus();

    receive([approval({ id: 'a2' })]);

    expect(terminalInput()).toHaveFocus();
  });

  it('leaves the focus in the terminal when the connection drops', async () => {
    const { setConnected } = await renderGate();
    terminalInput().focus();

    await setConnected(false);

    expect(terminalInput()).toHaveFocus();
  });

  it('lets Deny decide again after reconnecting', async () => {
    const { api, setConnected } = await renderGate();
    await setConnected(false);

    await setConnected(true);
    await userEvent.click(screen.getByRole('button', { name: 'Deny' }));

    expect(api.decide).toHaveBeenCalledWith('a1', 'deny');
  });

  it('shows Approve and Deny disabled on a card that appears during an outage, and again at the next one', async () => {
    const { setConnected } = await renderGate({ isConnectedAtFirst: false });
    const deny = () => screen.getByRole('button', { name: 'Deny' });
    expect(approve()).toBeDisabled();
    expect(deny()).toBeDisabled();

    await setConnected(true);
    await setConnected(false);

    expect(approve()).toBeDisabled();
    expect(deny()).toBeDisabled();
  });

  it('passes the focus to the permission card when the connection drops while a decision is in flight', async () => {
    const { api, setConnected } = await renderGate();
    api.decide.mockReturnValue(new Promise(() => undefined));
    await userEvent.click(approve());

    await setConnected(false);

    expect(screen.getByRole('group', { name: 'Permission needed' })).toHaveFocus();
  });
});

describe('SessionViewComponent with several permission requests', () => {
  const first = approval({ id: 'a1', toolInput: { command: 'first-command' } });
  const second = approval({ id: 'a2', toolInput: { command: 'second-command' } });

  async function renderGate(approvals: Approval[]) {
    const api = fakeApi();
    const events = fakeEvents([session({ state: 'waiting_permission' })], approvals);
    const { fixture } = await render(SessionViewComponent, {
      bindings: [inputBinding('sessionId', () => 's1')],
      providers: [{ provide: FleetApiService, useValue: api }, { provide: FleetEventsService, useValue: events }],
    });
    /** What the daemon sends once a request is answered: the request leaves and the session generates again. */
    const answerOnDaemon = (remaining: Approval[]) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      events.approvals.set(remaining);
      events.sessions.set([session({ state: 'generating' })]);
      fixture.detectChanges();
    };
    return { api, events, fixture, answerOnDaemon };
  }
  afterEach(() => void vi.useRealTimers());
  const card = () => screen.queryByTestId('permission-gate-card');
  const approve = () => screen.getByRole('button', { name: 'Approve' });

  it('shows the second request after the first is approved, disarmed like a replacement', async () => {
    const { api, fixture, answerOnDaemon } = await renderGate([first, second]);
    expect(card()).toHaveTextContent('first-command');
    await userEvent.click(approve());

    answerOnDaemon([second]);
    expect(card()).toHaveTextContent('second-command');
    approve().click();

    expect(api.decide).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(500);
    fixture.detectChanges();
    approve().click();
    expect(api.decide).toHaveBeenLastCalledWith('a2', 'allow');
  });

  it('removes the card of a request that no longer waits and says it is already resolved', async () => {
    const { api } = await renderGate([first]);
    api.decide.mockRejectedValue(new ApiError(409, 'POST → 409', 'already_resolved'));

    await userEvent.click(approve());

    await waitFor(() => expect(card()).toBeNull());
    expect(screen.getByRole('status', { name: 'Permission request' })).toHaveTextContent('Already resolved — no action taken.');
    expect(api.decide).toHaveBeenCalledTimes(1);
  });

  it('keeps the next request of the session when the one decided is already resolved, disarmed and then decidable', async () => {
    const { api, fixture } = await renderGate([first, second]);
    api.decide.mockRejectedValueOnce(new ApiError(409, 'POST → 409', 'already_resolved'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    approve().click();
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();

    expect(card()).toHaveTextContent('second-command');
    approve().click();
    expect(api.decide.mock.calls).toEqual([['a1', 'allow']]);
    await vi.advanceTimersByTimeAsync(500);
    fixture.detectChanges();
    approve().click();
    expect(api.decide.mock.calls).toEqual([['a1', 'allow'], ['a2', 'allow']]);
  });

  async function renderOneOfTwoSessions(approvals: Approval[]) {
    const api = fakeApi();
    const shownSessionId = signal('s1');
    const events = fakeEvents([session({ id: 's1' }), session({ id: 's2' })], approvals);
    const { fixture } = await render(SessionViewComponent, {
      bindings: [inputBinding('sessionId', shownSessionId)],
      providers: [{ provide: FleetApiService, useValue: api }, { provide: FleetEventsService, useValue: events }],
    });
    const show = (sessionId: string) => {
      shownSessionId.set(sessionId);
      fixture.detectChanges();
    };
    return { api, show };
  }
  const requestOfOtherSession = approval({ id: 'b1', sessionId: 's2', toolInput: { command: 'other-session-command' } });

  it('shows no card for a request pending on another session', async () => {
    await renderOneOfTwoSessions([requestOfOtherSession]);

    expect(card()).toBeNull();
  });

  it('disarms the card when the session shown changes', async () => {
    const { api, show } = await renderOneOfTwoSessions([first, requestOfOtherSession]);
    expect(card()).toHaveTextContent('first-command');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    show('s2');

    expect(card()).toHaveTextContent('other-session-command');
    approve().click();
    expect(api.decide).not.toHaveBeenCalled();
  });
});
