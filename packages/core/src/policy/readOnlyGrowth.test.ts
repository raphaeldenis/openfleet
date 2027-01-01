import type { CommandPolicyDocument } from '@openfleet/shared';
import { describe, expect, it } from 'vitest';
import { DEFAULT_COMMAND_POLICY } from './defaultCommandPolicy.js';
import { evaluateCommandPolicy } from './policyEvaluator.js';
import { bashRequest } from './policyRequest.testkit.js';
import { isSelectingSedScript } from './strictReadOnlyCommands.js';

const WORKTREE = '/work/repo';
const ATTEMPTS = 3;
/** Far above a linear pass and far below a quadratic one at these sizes, on a loaded machine too. */
const BOUND_MILLISECONDS = 1000;
const LARGE = 200_000;

const bestMillisecondsOf = (run: () => void): number =>
  Math.min(...Array.from({ length: ATTEMPTS }, () => {
    const start = performance.now();
    run();
    return performance.now() - start;
  }));

/** One custom allow rule that asks for the reading under two sets of roots. */
const TWO_ROOTS_POLICY: CommandPolicyDocument = {
  version: 1,
  mode: 'enforce',
  profiles: { default: { rules: ['two-roots'] } },
  roleToProfile: {},
  rules: [{
    id: 'two-roots',
    tools: ['Bash'],
    appliesTo: 'everyCommand',
    decision: 'allow',
    when: { allOf: [{ readsOnlyWithin: ['{worktree}'] }, { readsOnlyWithin: ['/work'] }] },
    reason: 'r',
  }],
};

const verdictOf = (command: string, policy: CommandPolicyDocument, { cwd = WORKTREE, worktreeRoot = WORKTREE } = {}) =>
  evaluateCommandPolicy(bashRequest(command, { cwd, worktreeRoot }), policy);
const isApproved = (...args: Parameters<typeof verdictOf>): boolean => {
  const verdict = verdictOf(...args);
  return verdict.decision === 'allow' && verdict.allowedBy !== undefined;
};

describe('the time of the strict reading', () => {
  it.each([
    ['blanks before a form the script check refuses', `${' '.repeat(LARGE)}x`],
    ['many commands', `${'p;'.repeat(LARGE)}x`],
    ['blanks between separators', `${'p ; '.repeat(LARGE)}x`],
  ])('checks a sed script in linear time: %s', (_shape, script) => {
    expect(bestMillisecondsOf(() => isSelectingSedScript(script))).toBeLessThan(BOUND_MILLISECONDS);
  });

  it('judges a long line once per set of roots, however many commands ask', () => {
    const line = 'ls;'.repeat(1900);

    expect(isApproved(line, TWO_ROOTS_POLICY)).toBe(true);
    expect(bestMillisecondsOf(() => verdictOf(line, TWO_ROOTS_POLICY))).toBeLessThan(BOUND_MILLISECONDS);
  });

  it('approves a line up to the fixed length and none beyond it', () => {
    const lineOf = (length: number): string => `cat ${'a'.repeat(length - 'cat '.length)}`;

    expect(isApproved(lineOf(8192), DEFAULT_COMMAND_POLICY)).toBe(true);
    expect(isApproved(lineOf(8193), DEFAULT_COMMAND_POLICY)).toBe(false);
  });
});

/** Two allow rules of one policy, the narrower roots first. */
const NARROW_THEN_WIDE_POLICY: CommandPolicyDocument = {
  version: 1,
  mode: 'enforce',
  profiles: { default: { rules: ['narrow-roots', 'wide-roots'] } },
  roleToProfile: {},
  rules: [
    { id: 'narrow-roots', tools: ['Bash'], appliesTo: 'everyCommand', decision: 'allow', when: { readsOnlyWithin: ['{worktree}'] }, reason: 'r' },
    { id: 'wide-roots', tools: ['Bash'], appliesTo: 'everyCommand', decision: 'allow', when: { readsOnlyWithin: ['/work'] }, reason: 'r' },
  ],
};

describe('the strict reading under two rules with different roots', () => {
  it('gives each set of roots its own verdict on one request', () => {
    const verdict = verdictOf('cat a; cat /work/other/b', NARROW_THEN_WIDE_POLICY);

    expect(verdict).toEqual({ decision: 'allow', allowedBy: 'wide-roots' });
  });
});

describe('the strict reading of one text for different requests', () => {
  it('follows the working directory and the roots of each request', () => {
    const text = 'rg x';

    expect(isApproved(text, DEFAULT_COMMAND_POLICY)).toBe(true);
    expect(isApproved(text, DEFAULT_COMMAND_POLICY, { cwd: '/elsewhere' })).toBe(false);
    expect(isApproved(text, DEFAULT_COMMAND_POLICY)).toBe(true);
    expect(isApproved(text, DEFAULT_COMMAND_POLICY, { worktreeRoot: '/work/other' })).toBe(false);
  });
});
