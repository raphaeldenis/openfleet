import type { ActivityRow } from '@openfleet/shared';

const MS_PER_DAY = 86_400_000;

export interface DayGroup {
  readonly heading: string;
  readonly rows: readonly ActivityRow[];
}

export const utcDayOf = (instant: Date): string => instant.toISOString().slice(0, 10);

/** Splits rows ordered newest first into one group per UTC day, headed "Today", "Yesterday", else the date. */
export function dayGroupsOf({ rows, now }: { rows: readonly ActivityRow[]; now: Date }): DayGroup[] {
  const relativeNames = new Map([
    [utcDayOf(now), 'Today'],
    [utcDayOf(new Date(now.getTime() - MS_PER_DAY)), 'Yesterday'],
  ]);
  const groups: Array<{ day: string; rows: ActivityRow[] }> = [];
  for (const row of rows) {
    const day = row.at.slice(0, 10);
    const currentGroup = groups.at(-1);
    if (currentGroup?.day === day) currentGroup.rows.push(row);
    else groups.push({ day, rows: [row] });
  }
  return groups.map((group) => ({ heading: relativeNames.get(group.day) ?? group.day, rows: group.rows }));
}
