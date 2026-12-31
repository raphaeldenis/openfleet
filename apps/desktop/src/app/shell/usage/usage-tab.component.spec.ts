import { ApplicationRef, Component, signal, type Signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import type { Session } from '@openfleet/shared';
import { render, screen, waitFor } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { FleetApiService } from '../../core/fleet-api.service';
import { FleetEventsService } from '../../core/fleet-events.service';
import type { UsageDailyRow } from '../../core/usage-daily-parser';
import { InboxNeedingYou } from '../../inbox/inbox-needing-you';
import { fakeFleetEvents } from '../../testing/fleet-events.testing';
import { expectActionable } from '../../../testing/busy-control.testing';
import { usageRowOf } from '../../../testing/usage-row.testing';
import { UsageTabComponent } from './usage-tab.component';

@Component({ selector: 'test-stub', template: '' })
class StubPageComponent {}

const bucket = (overrides: Partial<UsageDailyRow> = {}): UsageDailyRow =>
  usageRowOf({ dayUtc: new Date().toISOString().slice(0, 10), inputTokens: 1_200, outputTokens: 300, cacheReadInputTokens: 9_000, cacheCreationInputTokens: 500, costUsd: 0.42, ...overrides });

interface DayRange { fromDayUtc: string; toDayUtc: string }

const flush = () => new Promise((resolve) => setTimeout(resolve));

const session = (id: string, state: Session['state'])=> ({ id, state }) as Session;

const pendingRead = () => {
  let resolve!: (rows: UsageDailyRow[]) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<UsageDailyRow[]>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
};

/** Answers the first read with the first rows, the next with the next, and repeats the last. */
const answersInTurn = (...answers: UsageDailyRow[][]) => {
  let reads = 0;
  return () => Promise.resolve(answers[Math.min(reads++, answers.length - 1)]!);
};

interface RenderOptions {
  itemsNeedingYou?: number;
  connected?: boolean;
  snapshotReceived?: boolean;
  sessions?: Signal<Session[]>;
  reconnectCount?: Signal<number>;
  getDailyUsage?: (range: DayRange) => Promise<UsageDailyRow[]>;
}

async function renderUsageTab({ itemsNeedingYou = 0, connected = true, snapshotReceived = true, sessions = signal<Session[]>([]), reconnectCount = signal(0), getDailyUsage =(_range: DayRange) => Promise.resolve([] as UsageDailyRow[]) }: RenderOptions = {}) {
  const api = { getDailyUsage: vi.fn(getDailyUsage) };
  await render(UsageTabComponent, {
    providers: [
      provideRouter([{ path: 'inbox', component: StubPageComponent }, { path: 'usage', component: StubPageComponent }]),
      { provide: FleetApiService, useValue: api },
      { provide: InboxNeedingYou, useValue: { count: signal(itemsNeedingYou) } },
      { provide: FleetEventsService, useValue: fakeFleetEvents({ connected: signal(connected), snapshotReceived: signal(snapshotReceived), sessions, reconnectCount }) },
    ],
  });
  return api;
}

describe('UsageTabComponent', () => {
  describe('the Bridge', () => {
    it('says how many items need the human across all managers, and leads to the Inbox', async () => {
      await renderUsageTab({ itemsNeedingYou: 3 });

      const bridge = screen.getByRole('link', { name: /The Bridge/ });
      expect(bridge).toHaveTextContent('All managers · 3 items need you');
      await userEvent.click(bridge);
      expect(TestBed.inject(Router).url).toBe('/inbox');
    });

    it('uses the singular for one item', async () => {
      await renderUsageTab({ itemsNeedingYou: 1 });

      expect(screen.getByRole('link', { name: /The Bridge/ })).toHaveTextContent('All managers · 1 item needs you');
    });

    it('does not claim that nothing needs the human before the first snapshot of the daemon arrived', async () => {
      await renderUsageTab({ itemsNeedingYou: 0, connected: true, snapshotReceived: false });

      const bridge = screen.getByRole('link', { name: /The Bridge/ });
      expect(bridge).toHaveTextContent('All managers · Checking…');
      expect(bridge).not.toHaveTextContent('Nothing needs you');
    });

    it('does not claim that nothing needs the human, nor give a count, while the daemon is unreachable', async () => {
      await renderUsageTab({ itemsNeedingYou: 3, connected: false, snapshotReceived: true });

      const bridge = screen.getByRole('link', { name: /The Bridge/ });
      expect(bridge).toHaveTextContent('All managers · Offline');
      expect(bridge).not.toHaveTextContent('Nothing needs you');
      expect(bridge).not.toHaveTextContent('3');
    });

    it('says nothing needs the human when the count is zero, and still leads to the Inbox', async () => {
      await renderUsageTab({ itemsNeedingYou: 0 });

      const bridge = screen.getByRole('link', { name: /The Bridge/ });
      expect(bridge).toHaveTextContent('All managers · Nothing needs you');
      await userEvent.click(bridge);
      expect(TestBed.inject(Router).url).toBe('/inbox');
    });
  });

  describe('the ledger states', () => {
    it('shows a loading state until the daemon answers, with the Bridge already there', async () => {
      await renderUsageTab({ getDailyUsage: () => new Promise(() => undefined) });

      expect(screen.getByRole('status', { name: 'Loading usage' })).toBeInTheDocument();
      expect(screen.getByRole('link', { name: /The Bridge/ })).toBeInTheDocument();
    });

    it('explains that ingestion is off by default when the ledger holds no row', async () => {
      await renderUsageTab({ getDailyUsage: () => Promise.resolve([]) });

      const empty = await screen.findByTestId('usage-tab-empty');
      expect(empty).toHaveTextContent('No usage yet');
      expect(empty).toHaveTextContent('OPENFLEET_USAGE_INGESTION=1');
    });

    it('tells the user usage is unavailable and reads again on Try again', async () => {
      let attempts = 0;
      const api = await renderUsageTab({ getDailyUsage: () => (++attempts === 1 ? Promise.reject(new Error('boom')) : Promise.resolve([bucket()])) });
      expect(await screen.findByRole('alert')).toHaveTextContent('Usage unavailable');

      await userEvent.click(screen.getByRole('button', { name: 'Try again' }));

      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
      expect(api.getDailyUsage).toHaveBeenCalledTimes(2);
    });

    it('shows the loading state while Try again reads', async () => {
      let reads = 0;
      await renderUsageTab({ getDailyUsage: () => (++reads === 1 ? Promise.reject(new Error('boom')) : pendingRead().promise) });

      await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));

      expect(await screen.findByRole('status', { name: 'Loading usage' })).toBeInTheDocument();
      expect(screen.queryByRole('alert')).toBeNull();
    });

    const retryByKeyboard = async (retry: Promise<UsageDailyRow[]>) => {
      let reads = 0;
      const api = await renderUsageTab({ getDailyUsage: () => (++reads === 1 ? Promise.reject(new Error('boom')) : retry) });
      const tryAgain = await screen.findByRole('button', { name: 'Try again' });
      tryAgain.focus();
      await userEvent.keyboard('{Enter}');
      return { api, tryAgain };
    };

    it('keeps the focus on a busy Try again while it reads, and reads once however often it is pressed', async () => {
      const { api, tryAgain } = await retryByKeyboard(pendingRead().promise);

      await userEvent.keyboard('{Enter}');

      expect(await screen.findByRole('status', { name: 'Loading usage' })).toBeInTheDocument();
      expect(tryAgain).toHaveFocus();
      expect(tryAgain).toHaveAttribute('aria-disabled', 'true');
      expect(api.getDailyUsage).toHaveBeenCalledTimes(2);
    });

    it('keeps the focus on Try again, ready to press, when it fails again', async () => {
      const retry = pendingRead();
      const { tryAgain } = await retryByKeyboard(retry.promise);

      retry.reject(new Error('boom'));

      expect(await screen.findByRole('alert')).toHaveTextContent('Usage unavailable');
      expect(tryAgain).toHaveFocus();
      expectActionable(tryAgain);
    });

    it('passes the focus to the Usage region when Try again succeeds', async () => {
      const retry = pendingRead();
      await retryByKeyboard(retry.promise);

      retry.resolve([bucket()]);

      await screen.findByTestId('usage-tab-week-total');
      await waitFor(() => expect(screen.getByRole('region', { name: 'Usage' })).toHaveFocus());
      expect(screen.getByRole('region', { name: 'Usage' })).toHaveClass('of-focus-ring');
    });

    it('asks the daemon for the last seven UTC days', async () => {
      const api = await renderUsageTab();
      await screen.findByTestId('usage-tab-empty');

      const { fromDayUtc, toDayUtc } = api.getDailyUsage.mock.calls[0]![0];
      expect((Date.parse(toDayUtc) - Date.parse(fromDayUtc)) / 86_400_000).toBe(6);
    });
  });

  describe('while the tab stays shown', () => {
    it('reads the ledger again when the user changes page', async () => {
      const api = await renderUsageTab({ getDailyUsage: answersInTurn([bucket({ inputTokens: 100, outputTokens: 0 })], [bucket({ inputTokens: 700, outputTokens: 0 })]) });
      expect(await screen.findByTestId('usage-tab-week-total')).toHaveTextContent('100');

      await TestBed.inject(Router).navigateByUrl('/inbox');

      await waitFor(() => expect(screen.getByTestId('usage-tab-week-total')).toHaveTextContent('700'));
      expect(api.getDailyUsage).toHaveBeenCalledTimes(2);
    });

    it.each([
      { ending: 'closes', sessionsAfterwards: [session('s1', 'closed'), session('s2', 'idle')] },
      { ending: 'leaves the fleet', sessionsAfterwards: [session('s2', 'idle')] },
    ])('reads the ledger again when a session $ending', async ({ sessionsAfterwards }) => {
      const sessions = signal([session('s1', 'generating'), session('s2', 'idle')]);
      await renderUsageTab({ sessions, getDailyUsage: answersInTurn([bucket({ inputTokens: 100, outputTokens: 0 })], [bucket({ inputTokens: 700, outputTokens: 0 })]) });
      expect(await screen.findByTestId('usage-tab-week-total')).toHaveTextContent('100');

      sessions.set(sessionsAfterwards);

      await waitFor(() => expect(screen.getByTestId('usage-tab-week-total')).toHaveTextContent('700'));
    });

    it('does not read again when sessions only arrive or change state without ending', async () => {
      const sessions = signal<Session[]>([]);
      const api = await renderUsageTab({ sessions });
      await screen.findByTestId('usage-tab-empty');

      sessions.set([session('s1', 'generating'), session('s2', 'closed')]);
      await TestBed.inject(ApplicationRef).whenStable();
      sessions.set([session('s1', 'idle'), session('s2', 'closed')]);
      await TestBed.inject(ApplicationRef).whenStable();

      expect(api.getDailyUsage).toHaveBeenCalledTimes(1);
    });

    it('keeps the shown figures while it reads again', async () => {
      let reads = 0;
      await renderUsageTab({ getDailyUsage: () => (++reads === 1 ? Promise.resolve([bucket({ inputTokens: 100, outputTokens: 0 })]) : new Promise(() => undefined)) });
      await screen.findByTestId('usage-tab-week-total');

      await TestBed.inject(Router).navigateByUrl('/inbox');
      await TestBed.inject(ApplicationRef).whenStable();

      expect(screen.getByTestId('usage-tab-week-total')).toHaveTextContent('100');
      expect(screen.queryByRole('status', { name: 'Loading usage' })).toBeNull();
    });

    it('ignores the late answer of an older read', async () => {
      const older = pendingRead();
      let reads = 0;
      await renderUsageTab({ getDailyUsage: () => (++reads === 1 ? older.promise : Promise.resolve([bucket({ inputTokens: 700, outputTokens: 0 })])) });
      await TestBed.inject(Router).navigateByUrl('/inbox');
      expect(await screen.findByTestId('usage-tab-week-total')).toHaveTextContent('700');

      older.resolve([bucket({ inputTokens: 100, outputTokens: 0 })]);
      await flush();
      await TestBed.inject(ApplicationRef).whenStable();

      expect(screen.getByTestId('usage-tab-week-total')).toHaveTextContent('700');
    });

    it('keeps the failed view, and the focus on Try again, while it reads again', async () => {
      let reads = 0;
      const api = await renderUsageTab({ getDailyUsage: () => (++reads === 1 ? Promise.reject(new Error('boom')) : pendingRead().promise) });
      const tryAgain = await screen.findByRole('button', { name: 'Try again' });
      tryAgain.focus();

      await TestBed.inject(Router).navigateByUrl('/inbox');
      await flush();
      await TestBed.inject(ApplicationRef).whenStable();

      expect(api.getDailyUsage).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('alert')).toHaveTextContent('Usage unavailable');
      expect(tryAgain).toHaveFocus();
    });

    it('ignores the late failure of an older read while the newer one is still awaited', async () => {
      const older = pendingRead();
      let reads = 0;
      await renderUsageTab({ getDailyUsage: () => (++reads === 1 ? older.promise : pendingRead().promise) });
      await TestBed.inject(Router).navigateByUrl('/inbox');

      older.reject(new Error('boom'));
      await older.promise.catch(() => undefined);
      await TestBed.inject(ApplicationRef).whenStable();

      expect(screen.getByRole('status', { name: 'Loading usage' })).toBeInTheDocument();
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('keeps the shown figures when reading again fails', async () => {
      const again = pendingRead();
      let reads = 0;
      await renderUsageTab({ getDailyUsage: () => (++reads === 1 ? Promise.resolve([bucket({ inputTokens: 100, outputTokens: 0 })]) : again.promise) });
      await screen.findByTestId('usage-tab-week-total');
      await TestBed.inject(Router).navigateByUrl('/inbox');

      again.reject(new Error('boom'));
      await again.promise.catch(() => undefined);
      await TestBed.inject(ApplicationRef).whenStable();

      expect(screen.getByTestId('usage-tab-week-total')).toHaveTextContent('100');
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('reads the ledger again when the daemon connection comes back', async () => {
      const reconnectCount = signal(0);
      await renderUsageTab({ reconnectCount, getDailyUsage: answersInTurn([bucket({ inputTokens: 100, outputTokens: 0 })], [bucket({ inputTokens: 700, outputTokens: 0 })]) });
      expect(await screen.findByTestId('usage-tab-week-total')).toHaveTextContent('100');

      reconnectCount.set(1);

      await waitFor(() => expect(screen.getByTestId('usage-tab-week-total')).toHaveTextContent('700'));
    });
  });

  describe('the last seven days', () => {
    const utcDayDaysAgo = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);
    const rowsOnThreeDays = () => [
      bucket({ dayUtc: utcDayDaysAgo(0), model: 'claude-sonnet', sessionId: 's1', inputTokens: 100, outputTokens: 50, costUsd: 1.5 }),
      bucket({ dayUtc: utcDayDaysAgo(1), model: 'claude-sonnet', sessionId: 's1', inputTokens: 200, outputTokens: 100, costUsd: 3 }),
      bucket({ dayUtc: utcDayDaysAgo(1), model: 'claude-opus', sessionId: 's2', inputTokens: 10, outputTokens: 5, costStatus: 'unpriced', costUsd: null }),
      bucket({ dayUtc: utcDayDaysAgo(3), model: 'claude-haiku', sessionId: 's3', inputTokens: 40, outputTokens: 10, costUsd: 0.1 }),
    ];

    it('shows the total of input plus output tokens and says the cache is left out', async () => {
      await renderUsageTab({ getDailyUsage: () => Promise.resolve(rowsOnThreeDays()) });

      const total = await screen.findByTestId('usage-tab-week-total');
      expect(total).toHaveTextContent('515');
      expect(total).toHaveAttribute('title', 'input + output, cache excluded');
    });

    it('averages over the days that have data, not over seven', async () => {
      await renderUsageTab({ getDailyUsage: () => Promise.resolve(rowsOnThreeDays()) });

      const average = await screen.findByTestId('usage-tab-week-average');
      expect(average).toHaveTextContent('172');
      expect(average).toHaveAttribute('title', 'average over 3 days with data');
    });

    it('counts the sessions that have usage', async () => {
      await renderUsageTab({ getDailyUsage: () => Promise.resolve(rowsOnThreeDays()) });

      expect(await screen.findByTestId('usage-tab-week-sessions')).toHaveTextContent('3');
    });

    it('draws seven days, each saying its tokens or that it has no usage', async () => {
      await renderUsageTab({ getDailyUsage: () => Promise.resolve(rowsOnThreeDays()) });

      const days = await screen.findAllByTestId('usage-tab-day');

      expect(days).toHaveLength(7);
      expect(days.at(-1)).toHaveAttribute('title', expect.stringContaining('150 tokens'));
      expect(days.at(-2)).toHaveAttribute('title', expect.stringContaining('315 tokens'));
      expect(days.at(-3)).toHaveAttribute('title', expect.stringContaining('no usage'));
    });

    it('lists the models from the biggest with their share, tokens and reported cost', async () => {
      await renderUsageTab({ getDailyUsage: () => Promise.resolve(rowsOnThreeDays()) });

      const models = await screen.findAllByTestId('usage-tab-model');

      expect(models.map((model) => model.getAttribute('data-model'))).toEqual(['claude-sonnet', 'claude-haiku', 'claude-opus']);
      expect(models[0]).toHaveTextContent('87%');
      expect(models[0]).toHaveTextContent('450 tokens');
      expect(models[0]).toHaveTextContent('$4.50');
      expect(models[2]).toHaveTextContent('n/a');
    });

    it.each([
      { tokensPerModel: [1, 1, 1], description: 'three equal models' },
      { tokensPerModel: [1, 1, 4], description: 'two small models and a big one' },
    ])('shows shares that add up to 100% for $description', async ({ tokensPerModel }) => {
      const rows = tokensPerModel.map((tokens, index) => bucket({ model: `model-${index}`, sessionId: `s${index}`, inputTokens: tokens, outputTokens: 0 }));
      await renderUsageTab({ getDailyUsage: () => Promise.resolve(rows) });

      const shares = (await screen.findAllByTestId('usage-tab-model-share')).map((share) => Number.parseInt(share.textContent ?? '', 10));

      expect(shares).toHaveLength(3);
      expect(shares.reduce((sum, share) => sum + share, 0)).toBe(100);
    });

    it('shows nothing it has no data for: no 48-hour curve, no peak, no working time', async () => {
      await renderUsageTab({ getDailyUsage: () => Promise.resolve(rowsOnThreeDays()) });
      await screen.findByTestId('usage-tab-week-total');

      expect(screen.queryByText(/48 hours/i)).toBeNull();
      expect(screen.queryByText(/peak/i)).toBeNull();
      expect(screen.queryByText(/working/i)).toBeNull();
    });

    it('opens the full usage page from its button', async () => {
      await renderUsageTab({ getDailyUsage: () => Promise.resolve(rowsOnThreeDays()) });

      await userEvent.click(await screen.findByRole('link', { name: 'Open full usage' }));

      expect(TestBed.inject(Router).url).toBe('/usage');
    });
  });
});
