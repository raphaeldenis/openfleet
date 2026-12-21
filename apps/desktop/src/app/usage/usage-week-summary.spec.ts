import { describe, expect, it } from 'vitest';
import type { UsageDailyRow } from '../core/usage-daily-parser';
import { weekSummaryOf } from './usage-week-summary';

const NOW = new Date('2026-12-21T10:00:00.000Z');

function row(overrides: Partial<UsageDailyRow>): UsageDailyRow {
  return {
    dayUtc: '2026-12-21', model: 'claude-sonnet', sessionId: 's1', billingCode: 'b', biller: 'api', costStatus: 'reported',
    messageCount: 1, inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUsd: null,
    ...overrides,
  };
}

const THREE_DAYS_OF_DATA: UsageDailyRow[] = [
  row({ dayUtc: '2026-12-19', model: 'claude-sonnet', sessionId: 's1', inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 9_000, costUsd: 1.5 }),
  row({ dayUtc: '2026-12-20', model: 'claude-sonnet', sessionId: 's1', inputTokens: 200, outputTokens: 100, costUsd: 3 }),
  row({ dayUtc: '2026-12-20', model: 'claude-opus', sessionId: 's2', inputTokens: 10, outputTokens: 5, costStatus: 'unpriced', costUsd: null }),
  row({ dayUtc: '2026-12-21', model: 'claude-haiku', sessionId: 's3', inputTokens: 40, outputTokens: 10, costUsd: 0.1 }),
];

describe('weekSummaryOf', () => {
  it('adds input and output tokens over the rows and leaves the cache out', () => {
    expect(weekSummaryOf(THREE_DAYS_OF_DATA, NOW).totalTokens).toBe(515);
  });

  it('divides the total by the days that hold at least one row, not by seven', () => {
    const summary = weekSummaryOf(THREE_DAYS_OF_DATA, NOW);

    expect(summary.daysWithData).toBe(3);
    expect(summary.averageTokensPerDayWithData).toBeCloseTo(171.667, 3);
  });

  it('counts each session once', () => {
    expect(weekSummaryOf(THREE_DAYS_OF_DATA, NOW).sessionCount).toBe(3);
  });

  it('lists the seven UTC days ending today, with no value for a day without rows', () => {
    const { days } = weekSummaryOf(THREE_DAYS_OF_DATA, NOW);

    expect(days.map((day) => day.dayUtc)).toEqual(['2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20', '2026-12-21']);
    expect(days.map((day) => day.tokens)).toEqual([undefined, undefined, undefined, undefined, 150, 315, 50]);
  });

  it('groups by model from the biggest, with its share of the total and its reported cost', () => {
    const { models } = weekSummaryOf(THREE_DAYS_OF_DATA, NOW);

    expect(models.map((model) => model.model)).toEqual(['claude-sonnet', 'claude-haiku', 'claude-opus']);
    expect(models[0]).toMatchObject({ tokens: 450, costUsd: 4.5 });
    expect(models[0]!.share).toBeCloseTo(450 / 515, 6);
  });

  it('gives no cost to a model without a reported cost, and none to a model that mixes reported and unpriced rows', () => {
    const mixed = [
      row({ model: 'claude-opus', inputTokens: 10, costStatus: 'unpriced', costUsd: null }),
      row({ model: 'claude-sonnet', dayUtc: '2026-12-20', inputTokens: 10, costUsd: 2 }),
      row({ model: 'claude-sonnet', dayUtc: '2026-12-21', inputTokens: 10, costStatus: 'unpriced', costUsd: null }),
    ];

    const { models } = weekSummaryOf(mixed, NOW);

    expect(models.map((model) => [model.model, model.costUsd])).toEqual([['claude-sonnet', null], ['claude-opus', null]]);
  });

  it('reports no data when the ledger holds no row', () => {
    const summary = weekSummaryOf([], NOW);

    expect(summary.daysWithData).toBe(0);
    expect(summary.averageTokensPerDayWithData).toBeUndefined();
    expect(summary.models).toEqual([]);
  });
});
