/** Writes how long something has waited, at the two largest units: "42s", "2m 2s", "1h 3m". */
export function waitingTimeLabel({ since, nowMs }: { since: string; nowMs: number }): string | null {
  const sinceMs = Date.parse(since);
  if (!Number.isFinite(sinceMs)) return null;
  const totalSeconds = Math.max(0, Math.floor((nowMs - sinceMs) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}
