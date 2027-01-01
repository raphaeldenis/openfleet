import { applyRanges, cleaningRules } from '@openfleet/shared';
import { describe, expect, it } from 'vitest';
import { rewriting } from './redact.js';

const text = 'zig zag zig';

const patternLeftMidText = () => {
  const pattern = /zig/g;
  pattern.lastIndex = text.length - 1;
  return pattern;
};

describe('masking rules: a global pattern is read from the start of the text, whatever state it is received in', () => {
  it('rewrites every match', () => {
    const rule = rewriting(patternLeftMidText(), () => 'zog');

    expect(applyRanges(text, rule(text))).toBe('zog zag zog');
  });

  it('cleans every match', () => {
    const [rule] = cleaningRules([[patternLeftMidText(), 'zog']]);

    expect(applyRanges(text, rule!(text))).toBe('zog zag zog');
  });
});
