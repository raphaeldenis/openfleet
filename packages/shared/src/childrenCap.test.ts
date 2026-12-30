import { describe, expect, it } from 'vitest';
import { countsAgainstChildrenCap } from './childrenCap.js';

describe('countsAgainstChildrenCap', () => {
  it.each([
    { child: { state: 'generating' }, situation: 'a live child', isCounted: true },
    { child: { state: 'closed', restartPending: true }, situation: 'a closed child waiting for its restart', isCounted: true },
    { child: { state: 'closed' }, situation: 'a closed child', isCounted: false },
    { child: { state: 'generating', role: 'arbiter' }, situation: 'the arbiter', isCounted: false },
  ] as const)('counts $situation: $isCounted', ({ child, isCounted }) => {
    expect(countsAgainstChildrenCap(child)).toBe(isCounted);
  });
});
