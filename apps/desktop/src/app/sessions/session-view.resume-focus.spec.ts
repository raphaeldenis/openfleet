import { render, screen } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { inputBinding, signal } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';
import type { Session } from '@openfleet/shared';
import { SessionViewComponent } from './session-view.component';
import { ApiError, FleetApiService } from '../core/fleet-api.service';
import { connectFakeDaemon, deferred, settleRequests, withoutRealTerminal } from '../testing/session-view.testing';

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
