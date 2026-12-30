import { signal } from '@angular/core';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { render, screen } from '@testing-library/angular/zoneless';
import { EMPTY, of } from 'rxjs';
import { describe, expect, it } from 'vitest';
import { FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { wordsColourOf } from '../design/painted-colours.spec-support';
import { ManagerDashboardComponent } from './manager-dashboard.component';

const emptyGovernance = { resourceGrants: [], pending: [], queued: [], denied: [], history: [], governanceEvictedDenials: 0 };
const session = { id: 'm1', name: 'Lead', emoji: '🧭', role: 'manager', state: 'idle', harness: 'claude-cli' };
const pausedManager = { sessionId: 'm1', pulseSeconds: 1800, pulseEnabled: false, childrenCap: 2, missionText: 'x', childrenCount: 0 };

const events = {
  sessions: signal([session]), approvals: signal([]), proposals: signal([]), escalations: signal([]),
  knownEscalationIds: signal(new Set<string>()), queuedCountOf: () => 0, reconnectCount: signal(0), lawChanges: EMPTY,
  managers: signal([pausedManager]), snapshotReceived: signal(true), deliveredMessageIds: signal(new Set<string>()), workingStates: signal(new Map()),
  workingStatesReported: signal(false), workingStateMaxAgeMinutes: signal(30), workingStateMaxBytes: signal(6144),
};

describe('the paused wake line of a manager', () => {
  it('is written in the foreground colour behind a hidden glyph in the waiting colour', async () => {
    await render(ManagerDashboardComponent, {
      providers: [
        provideRouter([]),
        { provide: ActivatedRoute, useValue: { paramMap: of(convertToParamMap({ id: 'm1' })) } },
        { provide: FleetEventsService, useValue: events },
        { provide: FleetApiService, useValue: { getManagerGovernance: () => Promise.resolve(emptyGovernance) } },
      ],
    });

    const line = screen.getByTestId('manager-dashboard-wake');
    const glyph = line.previousElementSibling;

    expect(wordsColourOf(line)).toBe('var(--fg)');
    expect(glyph).toHaveAttribute('aria-hidden', 'true');
    expect(wordsColourOf(glyph!)).toBe('var(--state-waiting-permission)');
  });
});
