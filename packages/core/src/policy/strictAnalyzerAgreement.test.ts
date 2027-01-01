import { describe, expect, it, vi } from 'vitest';
import { bashRequest } from './policyRequest.testkit.js';
import { isStrictReadWithin } from './strictReadOnlyCommands.js';

vi.mock('./commandAnalyzer.js', () => ({ analyzeCommand: () => ({ status: 'complete', commands: [{ invokedAs: 'cat', args: ['other'] }] }) }));

describe('the agreement between the strict reading and the analyzer', () => {
  it('is required: a text the two read differently is not approved', () => {
    const scope = { cwd: '/work/repo', roots: ['/work/repo'] };

    expect(isStrictReadWithin(bashRequest('cat a'), scope)).toBe(false);
  });
});
