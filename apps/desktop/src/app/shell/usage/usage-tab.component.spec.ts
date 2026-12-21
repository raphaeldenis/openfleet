import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { render, screen, waitFor } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { FleetApiService } from '../../core/fleet-api.service';
import type { UsageDailyRow } from '../../core/usage-daily-parser';
import { InboxNeedingYou } from '../../inbox/inbox-needing-you';
import { UsageTabComponent } from './usage-tab.component';

@Component({ selector: 'test-stub', template: '' })
class StubPageComponent {}

const bucket = (overrides: Partial<UsageDailyRow> = {}): UsageDailyRow => ({
  dayUtc: new Date().toISOString().slice(0, 10),
  model: 'claude-sonnet',
  sessionId: 's1',
  billingCode: 'general',
  biller: 'api',
  costStatus: 'reported',
  messageCount: 1,
  inputTokens: 1_200,
  outputTokens: 300,
  cacheReadInputTokens: 9_000,
  cacheCreationInputTokens: 500,
  costUsd: 0.42,
  ...overrides,
});

interface DayRange { fromDayUtc: string; toDayUtc: string }

async function renderUsageTab({ itemsNeedingYou = 0, getDailyUsage = (_range: DayRange) => Promise.resolve([] as UsageDailyRow[]) } = {}) {
  const api = { getDailyUsage: vi.fn(getDailyUsage) };
  await render(UsageTabComponent, {
    providers: [
      provideRouter([{ path: 'inbox', component: StubPageComponent }, { path: 'usage', component: StubPageComponent }]),
      { provide: FleetApiService, useValue: api },
      { provide: InboxNeedingYou, useValue: { count: signal(itemsNeedingYou) } },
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

    it('asks the daemon for the last seven UTC days', async () => {
      const api = await renderUsageTab();
      await screen.findByTestId('usage-tab-empty');

      const { fromDayUtc, toDayUtc } = api.getDailyUsage.mock.calls[0]![0];
      expect((Date.parse(toDayUtc) - Date.parse(fromDayUtc)) / 86_400_000).toBe(6);
    });
  });
});
