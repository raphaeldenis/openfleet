import { provideRouter } from '@angular/router';
import { render, screen, within } from '@testing-library/angular/zoneless';
import type { Session, WorkingState } from '@openfleet/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { sessionOf, stateOf } from '../working-state/working-state-fixtures';
import { connectToScriptedDaemon } from './governance-events-harness';
import { InboxComponent } from './inbox.component';

const FREE_TEXT_LABEL = 'Free text: no decision fields';

const manager = sessionOf({ id: 'm1', name: 'Lloyd', role: 'manager', projectId: 'p1' });
const child = sessionOf({ id: 'c1', name: 'Noa', parentId: 'm1', projectId: 'p1' });

async function renderInbox(sessions: Session[], workingStates: WorkingState[]) {
  const daemon = await connectToScriptedDaemon({ sessions, workingStates });
  await render(InboxComponent, { providers: [provideRouter([]), { provide: FleetApiService, useValue: { decide: vi.fn() } }, { provide: FleetEventsService, useValue: daemon.events }] });
}

afterEach(() => {
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

describe('InboxComponent question cards', () => {
  it.each([
    ['a question of a manager', manager, stateOf({ sessionId: 'm1', questionsForHuman: ['Which helper?'] })],
    ['a question of a child', child, stateOf({ sessionId: 'c1', questionsForHuman: ['Which helper?'] })],
    ['a blocker', child, stateOf({ sessionId: 'c1', blockers: ['The port is taken'] })],
    ['a line of an unknown escalation', manager, stateOf({ sessionId: 'm1', questionsForHuman: ['[esc:gone] Which helper?'] })],
  ])('labels %s as free text without decision fields', async (_label, session, state) => {
    await renderInbox([session], [state]);

    expect(within(screen.getByTestId('inbox-attention-card')).getByText(FREE_TEXT_LABEL)).toBeVisible();
  });
});
