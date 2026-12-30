import { render, screen } from '@testing-library/angular/zoneless';
import { Component, inputBinding, signal } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@openfleet/shared';
import { StateChipComponent } from './state-chip.component';
import { OverdueChipComponent } from '../working-state/overdue-chip.component';
import { PermissionGateCardComponent } from '../sessions/permission-gate-card.component';
import { FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { fakeWorkingStateEvents } from '../testing/working-state-events.testing';
import { sessionOf, stateOf } from '../working-state/working-state-fixtures';

const START = new Date('2026-01-01T00:00:00.000Z');

@Component({
  selector: 'of-clock-host',
  imports: [StateChipComponent],
  template: `@for (since of sinces(); track $index) {<of-state-chip state="idle" [since]="since" />}`,
})
class ChipsHostComponent {
  readonly sinces = signal<(string | undefined)[]>([]);
}

@Component({
  selector: 'of-mixed-host',
  imports: [StateChipComponent, OverdueChipComponent, PermissionGateCardComponent],
  template: `
    <of-state-chip state="idle" since="2026-01-01T00:00:00.000Z" />
    <of-overdue-chip [session]="session" />
    <of-permission-gate-card [approval]="approval" />
  `,
})
class MixedHostComponent {
  readonly session: Session = sessionOf();
  readonly approval = { id: 'a1', sessionId: 's1', toolName: 'Bash', toolInput: {}, status: 'pending' as const, createdAt: START.toISOString() };
}

const elapsedTexts = () => screen.queryAllByTestId('state-chip-elapsed').map((element) => element.textContent);

describe('shared clock', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(START);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const renderChips = async (sinces: (string | undefined)[]) => {
    const view = await render(ChipsHostComponent);
    const show = async (next: (string | undefined)[]) => {
      view.fixture.componentInstance.sinces.set(next);
      await view.fixture.whenStable();
    };
    const elapse = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      await view.fixture.whenStable();
    };
    await show(sinces);
    return { show, elapse };
  };

  it('runs one interval for many chips, and each duration ticks every second', async () => {
    const { elapse } = await renderChips([START.toISOString(), '2025-12-31T23:59:00.000Z', '2025-12-31T23:00:00.000Z']);
    expect(vi.getTimerCount()).toBe(1);
    expect(elapsedTexts()).toEqual(['0:00', '1:00', '1:00:00']);

    await elapse(1000);
    expect(elapsedTexts()).toEqual(['0:01', '1:01', '1:00:01']);
    await elapse(2000);
    expect(elapsedTexts()).toEqual(['0:03', '1:03', '1:00:03']);
  });

  it('runs no interval while no chip shows a duration', async () => {
    await renderChips([undefined, undefined]);

    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops when the last duration leaves the screen and starts again, up to date, for the next one', async () => {
    const { show, elapse } = await renderChips([START.toISOString()]);

    await show([]);
    expect(vi.getTimerCount()).toBe(0);

    await elapse(0);
    vi.setSystemTime(new Date(START.getTime() + 90_000));
    await show([START.toISOString()]);

    expect(vi.getTimerCount()).toBe(1);
    expect(elapsedTexts()).toEqual(['1:30']);
  });

  it('gives a chip added between two ticks the current duration, not the one of the last tick', async () => {
    const { show, elapse } = await renderChips([START.toISOString()]);

    await elapse(1600);
    await show([START.toISOString(), START.toISOString()]);

    expect(elapsedTexts()[1]).toBe('0:02');
    expect(vi.getTimerCount()).toBe(1);
  });

  it('runs one interval for a chip, an overdue chip and a permission card together', async () => {
    const state = stateOf({ sessionId: sessionOf().id, updatedAt: START.toISOString() });
    const { fixture } = await render(MixedHostComponent, {
      providers: [
        { provide: FleetApiService, useValue: {} },
        { provide: FleetEventsService, useValue: fakeWorkingStateEvents({ states: [state], maxAgeMinutes: 1 }) },
      ],
    });
    expect(vi.getTimerCount()).toBe(1);
    expect(screen.queryByTestId('overdue-chip')).toBeNull();

    await vi.advanceTimersByTimeAsync(61_000);
    await fixture.whenStable();

    expect(screen.getByTestId('state-chip-elapsed')).toHaveTextContent('1:01');
    expect(screen.getByTestId('overdue-chip')).toBeTruthy();
    expect(screen.getByTestId('permission-gate-card')).toHaveTextContent('waiting 1');
  });

  it('measures the size of an unchanged state once, however many seconds pass', async () => {
    const state = stateOf({ sessionId: sessionOf().id, updatedAt: START.toISOString(), plan: ['x'.repeat(100)] });
    const shownSession = sessionOf();
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    const { fixture } = await render(OverdueChipComponent, {
      bindings: [inputBinding('session', () => shownSession)],
      providers: [{ provide: FleetEventsService, useValue: fakeWorkingStateEvents({ states: [state], maxBytes: 50 }) }],
    });

    await vi.advanceTimersByTimeAsync(5000);
    await fixture.whenStable();

    expect(screen.getByTestId('overdue-chip')).toHaveAttribute('data-reason', 'oversize');
    expect(encode).toHaveBeenCalledTimes(1);
  });
});
