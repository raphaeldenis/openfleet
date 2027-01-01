import { describe, expect, it } from 'vitest';
import { DEFAULT_COMMAND_POLICY } from './defaultCommandPolicy.js';
import { evaluateCommandPolicy } from './policyEvaluator.js';
import { bashRequest } from './policyRequest.testkit.js';
import { OPTION_FORMS, PROGRAM_FORMS, TEXT_FORMS, UNNAMED_DIRECTORY_FORMS } from './readOnlyForms.testkit.js';

const WORKTREE = '/work/repo';

const isAutoApproved = (command: string, { cwd = WORKTREE }: { cwd?: string } = {}): boolean => {
  const verdict = evaluateCommandPolicy(bashRequest(command, { cwd, worktreeRoot: WORKTREE }), DEFAULT_COMMAND_POLICY);
  return verdict.decision === 'allow' && verdict.allowedBy === 'allow-read-only-pipelines';
};

const insideRoot = (command: string): string => command.replaceAll('ROOT', WORKTREE);
const numbered = <Form>(forms: readonly Form[]) => forms.map((form, index) => ({ form, index }));

describe.each([
  ['shell text', TEXT_FORMS],
  ['option', OPTION_FORMS],
  ['program', PROGRAM_FORMS],
])('the automatic approval of read-only commands: %s forms', (_group, forms) => {
  it.each(numbered(forms))('leaves form $index to a confirmation', ({ form }) => {
    expect(isAutoApproved(form.command)).toBe(false);
  });
});

describe('the automatic approval of read-only commands: a working directory outside the roots', () => {
  it.each(numbered(UNNAMED_DIRECTORY_FORMS))('leaves a read of the unnamed directory to a confirmation, case $index', ({ form }) => {
    expect(isAutoApproved(insideRoot(form), { cwd: '/elsewhere' })).toBe(false);
  });

  it.each([
    'cat ROOT/a | rg x',
    'cat ROOT/a | grep x',
    'grep -r x ROOT/src',
    'rg x ROOT/src',
    'rg --files ROOT',
    'ls ROOT',
  ])('approves a read that names its paths or takes its input from a pipe: %j', (command) => {
    expect(isAutoApproved(insideRoot(command), { cwd: '/elsewhere' })).toBe(true);
  });
});

describe('the automatic approval of read-only commands: globs, quoting, options and command lists', () => {
  it.each([
    'grep --include=*.ts x src',
    "'cat' a",
    'head -n a* f',
    'grep -e* a',
    'rg --glob=* x',
    'grep /e*/p*',
    'sort a*',
    'sort < a*',
    'uniq < a*',
    'rg -L x',
    'rg -z x',
    'grep -R x src',
    'head a -q',
    'tail a -q',
    'wc a -l',
    'ls a -l',
    'cut -f1 a -s',
    'tr a b -s',
    'sed -n p a -E',
    'cat a &&',
  ])('leaves to a confirmation, case %#', (command) => {
    expect(isAutoApproved(command)).toBe(false);
  });

  it.each([
    'cat ROOT/a && rg x',
    'cat ROOT/a || rg x',
    'cat ROOT/a | wc -l; rg x',
    'cat ROOT/a | wc -l && rg x',
  ])('does not take a later command for one fed by a pipe, case %#', (command) => {
    expect(isAutoApproved(insideRoot(command), { cwd: '/elsewhere' })).toBe(false);
  });
});

describe('the automatic approval of read-only commands: a search fed by a pipe', () => {
  it('approves a search that only reads its pipe', () => {
    expect(isAutoApproved(insideRoot('cat ROOT/a | grep x -'), { cwd: '/elsewhere' })).toBe(true);
  });
});

describe('the automatic approval of read-only commands: options and words outside the closed lists', () => {
  it.each([
    'rg -nf /etc/passwd a',
    'sort --files0-from=/etc/x',
  ])('leaves to a confirmation, case %#', (command) => {
    expect(isAutoApproved(command)).toBe(false);
  });
});

describe('the automatic approval of read-only commands: each accepted redirection', () => {
  it.each([
    'cat a > /dev/null',
    'cat a >> /dev/null',
    'cat a &> /dev/null',
    'cat < a',
    'cat a 1> /dev/null',
    'cat a 2> /dev/null',
    'cat a 1>> /dev/null',
    'cat a 2>> /dev/null',
    'cat a 2>&1',
    'cat a 1>&2',
  ])('approves %j', (command) => {
    expect(isAutoApproved(command)).toBe(true);
  });
});

describe('the automatic approval of read-only commands: what it still approves', () => {
  it.each([
    'cat a',
    'cat -n a b | head -n 20',
    'head -20 a',
    'tail -r a',
    'tail --lines=+5 a',
    'wc -l a.txt b.txt',
    'ls -laR src',
    'ls --color=never',
    "cut -d: -f1 data.csv | tr a-z 'A-Z'",
    'tail -n 5 f | sort | uniq -c | sort -rn | head',
    "sort -t , -k 2 --key=3 data.csv",
    'uniq -c -s2 a',
    "sed -n '1,20p' f",
    "sed -n '$p' f",
    "sed -n -e '/alpha/p;/beta/,$d' -e '=' f",
    'sed -E 1q f',
    "grep -rn 'foo.*bar$' src",
    "grep -e '*' -e x a",
    "grep -r --include='*.ts' --exclude-dir=node_modules x src",
    'grep -A3 -B 2 -m1 x a 2>/dev/null',
    "rg -n --glob '*.ts' foo src",
    'rg --files --hidden',
    'rg -tts --max-depth=3 foo',
    'cat ./* src/*.ts a*',
    'cat a > /dev/null 2>&1',
    'cat < a',
    'grep x@y% a,b c:d e+f g=h',
  ])('approves %j', (command) => {
    expect(isAutoApproved(command)).toBe(true);
  });
});
