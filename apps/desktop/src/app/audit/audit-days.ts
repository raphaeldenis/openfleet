import type { ActivityRow } from '@openfleet/shared';

const MS_PER_DAY = 86_400_000;

const utcDayOf = (instant: string): string => instant.slice(0, 10);

/** The heading of each row that opens a UTC day, by row id, for rows ordered newest first: "Today", "Yesterday", else the date. */
export function dayHeadingsOf({ rows, now }: { rows: readonly ActivityRow[]; now: Date }): ReadonlyMap<number, string> {
  const relativeNames = new Map([
    [utcDayOf(now.toISOString()), 'Today'],
    [utcDayOf(new Date(now.getTime() - MS_PER_DAY).toISOString()), 'Yesterday'],
  ]);
  const openingRows = rows.filter((row, index) => index === 0 || utcDayOf(rows[index - 1]!.at) !== utcDayOf(row.at));
  return new Map(openingRows.map((row) => [row.id, relativeNames.get(utcDayOf(row.at)) ?? utcDayOf(row.at)]));
}
