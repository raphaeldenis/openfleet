import { fireEvent, render, screen } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { inputBinding, signal } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';
import type { Session } from '@openfleet/shared';
import { SessionViewComponent } from './session-view.component';
import { SessionTabComponent } from './session-tab.component';
import { ApiError, FleetApiService } from '../core/fleet-api.service';
import { connectFakeDaemon, deferred, dropFocusAsABrowserDoes, settleRequests, withoutRealTerminal } from '../testing/session-view.testing';

function sessionNamed(id: string, state: Session['state']): Session {
  return {
    id, name: id, emoji: '⛏️', directory: '/repo', model: 'claude-sonnet-5',
    harness: 'claude-cli', state, stateSince: 't', permissionMode: 'manual', createdAt: 't',
  } as Session;
}

async function renderTwoSessions({ otherState, reopenSession }: { otherState: Session['state']; reopenSession: () => Promise<unknown> }) {
  const shownSessionId = signal('first');
  const { fixture } = await render(SessionViewComponent, {
    bindings: [inputBinding('sessionId', shownSessionId)],
    providers: [{ provide: FleetApiService, useValue: { reopenSession } }],
    ...withoutRealTerminal,
  });
  const daemon = await connectFakeDaemon(fixture);
  await daemon.send({ type: 'snapshot', sessions: [sessionNamed('first', 'closed'), sessionNamed('other', otherState)], approvals: [], managers: [] });
  const show = async (sessionId: string) => {
    shownSessionId.set(sessionId);
    await fixture.whenStable();
  };
  return { daemon, fixture, show };
}

async function resumeByKeyboard() {
  screen.getByRole('button', { name: '↻ Resume' }).focus();
  await userEvent.keyboard('{Enter}');
}

const terminalArea = () => screen.getByRole('group', { name: 'Terminal' });

/** The right panel's Session tab alone, as any screen shows it for a closed session. */
async function renderDetailsPanel({ reopenSession }: { reopenSession: () => Promise<unknown> }) {
  const { fixture } = await render(SessionTabComponent, {
    bindings: [inputBinding('sessionId', signal('first'))],
    providers: [{ provide: FleetApiService, useValue: { reopenSession } }],
  });
  const daemon = await connectFakeDaemon(fixture);
  await daemon.send({ type: 'snapshot', sessions: [sessionNamed('first', 'closed')], approvals: [], managers: [] });
  return { fixture };
}

const RESUME_PLACES = {
  'the closed card': {
    renderClosed: (reopenSession: () => Promise<unknown>) => renderTwoSessions({ otherState: 'idle', reopenSession }),
    resumeButton: () => screen.getByTestId('resume-session'),
  },
  'the details panel': {
    renderClosed: (reopenSession: () => Promise<unknown>) => renderDetailsPanel({ reopenSession }),
    resumeButton: () => screen.getByTestId('session-details-resume'),
  },
};

describe.each(Object.entries(RESUME_PLACES))('the focus after a refused resume from %s', (_place, { renderClosed, resumeButton }) => {
  async function refuseAfter(press: () => Promise<void>) {
    const request = deferred();
    const { fixture } = await renderClosed(() => request.promise);
    await press();
    request.reject(new ApiError(409, 'boom', 'directory_missing'));
    await settleRequests(fixture);
  }

  const pressByKeyboard = async () => {
    resumeButton().focus();
    await userEvent.keyboard('{Enter}');
    dropFocusAsABrowserDoes();
  };

  it('goes back to the button for a keyboard user', async () => {
    await refuseAfter(pressByKeyboard);

    expect(document.activeElement).toBe(resumeButton());
  });

  it('does not move for a mouse user', async () => {
    await refuseAfter(async () => {
      await userEvent.click(resumeButton());
      dropFocusAsABrowserDoes();
    });

    expect(document.activeElement).toBe(document.body);
  });

  it.each([
    ['clicks elsewhere', () => userEvent.click(document.body)],
    ['turns the wheel', async () => void fireEvent.wheel(document.body)],
  ])('does not move once a keyboard user %s during the request', async (_gesture, gesture) => {
    await refuseAfter(async () => {
      await pressByKeyboard();
      await gesture();
    });

    expect(document.activeElement).toBe(document.body);
  });
});

describe('the focus when a session is resumed', () => {
  it('goes to the terminal area on a closed session shown after another closed one', async () => {
    // Arrange
    const { daemon, fixture, show } = await renderTwoSessions({ otherState: 'closed', reopenSession: vi.fn().mockResolvedValue({}) });
    await show('other');
    await resumeByKeyboard();

    // Act
    await daemon.send({ type: 'session.reopened', sessionId: 'other' });
    await settleRequests(fixture);

    // Assert
    expect(document.activeElement).toBe(terminalArea());
  });

  it.each([
    ['succeeds', (request: ReturnType<typeof deferred>) => request.resolve({})],
    ['is refused', (request: ReturnType<typeof deferred>) => request.reject(new ApiError(409, 'boom', 'directory_missing'))],
  ])('stays where it is when the resume of a session no longer shown %s', async (_outcome, settle) => {
    // Arrange
    const request = deferred();
    const { daemon, fixture, show } = await renderTwoSessions({ otherState: 'idle', reopenSession: () => request.promise });
    await resumeByKeyboard();
    await show('other');
    (document.activeElement as HTMLElement).blur();

    // Act
    settle(request);
    await daemon.send({ type: 'session.reopened', sessionId: 'first' });
    await settleRequests(fixture);

    // Assert
    expect(document.activeElement).toBe(document.body);
  });
});
