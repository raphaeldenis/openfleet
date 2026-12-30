import { afterEach, describe, expect, it, vi } from 'vitest';
import { absoluteDateLabel, ageLabel } from './age-label';

const NOW_MS = new Date('2026-01-01T12:00:00Z').getTime();

describe('ageLabel', () => {
  afterEach(() => vi.useRealTimers());

  it('says how long ago a date was, in compact units', () => {
    expect(ageLabel('2026-01-01T11:59:20Z', NOW_MS)).toBe('40 s ago');
    expect(ageLabel('2026-01-01T10:00:00Z', NOW_MS)).toBe('2 h ago');
  });

  it('measures from the current time when none is given', () => {
    vi.useFakeTimers({ now: NOW_MS });

    expect(ageLabel('2025-12-29T12:00:00Z')).toBe('3 d ago');
  });

  it('shows a dash for a date that cannot be read', () => {
    expect(ageLabel('not-a-date', NOW_MS)).toBe('—');
  });
});

describe('absoluteDateLabel', () => {
  it('gives the local date and time, to the minute', () => {
    const label = absoluteDateLabel('2026-11-05T11:07:42');

    expect(label).toContain('2026');
    expect(label).toContain('11:07');
    expect(label).not.toContain('11:07:42');
  });

  it('returns null for a date that cannot be read', () => {
    expect(absoluteDateLabel('not-a-date')).toBeNull();
  });
});
