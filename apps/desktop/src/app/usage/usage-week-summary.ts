import type { UsageDailyRow } from '../core/usage-daily-parser';

const DAYS_IN_WEEK = 7;
const MS_PER_DAY = 86_400_000;
const UTC_DAY_KEY_LENGTH = 'YYYY-MM-DD'.length;

export interface WeekDay {
  readonly dayUtc: string;
  /** Input plus output tokens; undefined when the ledger holds no row for the day. */
  readonly tokens: number | undefined;
}

export interface WeekModel {
  readonly model: string;
  readonly tokens: number;
  readonly share: number;
  /** The share in whole percents; the shares of all the models add up to 100 unless there is no token. */
  readonly sharePercent: number;
  /** The sum of the reported costs; null unless every row of the model carries a reported cost. */
  readonly costUsd: number | null;
}

export interface WeekSummary {
  readonly totalTokens: number;
  readonly days: readonly WeekDay[];
  readonly daysWithData: number;
  readonly averageTokensPerDayWithData: number | undefined;
  readonly sessionCount: number;
  readonly models: readonly WeekModel[];
}

const tokensOf = (rows: readonly UsageDailyRow[]): number => rows.reduce((total, row) => total + row.inputTokens + row.outputTokens, 0);

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return groups;
}

function lastSevenUtcDaysOf(now: Date): string[] {
  return Array.from({ length: DAYS_IN_WEEK }, (_, index) => {
    const daysBeforeToday = DAYS_IN_WEEK - 1 - index;
    return new Date(now.getTime() - daysBeforeToday * MS_PER_DAY).toISOString().slice(0, UTC_DAY_KEY_LENGTH);
  });
}

function reportedCostOf(rows: readonly UsageDailyRow[]): number | null {
  const everyRowIsReported = rows.every((row) => row.costStatus === 'reported' && row.costUsd !== null);
  return everyRowIsReported ? rows.reduce((total, row) => total + (row.costUsd ?? 0), 0) : null;
}

/** Whole percents of the total, the leftover points going to the biggest fractional parts so that they add up to 100; all zero when there is no token. */
function wholePercentsOf(tokensPerModel: readonly number[], totalTokens: number): number[] {
  if (totalTokens === 0) return tokensPerModel.map(() => 0);
  const exactPercents = tokensPerModel.map((tokens) => (tokens / totalTokens) * 100);
  const percents = exactPercents.map(Math.floor);
  const pointsLeft = 100 - percents.reduce((sum, percent) => sum + percent, 0);
  const indexesByBiggestFraction = exactPercents.map((exact, index) => index).sort((first, second) => (exactPercents[second]! % 1) - (exactPercents[first]! % 1));
  for (const index of indexesByBiggestFraction.slice(0, pointsLeft)) percents[index]! += 1;
  return percents;
}

/** The figures of the right panel's usage tab over the rows of the last seven UTC days, input plus output tokens only. */
export function weekSummaryOf(rows: readonly UsageDailyRow[], now: Date): WeekSummary {
  const totalTokens = tokensOf(rows);
  const rowsByDay = groupBy(rows, (row) => row.dayUtc);
  const daysWithData = rowsByDay.size;
  const modelsBiggestFirst = [...groupBy(rows, (row) => row.model)]
    .map(([model, modelRows]) => ({ model, tokens: tokensOf(modelRows), costUsd: reportedCostOf(modelRows) }))
    .sort((bigger, smaller) => smaller.tokens - bigger.tokens);
  const sharePercents = wholePercentsOf(modelsBiggestFirst.map((model) => model.tokens), totalTokens);
  const models = modelsBiggestFirst.map((model, index) => ({ ...model, share: totalTokens === 0 ? 0 : model.tokens / totalTokens, sharePercent: sharePercents[index]! }));
  return {
    totalTokens,
    days: lastSevenUtcDaysOf(now).map((dayUtc) => ({ dayUtc, tokens: rowsByDay.has(dayUtc) ? tokensOf(rowsByDay.get(dayUtc)!) : undefined })),
    daysWithData,
    averageTokensPerDayWithData: daysWithData === 0 ? undefined : totalTokens / daysWithData,
    sessionCount: new Set(rows.map((row) => row.sessionId)).size,
    models,
  };
}
