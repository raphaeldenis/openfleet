import { render, screen, waitFor } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { Component, computed, inject, signal } from '@angular/core';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { MANAGER_ROLE, type Session } from '@openfleet/shared';
import { ManagerDashboardComponent } from '../managers/manager-dashboard.component';
import { ApiError, FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { connectFakeDaemon, withoutRealTerminal } from '../testing/session-view.testing';
import { SessionDetailsComponent } from './session-details.component';
import { SessionViewComponent } from './session-view.component';

const closedManager = {
  id: 's1', name: 'Lead', emoji: '🧭', role: MANAGER_ROLE, directory: '/repo', model: 'claude-sonnet-5', harness: 'claude-cli',
  state: 'closed', stateSince: 't', permissionMode: 'manual', createdAt: 't', closedAt: 't', exitCode: 0,
} as Session;

const managerWithLostConversation = { ...closedManager, exitCode: 1, closeReason: 'conversation_not_found' } as Session;

const neverAnswers = () => new Promise<never>(() => undefined);
const refusedWith = (code: string) => vi.fn().mockRejectedValue(new ApiError(409, 'boom', code));

/** The three places one closed manager is resumed from, each of which the user can leave and come back to. */
@Component({
  imports: [ManagerDashboardComponent, SessionViewComponent, SessionDetailsComponent],
  template: `
    <of-manager-dashboard />
    @if (isSessionViewShown()) { <of-session-view sessionId="s1" /> }
    @if (session(); as shown) { <of-session-details [session]="shown" /> }
  `,
})
class ResumeSurfaces {
  private readonly events = inject(FleetEventsService);
  readonly isSessionViewShown = signal(true);
  readonly session = computed(() => this.events.sessions().find(({ id }) => id === 's1'));
}

async function renderResumeSurfaces(reopenSession = vi.fn().mockImplementation(neverAnswers), shownManager: Session = closedManager) {
  const api = {
    reopenSession,
    listProjects: () => Promise.resolve({ items: [] }),
    getManagerGovernance: () => Promise.resolve({ resourceGrants: [], pending: [], queued: [], denied: [], history: [], governanceEvictedDenials: 0 }),
    getManagerProfile: neverAnswers,
  };
  const { fixture } = await render(ResumeSurfaces, {
    providers: [
      provideRouter([]),
      { provide: ActivatedRoute, useValue: { paramMap: of(convertToParamMap({ id: 's1' })) } },
      { provide: FleetApiService, useValue: api },
    ],
    ...withoutRealTerminal,
  });
  const daemon = await connectFakeDaemon(fixture);
  const otherSession = { ...closedManager, id: 's2', name: 'Quenthira', role: undefined, state: 'idle', closedAt: undefined } as Session;
  await daemon.send({ type: 'snapshot', sessions: [shownManager, otherSession], approvals: [], managers: [] });
  const showSessionView = async (isShown: boolean) => {
    fixture.componentInstance.isSessionViewShown.set(isShown);
    await fixture.whenStable();
  };
  return { daemon, showSessionView, reopenSession };
}

const banner = () => screen.getByTestId('lifecycle-banner');
const dashboardButton = (mode: 'reopen' | 'resume') => screen.getByTestId(`manager-dashboard-${mode}`);
const panelResume = () => screen.getByTestId('session-details-resume');

async function startFreshFromTheSessionView() {
  await userEvent.click(screen.getByTestId('reopen-fresh-session'));
  await userEvent.click(screen.getByTestId('reopen-fresh-confirm-accept'));
}

describe('one closed manager resumed from several places', () => {
  it.each([
    { mode: 'reopen' as const, title: 'Reopen failed', message: 'This manager\'s directory no longer exists — there is nothing to reopen into.' },
    { mode: 'resume' as const, title: 'Resume failed', message: 'This manager\'s directory no longer exists — nothing to resume into.' },
  ])('shows "$title" on the session view when the dashboard $mode is refused', async ({ mode, title, message }) => {
    await renderResumeSurfaces(refusedWith('directory_missing'));

    await userEvent.click(dashboardButton(mode));

    await waitFor(() => expect(screen.getByTestId('lifecycle-title')).toHaveTextContent(title));
    expect(screen.getByTestId('lifecycle-message')).toHaveTextContent(message);
  });

  it('titles a refused resume "Resume failed" after a refused reopen', async () => {
    await renderResumeSurfaces(refusedWith('directory_missing'));
    await userEvent.click(dashboardButton('reopen'));
    await waitFor(() => expect(screen.getByTestId('lifecycle-title')).toHaveTextContent('Reopen failed'));

    await userEvent.click(dashboardButton('resume'));

    await waitFor(() => expect(screen.getByTestId('lifecycle-title')).toHaveTextContent('Resume failed'));
  });

  it('shows on the dashboard the refusal of a resume asked from the panel', async () => {
    await renderResumeSurfaces(refusedWith('directory_missing'));

    await userEvent.click(panelResume());

    await waitFor(() => expect(screen.getByTestId('manager-dashboard-reopen-error')).toHaveTextContent('directory no longer exists'));
  });

  it('still says "Conversation not found", and offers no resume, after the dashboard resume of a lost conversation is refused', async () => {
    await renderResumeSurfaces(refusedWith('directory_missing'), managerWithLostConversation);

    await userEvent.click(dashboardButton('resume'));

    await waitFor(() => expect(screen.getByTestId('manager-dashboard-reopen-error')).toBeInTheDocument());
    expect(banner()).toHaveTextContent('Conversation not found');
    expect(screen.queryByTestId('session-details-resume')).toBeNull();
  });

  it('answers a refused reopen of a lost conversation with "Reopen failed", and still offers no resume', async () => {
    await renderResumeSurfaces(refusedWith('directory_missing'), managerWithLostConversation);

    await userEvent.click(dashboardButton('reopen'));

    await waitFor(() => expect(banner()).toHaveTextContent('Reopen failed'));
    expect(screen.queryByTestId('resume-session')).toBeNull();
    expect(screen.queryByTestId('session-details-resume')).toBeNull();
  });

  it('keeps the verb of the Resume button when the daemon gives no reason for refusing it', async () => {
    await renderResumeSurfaces(vi.fn().mockRejectedValue(new ApiError(500, 'boom')));

    await userEvent.click(dashboardButton('resume'));

    await waitFor(() => expect(screen.getByTestId('lifecycle-message')).toHaveTextContent('Could not resume the manager — try again.'));
    expect(screen.getByTestId('lifecycle-title')).toHaveTextContent('Resume failed');
  });

  it('sends one request when the manager is resumed from the dashboard and then from its panel', async () => {
    const { reopenSession } = await renderResumeSurfaces();

    await userEvent.click(dashboardButton('resume'));
    await userEvent.click(panelResume());

    expect(panelResume()).toHaveAttribute('aria-disabled', 'true');
    expect(reopenSession).toHaveBeenCalledTimes(1);
  });

  it('says "Starting…" on the session view for a fresh reopen asked from the dashboard, until the session is up', async () => {
    const { daemon } = await renderResumeSurfaces();

    await userEvent.click(dashboardButton('reopen'));
    expect(banner()).toHaveTextContent('Starting…');
    await daemon.send({ type: 'session.reopened', sessionId: 's1' });

    expect(banner()).toHaveTextContent('Starting…');
  });

  it('still says "Starting…" when another session changes before the fresh start is under way', async () => {
    const { daemon } = await renderResumeSurfaces();
    await startFreshFromTheSessionView();

    await daemon.send({ type: 'session.state', sessionId: 's2', state: 'generating', stateSince: 't2' });
    await daemon.send({ type: 'session.reopened', sessionId: 's1' });

    expect(banner()).toHaveTextContent('Starting…');
  });

  it('says "Resuming…" on the session view for a plain resume asked from the dashboard', async () => {
    await renderResumeSurfaces();

    await userEvent.click(dashboardButton('resume'));

    expect(banner()).toHaveTextContent('Resuming…');
  });

  it('still says "Starting…" when the user leaves the session view and comes back during the fresh start', async () => {
    const { daemon, showSessionView } = await renderResumeSurfaces();
    await startFreshFromTheSessionView();
    await showSessionView(false);
    await daemon.send({ type: 'session.reopened', sessionId: 's1' });

    await showSessionView(true);

    expect(banner()).toHaveTextContent('Starting…');
  });

  it('forgets a fresh start that came up and closed while the session view was left', async () => {
    const { daemon, showSessionView } = await renderResumeSurfaces();
    await startFreshFromTheSessionView();
    await showSessionView(false);
    await daemon.send({ type: 'session.reopened', sessionId: 's1' });
    await daemon.send({ type: 'session.closed', sessionId: 's1', exitCode: 1 });
    await showSessionView(true);

    await daemon.send({ type: 'session.reopened', sessionId: 's1' });

    expect(banner()).toHaveTextContent('Resuming…');
  });

  it('says "Resuming…" for a plain resume that follows a fresh start the session never reported', async () => {
    const reopenSession = vi.fn().mockResolvedValueOnce({}).mockImplementation(neverAnswers);
    await renderResumeSurfaces(reopenSession);
    await startFreshFromTheSessionView();

    await userEvent.click(panelResume());

    expect(banner()).toHaveTextContent('Resuming…');
  });
});
