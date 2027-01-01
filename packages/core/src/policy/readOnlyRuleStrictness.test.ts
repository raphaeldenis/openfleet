import type { CommandPolicyDocument, PolicyRule, PolicyVerdict, RulePredicate } from '@openfleet/shared';
import { describe, expect, it } from 'vitest';
import { analyzeCommand, type SimpleCommand } from './commandAnalyzer.js';
import { evaluateCommandPolicy } from './policyEvaluator.js';
import { bashRequest } from './policyRequest.testkit.js';
import { isPlainReadWithin } from './readOnlyAccess.js';

const WORKTREE = '/work/repo';
const RULE_ID = 'custom-rule';
const READS: RulePredicate = { readsOnlyWithin: ['{worktree}'] };

/** Commands the plain and the strict readings answer alike and differently, alone and in a line. */
const COMMANDS = [
  'cat a',
  "sed 's/x/y/' a",
  'cat -- a',
  'cat a; touch b',
  "cat a; sed 's/x/y/' a",
  'cat /etc/hosts',
  'touch b',
];

type Holds = (isRead: boolean) => boolean;

/** Each shape of a predicate around the reading, with what it means over the plain reading. */
const SHAPES: readonly { shape: string; when: RulePredicate; holds: Holds }[] = [
  { shape: 'bare', when: READS, holds: (isRead) => isRead },
  { shape: 'not', when: { not: READS }, holds: (isRead) => !isRead },
  { shape: 'not not', when: { not: { not: READS } }, holds: (isRead) => isRead },
  { shape: 'anyOf', when: { anyOf: [{ program: 'touch' }, READS] }, holds: (isRead) => isRead },
  { shape: 'allOf', when: { allOf: [READS] }, holds: (isRead) => isRead },
  { shape: 'not anyOf', when: { not: { anyOf: [READS] } }, holds: (isRead) => !isRead },
  { shape: 'not allOf', when: { not: { allOf: [READS] } }, holds: (isRead) => !isRead },
];

const DECISIONS = ['allow', 'ask', 'deny'] as const;
const SCOPES = [undefined, 'everyCommand'] as const;

const CASES = DECISIONS.flatMap((decision) => SCOPES.flatMap((appliesTo) => SHAPES.map((shape) => ({ decision, appliesTo, ...shape }))));

const policyWith = (rule: PolicyRule): CommandPolicyDocument => ({
  version: 1,
  mode: 'enforce',
  profiles: { default: { rules: [rule.id] } },
  roleToProfile: {},
  rules: [rule],
});

const permissivenessOf = (verdict: PolicyVerdict): number => {
  if (verdict.decision === 'deny') return 0;
  if (verdict.decision === 'ask') return 1;
  return verdict.allowedBy === undefined ? 2 : 3;
};

const RANK_WHEN_MATCHED = { deny: 0, ask: 1, allow: 3 } as const;
const RANK_WHEN_UNMATCHED = 2;

/** The verdict of the plain reading alone, worked out without the evaluator. */
function plainRankOf(command: string, { decision, appliesTo, shape, holds }: (typeof CASES)[number]): number {
  const scope = { cwd: WORKTREE, roots: [WORKTREE] };
  const holdsFor = (simple: SimpleCommand): boolean => {
    const isTouch = shape === 'anyOf' && simple.program === 'touch';
    return isTouch || holds(isPlainReadWithin(simple, scope));
  };
  const { commands } = analyzeCommand(command);
  const isMatched = appliesTo === 'everyCommand' ? commands.every(holdsFor) : commands.some(holdsFor);
  return isMatched ? RANK_WHEN_MATCHED[decision] : RANK_WHEN_UNMATCHED;
}

const rankOf = (command: string, { decision, appliesTo, when }: (typeof CASES)[number]): number => {
  const rule: PolicyRule = { id: RULE_ID, tools: ['Bash'], decision, when, reason: 'r', alternative: 'a', ...(appliesTo === undefined ? {} : { appliesTo }) };
  return permissivenessOf(evaluateCommandPolicy(bashRequest(command, { cwd: WORKTREE, worktreeRoot: WORKTREE }), policyWith(rule)));
};

