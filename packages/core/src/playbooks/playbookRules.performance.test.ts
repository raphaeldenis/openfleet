import { describe, expect, it } from 'vitest';
import { assertPlaybookIsSound } from './playbookRules.js';

const LINES = 20_000;
const CEILING_MS = 3000;

describe('checking a cell with thousands of input tokens', () => {
  it('takes time in proportion to its length', () => {
    const body = '{{inputs.x}}\n'.repeat(LINES);
    const cell = { id: 'c1', kind: 'http' as const, method: 'POST' as const, url: 'https://example.com', headers: {}, body };
    const startedAt = performance.now();

    assertPlaybookIsSound({ inputs: [{ name: 'x', type: 'string', required: false }], flow: { cells: [cell] } });

    expect(performance.now() - startedAt).toBeLessThan(CEILING_MS);
  }, 900_000);
});
