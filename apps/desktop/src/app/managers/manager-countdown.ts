export function countdownSecondsUntil(target: string, nowMs: number): number | null {
  const targetMs = new Date(target).getTime();
  if (!Number.isFinite(targetMs)) return null;
  return Math.max(0, Math.round((targetMs - nowMs) / 1000));
}

function twoDigits(value: number): string {
  return String(value).padStart(2, '0');
}

/** An interval is never rounded down: whole hours read in hours, any other in minutes, and under a minute in seconds. */
export function pulseIntervalLabel(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  if (seconds % 3600 === 0) return `${seconds / 3600} h`;
  return `${Number((seconds / 60).toFixed(1))} min`;
}

export function countdownLabel(seconds: number | null): string {
  if (seconds === null) return '—';
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainingSeconds = seconds % 60;
  if (hours >= 1) return `${hours}:${twoDigits(minutes)}:${twoDigits(remainingSeconds)}`;
  return `${minutes}:${twoDigits(remainingSeconds)}`;
}
