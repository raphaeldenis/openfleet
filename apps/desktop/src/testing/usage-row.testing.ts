import type { UsageDailyRow } from '../app/core/usage-daily-parser';

/** One ledger row of a priced API session with no tokens; a spec states the figures it asserts on. */
export const usageRowOf = (overrides: Partial<UsageDailyRow> = {}): UsageDailyRow => ({
  dayUtc: '2026-10-30',
  model: 'claude-sonnet',
  sessionId: 's1',
  billingCode: 'general',
  biller: 'api',
  costStatus: 'reported',
  messageCount: 1,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadInputTokens: 0,
  cacheCreationInputTokens: 0,
  costUsd: null,
  ...overrides,
});
