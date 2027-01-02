import { describe, expect, it } from 'vitest';
import { applyRanges, cleanedBy, composedRanges, rangesOfChain, type MaskRange, type RangeFinder } from './secretText.js';

const rewriting = (pattern: RegExp, replacement: string): RangeFinder => (text) =>
  Array.from(text.matchAll(pattern), (match) => ({ start: match.index, end: match.index + match[0].length, mask: replacement }));

const range = (start: number, end: number, mask = '***'): MaskRange => ({ start, end, mask });

describe('applyRanges', () => {
  it('writes each mask over its range and keeps the rest', () => {
    expect(applyRanges('user=alice pin=1234', [range(5, 10), range(15, 19, '##')])).toBe('user=*** pin=##');
  });

  it('writes an insertion at its point', () => {
    expect(applyRanges('abcd', [range(2, 2, '!')])).toBe('ab!cd');
  });
});

describe('composedRanges', () => {
  it('projects a range that starts inside an earlier mask onto the whole of what that mask replaced', () => {
    const earlier = [range(0, 5)];
    const later = [range(2, 7)];

    expect(composedRanges({ text: 'AAAA-BBBB-CCCC', earlier, later })).toEqual([range(0, 9, '*****')]);
  });

  it('keeps neighbouring ranges distinct', () => {
    expect(composedRanges({ text: 'abcdef', earlier: [range(0, 2)], later: [range(3, 5)] })).toEqual([range(0, 2), range(2, 4)]);
  });

  it('moves a later range back to its place in the original text', () => {
    expect(composedRanges({ text: 'a=1111111 b=2222', earlier: [range(2, 9, '*')], later: [range(6, 10)] })).toEqual([range(2, 9, '*'), range(12, 16)]);
  });

  it('keeps a removal apart from a range that touches it', () => {
    const removalThenNeighbours = composedRanges({ text: 'ab\u0007cd', earlier: [range(2, 3, '')], later: [range(0, 2), range(2, 4)] });

    expect(removalThenNeighbours).toEqual([range(0, 2), range(2, 3, ''), range(3, 5)]);
  });

  it('absorbs a removal that a later range spans', () => {
    expect(composedRanges({ text: 'ab\u0007cd', earlier: [range(2, 3, '')], later: [range(1, 3)] })).toEqual([range(1, 4)]);
  });
});

describe('rangesOfChain', () => {
  it('lets each rule read what the rules before it wrote, and reports ranges of the original text', () => {
    const rules = [rewriting(/key=\w+/g, 'key=***'), rewriting(/key=\*\*\*;/g, '[gone]')];
    const text = 'x key=hunter22; y';

    const ranges = rangesOfChain(text, rules);

    expect(ranges).toEqual([range(2, 15, '[gone]')]);
    expect(applyRanges(text, ranges)).toBe('x [gone] y');
  });
});

describe('cleanedBy', () => {
  it('applies each step of a cleaning in order', () => {
    expect(cleanedBy('a\u0007b\tc', [[/\u0007/g, ''], [/\t/g, () => ' ']])).toBe('ab c');
  });
});