describe('a custom rule built on the read-only predicate', () => {
  it.each(CASES)('$decision, $shape, $appliesTo: never answers more permissively than the plain reading', (ruleCase) => {
    const morePermissive = COMMANDS.filter((command) => rankOf(command, ruleCase) > plainRankOf(command, ruleCase));

    expect(morePermissive).toEqual([]);
  });

  it.each(CASES.filter(({ decision, shape }) => decision !== 'allow' || shape.startsWith('not')))(
    '$decision, $shape, $appliesTo: answers as the plain reading',
    (ruleCase) => {
      expect(COMMANDS.map((command) => rankOf(command, ruleCase))).toEqual(COMMANDS.map((command) => plainRankOf(command, ruleCase)));
    },
  );

  it('approves less under an allow rule than the plain reading', () => {
    const ruleCase = CASES.find(({ decision, shape, appliesTo }) => decision === 'allow' && shape === 'bare' && appliesTo === 'everyCommand') as (typeof CASES)[number];

    expect(rankOf("sed 's/x/y/' a", ruleCase)).toBeLessThan(plainRankOf("sed 's/x/y/' a", ruleCase));
  });
});

describe('the strict reading under every shape of an allow rule', () => {
  it.each(CASES.filter(({ decision, shape }) => decision === 'allow' && !shape.startsWith('not')))(
    '$shape, $appliesTo: does not approve a command only the plain reading takes',
    (ruleCase) => {
      expect(rankOf("sed 's/x/y/' a", ruleCase)).toBe(RANK_WHEN_UNMATCHED);
    },
  );
});

describe('the plain reading a refusing rule keeps', () => {
  const refusesWhatIsNotRead = CASES.find(({ decision, shape, appliesTo }) => decision === 'deny' && shape === 'not' && appliesTo === undefined) as (typeof CASES)[number];

  it.each([
    "sed -i 's/x/y/' f",
    'sed -f script.sed f',
    'find . -delete',
    'env cat a',
    'cat /etc/hosts',
    'cat < /etc/hosts',
    'touch a',
  ])('still refuses what it does not read, case %#', (command) => {
    expect(rankOf(command, refusesWhatIsNotRead)).toBe(RANK_WHEN_MATCHED.deny);
  });
});

describe.each(['deny', 'ask'] as const)('the plain reading a %s rule keeps under not', (decision) => {
  const notRead = CASES.find((ruleCase) => ruleCase.decision === decision && ruleCase.shape === 'not' && ruleCase.appliesTo === undefined) as (typeof CASES)[number];

  it.each([
    "sed -i.bak 's/x/y/' f",
    "sed --in-place 's/x/y/' f",
    "sed -ni 's/x/y/p' f",
    "sed 's/x/y/w out.txt' f",
    "sed 's/x/y/e' f",
    "sed 'w out.txt' f",
    "sed '1e echo hi' f",
    "sed 's/x/y/;w out' f",
    "sed -s -n 'F' f",
    "awk '{system(\"id\")}' f",
    "awk '{print > \"out\"}' f",
    "awk '{print | \"sh\"}' f",
    'awk -f prog.awk f',
    "awk '{ \"date\" | getline d }' f",
    'find . -fprint out.txt',
    'sort -o out.txt f',
    'sort --output=out.txt f',
    'uniq in.txt out.txt',
    'rg --pre cat foo',
    'rg --pre=cat foo',
    'grep x f | tee out.txt',
    'cat f; rm x',
    'cat f && git status',
    'env cat f',
    "bash -c 'cat f'",
    'eval cat f',
    'xargs cat',
    'cat f | xargs rm',
    'grep -n z /etc/passwd',
    'ls ..',
    'cat ../secret.txt',
    'cat src/../../secret.txt',
    'cat /work/repository/f.txt',
    'sed "s/x/y/" /etc/hosts | grep z',
  ])('matches a command the plain reading does not take, case %#', (command) => {
    expect(rankOf(command, notRead)).toBe(RANK_WHEN_MATCHED[decision]);
  });

  it.each([
    "awk '{getline line; print line}' f",
    'awk -f script.awk f',
  ])('matches what it does not read, case %#', (command) => {
    expect(rankOf(command, notRead)).toBe(RANK_WHEN_MATCHED[decision]);
  });

  it.each([
    "awk '{print $1}' a",
    'awk -F: -v n=1 \'{print $n}\' a',
    "find . -name '*.ts'",
    'find src -type f',
  ])('leaves alone what it reads, case %#', (command) => {
    expect(rankOf(command, notRead)).toBe(RANK_WHEN_UNMATCHED);
  });
});
