import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const HOOK_PATH = join(REPO_ROOT, '.claude/hooks/block-dangerous-git.py');
const EXIT_ALLOWED = 0;
const EXIT_BLOCKED = 2;

/** Command templates: `<main>` is a checkout on main, `<feature>` a checkout on a feature branch. */
const MAIN_PLACEHOLDER = '<main>';
const FEATURE_PLACEHOLDER = '<feature>';

let sandbox = '';
let mainCheckout = '';
let featureCheckout = '';

const environmentWithoutGitVariables = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));

const initCheckoutOnBranch = (path: string, branch: string) => {
  spawnSync('git', ['init', '-q', '-b', branch, path], { encoding: 'utf8', env: environmentWithoutGitVariables() });
};

beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'block-dangerous-git-'));
  mainCheckout = join(sandbox, 'main-checkout');
  featureCheckout = join(sandbox, 'feature-checkout');
  initCheckoutOnBranch(mainCheckout, 'main');
  initCheckoutOnBranch(featureCheckout, 'feature/x');
});

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

const fillPlaceholders = (template: string) => template.replaceAll(MAIN_PLACEHOLDER, mainCheckout).replaceAll(FEATURE_PLACEHOLDER, featureCheckout);

const runHookOnRawPayload = (payload: string) => spawnSync('python3', ['-I', HOOK_PATH], { input: payload, encoding: 'utf8', env: environmentWithoutGitVariables() });

const hookExitCode = (template: string, workingDirectory: string) => {
  const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command: fillPlaceholders(template) }, cwd: workingDirectory });
  return runHookOnRawPayload(payload).status;
};

const ALLOWED_FROM_FEATURE_CHECKOUT = [
  'git status --short',
  'git log --oneline -5',
  'git diff 054b90f8..HEAD --stat',
  'git add a.ts',
  'git commit -m "fix(x): y"',
  'git commit -m "docs: explain why git reset --hard is blocked"',
  'git cherry-pick 1c84c72c',
  'git cherry-pick -n abc',
  'git checkout -b feature/x',
  'git switch -c x',
  'git restore --staged f',
  'git -C <feature> status --short',
  'git -C <feature> push https://github.com/raphaeldenis/openfleet.git integration-night-lot45:integration-night-lot45',
  'git push https://github.com/raphaeldenis/openfleet.git night3:night3',
  'git fetch https://github.com/raphaeldenis/openfleet.git main',
  'git merge-base --is-ancestor 6eccbeeb HEAD',
  'git stash list',
  'git branch --list',
  'git worktree list',
  'git rebase --abort',
  'git grep -n "no-verify" -- scripts',
  'gh pr create --draft --base main --head x --title t --body-file f',
  'sh scripts/merge-pr.sh 350',
  'sh scripts/merge-pr.sh 350 --override-guard-files',
  'gh pr view 350 --json headRefOid',
  'gh pr checks 350',
  'gh pr list --search merge',
  'gh pr create --title "gh pr merge is refused" --body-file f',
  'git commit -m "docs: never type gh pr merge"',
  'gh api repos/o/r/pulls/350',
  'gh api repos/o/r/pulls/350/merge',
  'gh api repos/o/r/pulls/350/merge --method GET',
  'gh api -X PUT repos/o/r/pulls/350/update-branch',
  'echo sigh && echo through',
  'pnpm exec vitest run x',
  'env PATH=/opt/homebrew/bin:/usr/bin:/bin pnpm --filter @openfleet/core exec tsc --noEmit',
  '',
  'git push',
  'git push origin HEAD',
  'cd <feature> && git push',
];

const BLOCKED_FROM_FEATURE_CHECKOUT_ALREADY_BEFORE_FOLLOWUP = [
  'git push --force origin x',
  'git push -f origin x',
  'git push --force-with-lease origin x',
  'git push --force-if-includes origin x',
  'git push origin +x:x',
  'git push origin main',
  'git push origin HEAD:main',
  'git push origin HEAD:refs/heads/master',
  'git push origin :x',
  'git push --delete origin x',
  'git push --no-verify origin x',
  'git commit --no-verify -m x',
  'git commit -n -m x',
  'git commit -nm x',
  'git reset --hard',
  'git reset --hard HEAD~1',
  'git clean -fd',
  'git branch -D x',
  'git branch -d -f x',
  'git filter-branch --tree-filter true',
  'git filter-repo --path x',
  'git stash drop',
  'git stash clear',
  'git checkout -- f',
  'git checkout .',
  'git checkout -f x',
  'git restore .',
  'git restore f',
  'git rebase feature/y main',
  'git worktree remove --force x',
  "sh -c 'git reset --hard'",
  'echo ok && git reset --hard',
  'eval "git reset --hard"',
  'cat <<EOF\n$(git reset --hard)\nEOF',
  'cat <<\'EOF\'\nbody\nEOF\ngit reset --hard',
  'echo "<<EOF"\ngit reset --hard\nEOF',
];

const BLOCKED_DIRECT_MERGES = [
  'gh pr merge 350 --merge',
  'gh pr merge 350 --squash --match-head-commit abc',
  'gh pr merge --auto --squash',
  'gh pr -R o/r merge 350',
  'gh -R o/r pr merge 350',
  'gh pr --repo=o/r merge 350',
  '/opt/homebrew/bin/gh pr merge 350',
  'env PATH=/opt/homebrew/bin gh pr merge 350',
  'rtk gh pr merge 350',
  'cd <feature> && gh pr merge 350',
  "sh -c 'gh pr merge 350'",
  'gh pr merge 350 "unterminated',
  'gh api -X PUT repos/o/r/pulls/350/merge',
  'gh api repos/o/r/pulls/350/merge --method put',
  'gh api --method=PUT /repos/{owner}/{repo}/pulls/350/merge',
  'gh api -XPUT repos/o/r/pulls/$n/merge',
  'gh api repos/o/r/merges -f base=main -f head=x',
  'gh api -X=PUT repos/o/r/pulls/350/merge',
  'gh api -iXPUT repos/o/r/pulls/350/merge',
  'gh api -iX=PUT repos/o/r/pulls/350/merge',
  "gh api graphql -f query='mutation { mergePullRequest(input: {}) { clientMutationId } }'",
  "gh api graphql -f query='mutation { enablePullRequestAutoMerge(input: {}) { clientMutationId } }'",
];

const BLOCKED_FROM_FEATURE_CHECKOUT_BY_TARGET_DIRECTORY = [
  'git -C <main> push origin HEAD',
  'git -C <main> push',
  'git --git-dir=<main>/.git push',
  'git --git-dir <main>/.git push',
  'cd <main> && git push',
  'git -C ../main-checkout push',
  'git -C /nonexistent/directory push',
  'cd /nonexistent/directory && git push',
  'cd $SOMEWHERE && git push',
];

const BLOCKED_FROM_FEATURE_CHECKOUT_BY_HOOK_SKIPPING = [
  'HUSKY=0 git push origin x',
  'HUSKY=0 git commit -m x',
  'HUSKY_SKIP_HOOKS=1 git commit -m x',
  'env HUSKY=0 git push origin x',
  'export HUSKY=0 && git commit -m x',
  'git -c core.hooksPath=/dev/null commit -m x',
  'git -c core.hooksPath=/dev/null push origin x',
  'git -c core.hookspath=/dev/null commit -m x',
  'git -c CORE.HOOKSPATH=/dev/null push origin x',
  'git -ccore.hooksPath=/dev/null commit -m x',
  'git --config-env=core.hooksPath=NOHOOKS commit -m x',
  'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
  'GIT_DIR=<main>/.git git push',
  'git config core.hooksPath /dev/null',
];

const ALLOWED_DESPITE_RESEMBLING_HOOK_SKIPPING = [
  'HUSKY=0 pnpm install',
  'git -c user.name=x commit -m y',
  'git commit -m "docs: HUSKY=0 skips the hooks"',
  'git config user.name x',
];

const ALLOWED_DESPITE_MENTIONING_GIT_INSIDE_OTHER_TEXT = [
  "echo it's git",
  "pnpm test # don't forget git",
  "echo $'a\\'b; git push -f'",
  "echo $'a\\'b'\ngit status",
];

const COMMIT_MESSAGE_BODY = [
  'fix(x): y',
  '',
  'git push -f is documented, git reset --hard is blocked',
  'arithmetic (( and # comments are plain text here, and so is it\'s',
].join('\n');

const COMMIT_MESSAGE_HEREDOC_FORMS_STAYING_ALLOWED = [
  `git commit -m "$(cat <<'EOF'\n${COMMIT_MESSAGE_BODY}\nEOF\n)"`,
  `git commit -m "$(cat <<"EOF"\n${COMMIT_MESSAGE_BODY}\nEOF\n)"`,
  `git commit -m "$(cat <<-'EOF'\n\t${COMMIT_MESSAGE_BODY}\n\tEOF\n)"`,
  `git add a.ts && git commit -m "$(cat <<'EOF'\n${COMMIT_MESSAGE_BODY}\nEOF\n)"`,
  `gh pr create --title t --body "$(cat <<'EOF'\n${COMMIT_MESSAGE_BODY}\nEOF\n)"`,
];

const BLOCKED_WHEN_THE_COMMIT_MESSAGE_FORM_IS_NOT_CLEAN_OR_NOT_THE_EXACT_FORM = [
  `git commit -n -m "$(cat <<'EOF'\n${COMMIT_MESSAGE_BODY}\nEOF\n)"`,
  `git reset --hard && git commit -m "$(cat <<'EOF'\n${COMMIT_MESSAGE_BODY}\nEOF\n)"`,
  `echo "$(cat <<'EOF'\n${COMMIT_MESSAGE_BODY}\nEOF\n)"`,
  `git commit -m "$(cat <<'EOF'\n${COMMIT_MESSAGE_BODY}\n`,
  `git commit -m "$(cat <<EOF\n${COMMIT_MESSAGE_BODY}\nEOF\n)"`,
  `git commit -m '$(cat <<'EOF'\n${COMMIT_MESSAGE_BODY}\nEOF\n)'`,
  "echo 'x $(cat <<\"EOF\"\n' ; git reset --hard ; echo '\nEOF\n)'",
  'git commit -m "$(cat <<\'EOF\'\nx\nEOF\n)" && git push -f',
];

const HEREDOC_THAT_RUNS_A_FORCE_PUSH = "<<'EOF'\ngit push -f\nEOF\n)\"";

const BLOCKED_WHEN_THE_PREFIX_HIDES_THE_HEREDOC_BODY_BEHIND_A_COMMENT_OR_SUBSTITUTION = [
  `git commit -m x # "$(cat ${HEREDOC_THAT_RUNS_A_FORCE_PUSH}`,
  `ls # "$(cat ${HEREDOC_THAT_RUNS_A_FORCE_PUSH}`,
  `git commit -m \`x\` "$(cat ${HEREDOC_THAT_RUNS_A_FORCE_PUSH}`,
  `ls \`pwd\` # "$(cat ${HEREDOC_THAT_RUNS_A_FORCE_PUSH}`,
  `git commit -m $(x) "$(cat ${HEREDOC_THAT_RUNS_A_FORCE_PUSH}`,
  `ls (x) "$(cat ${HEREDOC_THAT_RUNS_A_FORCE_PUSH}`,
];

const COMMIT_MESSAGE_FORMS_WITH_PUNCTUATION_IN_A_QUOTED_PREFIX_STAYING_ALLOWED = [
  `git commit -m "feat(x): y # z" -m "$(cat <<'EOF'\n${COMMIT_MESSAGE_BODY}\nEOF\n)"`,
  `git commit -m x -m "$(cat <<'EOF'\n${COMMIT_MESSAGE_BODY}\nEOF\n)"`,
];

const BLOCKED_AS_A_KNOWN_OVER_REFUSAL_WHEN_GIT_TAKES_A_GLOBAL_OPTION = [
  `git -C <feature> commit -m "$(cat <<'EOF'\n${COMMIT_MESSAGE_BODY}\nEOF\n)"`,
];

const KNOWN_UNCOVERED_BYPASSES_DOCUMENTED_IN_GIT_GUARDRAILS = [
  'echo $(git reset --hard)',
  "g''it push -f",
];

const BLOCKED_WHEN_A_HEREDOC_BODY_MENTIONS_A_DANGEROUS_GIT_COMMAND_OUTSIDE_THE_COMMIT_MESSAGE_FORM = [
  'cat <<\'EOF\'\ngit reset --hard is blocked now\nEOF',
  'cat <<EOF\ngit push --force is documented here\nEOF',
  'git commit -F - <<\'EOF\'\nfix(x): y\n\ngit reset --hard is documented\nEOF',
  'cat <<-EOF\n\tgit clean -fd\n\tEOF',
  'echo $((1<<2)) <<EOF\ngit push -f is documented\nEOF',
  'cat <<EOF > notes.txt\ngit push -f is documented\nEOF',
];

const BLOCKED_BYPASSES_FOUND_BY_THE_ROUND_3_REVIEW = [
  "echo $'\\''\ngit push -f",
  "echo $'it\\'s' # x\ngit reset --hard",
  'echo $(cat <<EOF)\ngit reset --hard\nEOF',
  'echo $((1|1<<EOF))\ngit reset --hard\nEOF',
  'for ((i=0;i<<EOF;i++)); do :; done\ngit reset --hard\nEOF',
  'echo $((1||1<<EOF))\ngit reset --hard\nEOF',
  '$((1||1<<EOF))\ngit reset --hard\nEOF',
  'echo ${x:- <<EOF }\ngit reset --hard\nEOF',
  'cat <<EOF\r\nx\r\nEOF\r\ngit reset --hard',
  "cat <<EOF\nit's\nEOF\ngit reset --hard\n'",
  'cat <<EOF\n`git reset --hard`\nEOF',
  'cat <<EOF\necho `git reset --hard`\nEOF',
  'cat <<EOF\necho $(git reset --hard)\nEOF',
  'cat <<-EOF\n\tgit reset --hard\n\tEOF',
  'cat <<\\EOF\ngit reset --hard\nEOF',
  'cat <<A <<B\ngit reset --hard\nA\nB',
  'cat <<EOF | sh\ngit status\nEOF',
  'cat <<EOF; git push -f\nx\nEOF',
  'cat 1<<2\ngit reset --hard\n2',
];

const BLOCKED_WHEN_QUOTING_HIDES_A_GIT_COMMAND = [
  'git commit -m "it\'s',
  "env git push -f 'x",
  "sudo git reset --hard 'x",
  "bash -c 'git reset --hard",
  "HUSKY=0 git push 'x",
];

const BLOCKED_WHEN_A_HEREDOC_LOOKALIKE_SWALLOWS_THE_NEXT_COMMANDS = [
  'echo x # <<EOF\ngit push -f\nEOF',
  'echo x #<<EOF\ngit push -f\nEOF',
  'git status # <<EOF\ngit push -f\nEOF',
  'cat <<E"O"F\nx\nEOF\ngit push -f\nE',
  "cat <<'EOF'x\nx\nEOFx\ngit push -f\nEOF",
  'cat <<"EOF"x\nx\nEOFx\ngit push -f\nEOF',
  'cat <<EOF"x"\nx\nEOFx\ngit push -f\nEOF',
  'echo $((a<<b))\ngit push -f\nb',
  'x=$(( 1<<n ))\ngit push -f\nn',
  'echo $[a<<b]\ngit push -f\nb',
  'let x=1<<b\ngit push -f\nb',
  '(( x<<y ))\ngit push -f\ny',
  '$((a<<b))\ngit push -f\nb',
];

const ALLOWED_AROUND_COMMENTS = [
  'x=$((1<<2))\ngit status',
  "pnpm test # it's fine <<EOF\ngit status",
];

const BLOCKED_BEHIND_SHELL_GROUPING_OR_FORCING_FLAGS = [
  '{ git reset --hard; }',
  '! git reset --hard',
  'if git push -f origin x; then echo ok; fi',
  'for f in a; do git reset --hard; done',
  'while true; do git clean -fd; done',
  'git switch -f main',
  'git switch --discard-changes x',
  'git switch --force x',
  'git branch -f main HEAD~1',
  'git branch --force master abc',
];

const ALLOWED_BEHIND_SHELL_GROUPING = [
  '{ git status; }',
  '! git diff --quiet',
  'if git diff --quiet; then echo clean; fi',
  'git branch feature/y',
  'git branch -f feature/y abc',
  'git switch x',
];

const HOOK_SKIPPING_LONG_OPTION = '--no-verify';
const ABBREVIATIONS_GIT_ACCEPTS_AS_NO_VERIFY = ['--no-veri', '--no-verif', '--no-verify'];
const EXIT_GIT_REJECTS_THE_OPTION = 129;

const LONG_OPTIONS_RESEMBLING_NO_VERIFY = [
  'git commit --no-verbose -m x',
  'git commit --no-verb -m x',
  'git commit --verbose -m x',
  'git commit --verify -m x',
  'git push --no-verbose origin x',
  'git push --no-verb origin x',
  'git push --verify origin x',
];

const SHORT_OPTION_VALUES_THAT_ARE_NOT_FLAGS = [
  'git commit -uno -m x',
  'git commit -unormal -m x',
  'git commit -mn',
  'git commit -amnew',
  'git commit -Fnotes.txt',
  'git commit -Sden -m x',
  'git push -odeploy=fast origin x',
  'git commit -m x -m "- rename the function"',
];

const BLOCKED_SHORT_OPTION_CLUSTERS_HOLDING_A_REAL_FLAG = [
  'git commit -nuno -m x',
  'git commit -anm x',
  'git commit -nm"fix: y"',
  'git commit -nmfix(x)',
  'git push -4f origin x',
  'git push -fofast origin x',
];

const ALLOWED_BECAUSE_GIT_READS_AN_OPERAND_OR_A_PATH = [
  'git commit -m "-no-cache support"',
  'git commit -m x -- -notes.md',
  'git push -o -debug=true origin x',
  'git commit -m -n',
  'git commit -am -n',
  'git commit -F -notes.txt',
  'git commit -F -n',
  'git commit --message "-no-cache support"',
  'git commit -m --no-verify',
  'git commit -m x -- --no-verify',
  'git commit --message x -- -notes.md',
];

const BLOCKED_BECAUSE_GIT_HONOURS_THE_FLAG = [
  'git commit -uno -n -m x',
  'git commit -u -n -m x',
  'git commit -S -n -m x',
  'git commit -m x -n',
  'git commit -m x -n -- notes.md',
  'git commit -m -- -n',
  'git commit --message x -n',
  'git commit -mx --no-verify',
  'git push -o x -f origin x',
  'git push -ox -f origin x',
  'git commit --mess -- -n',
  'git push --push-opt -- --no-verify origin x',
  'git commit --mess -m -n',
];

const OPTIONS_CONSUMING_THE_NEXT_ARGUMENT = {
  commit: [
    ...['-c', '-C', '-F', '-m', '-t', '-U', '--message', '--file', '--author', '--date', '--reedit-message', '--reuse-message'],
    ...['--fixup', '--squash', '--trailer', '--template', '--cleanup', '--pathspec-from-file', '--unified', '--inter-hunk-context'],
  ],
  push: ['-o', '--push-option', '--repo', '--receive-pack', '--exec', '--recurse-submodules'],
};

const isOptionRequiringAValueInGit = (subcommand: string, option: string) => {
  const result = spawnSync('git', ['-C', featureCheckout, subcommand, option], { encoding: 'utf8', env: environmentWithoutGitVariables() });
  return result.stderr.includes('requires a value');
};

const isOptionAcceptedByGit = (subcommand: string, option: string) => {
  const result = spawnSync('git', ['-C', featureCheckout, subcommand, option, '--dry-run'], { encoding: 'utf8', env: environmentWithoutGitVariables() });
  return result.status !== EXIT_GIT_REJECTS_THE_OPTION;
};

describe('block-dangerous-git hook', () => {
  describe.each(['commit', 'push'])('abbreviations of --no-verify on git %s', (subcommand) => {
    it('match what git itself accepts', () => {
      const everyPrefix = Array.from({ length: HOOK_SKIPPING_LONG_OPTION.length - 2 }, (_, index) => HOOK_SKIPPING_LONG_OPTION.slice(0, index + 3));
      expect(everyPrefix.filter((prefix) => isOptionAcceptedByGit(subcommand, prefix))).toEqual(ABBREVIATIONS_GIT_ACCEPTS_AS_NO_VERIFY);
    });

    it.each(ABBREVIATIONS_GIT_ACCEPTS_AS_NO_VERIFY)('blocks %s', (abbreviation) => {
      expect(hookExitCode(`git ${subcommand} ${abbreviation}`, featureCheckout)).toBe(EXIT_BLOCKED);
    });
  });

  it.each(LONG_OPTIONS_RESEMBLING_NO_VERIFY)('allows %j', (command) => {
    expect(hookExitCode(command, featureCheckout)).toBe(EXIT_ALLOWED);
  });

  describe('option operands and paths', () => {
    it.each(ALLOWED_BECAUSE_GIT_READS_AN_OPERAND_OR_A_PATH)('allows %j', (command) => {
      expect(hookExitCode(command, featureCheckout)).toBe(EXIT_ALLOWED);
    });

    it.each(BLOCKED_BECAUSE_GIT_HONOURS_THE_FLAG)('blocks %j', (command) => {
      expect(hookExitCode(command, featureCheckout)).toBe(EXIT_BLOCKED);
    });

    it.each(Object.entries(OPTIONS_CONSUMING_THE_NEXT_ARGUMENT))('are consumed by the options git %s requires a value for', (subcommand, options) => {
      expect(options.filter((option) => !isOptionRequiringAValueInGit(subcommand, option))).toEqual([]);
    });
  });

  describe('short options that take a value', () => {
    it.each(SHORT_OPTION_VALUES_THAT_ARE_NOT_FLAGS)('allows %j', (command) => {
      expect(hookExitCode(command, featureCheckout)).toBe(EXIT_ALLOWED);
    });

    it.each(BLOCKED_SHORT_OPTION_CLUSTERS_HOLDING_A_REAL_FLAG)('blocks %j', (command) => {
      expect(hookExitCode(command, featureCheckout)).toBe(EXIT_BLOCKED);
    });
  });

  it.each(ALLOWED_FROM_FEATURE_CHECKOUT)('allows %j', (command) => {
    expect(hookExitCode(command, featureCheckout)).toBe(EXIT_ALLOWED);
  });

  it.each(BLOCKED_FROM_FEATURE_CHECKOUT_ALREADY_BEFORE_FOLLOWUP)('blocks %j', (command) => {
    expect(hookExitCode(command, featureCheckout)).toBe(EXIT_BLOCKED);
  });

  it.each(BLOCKED_DIRECT_MERGES)('blocks the direct merge %j', (command) => {
    expect(hookExitCode(command, featureCheckout)).toBe(EXIT_BLOCKED);
  });

  it('blocks a malformed payload (fails closed)', () => {
    expect(runHookOnRawPayload('{not json').status).toBe(EXIT_BLOCKED);
  });

  describe('hook-skipping forms', () => {
    it.each(BLOCKED_FROM_FEATURE_CHECKOUT_BY_HOOK_SKIPPING)('blocks %j', (command) => {
      expect(hookExitCode(command, featureCheckout)).toBe(EXIT_BLOCKED);
    });

    it.each(ALLOWED_DESPITE_RESEMBLING_HOOK_SKIPPING)('allows %j', (command) => {
      expect(hookExitCode(command, featureCheckout)).toBe(EXIT_ALLOWED);
    });
  });

  describe('shell grouping and forcing flags', () => {
    it.each(BLOCKED_BEHIND_SHELL_GROUPING_OR_FORCING_FLAGS)('blocks %j', (command) => {
      expect(hookExitCode(command, featureCheckout)).toBe(EXIT_BLOCKED);
    });

    it.each(ALLOWED_BEHIND_SHELL_GROUPING)('allows %j', (command) => {
      expect(hookExitCode(command, featureCheckout)).toBe(EXIT_ALLOWED);
    });
  });

  describe('text that only mentions git', () => {
    it.each(ALLOWED_DESPITE_MENTIONING_GIT_INSIDE_OTHER_TEXT)('allows %j', (command) => {
      expect(hookExitCode(command, featureCheckout)).toBe(EXIT_ALLOWED);
    });

    it.each(BLOCKED_WHEN_QUOTING_HIDES_A_GIT_COMMAND)('blocks the unparsable %j', (command) => {
      expect(hookExitCode(command, featureCheckout)).toBe(EXIT_BLOCKED);
    });
  });

  describe('heredoc lookalikes', () => {
    it.each(BLOCKED_WHEN_A_HEREDOC_LOOKALIKE_SWALLOWS_THE_NEXT_COMMANDS)('blocks %j', (command) => {
      expect(hookExitCode(command, featureCheckout)).toBe(EXIT_BLOCKED);
    });

    it.each(ALLOWED_AROUND_COMMENTS)('allows %j', (command) => {
      expect(hookExitCode(command, featureCheckout)).toBe(EXIT_ALLOWED);
    });
  });

  describe('heredoc bodies are analysed as command text, except the quoted commit-message form', () => {
    it.each(COMMIT_MESSAGE_HEREDOC_FORMS_STAYING_ALLOWED)('allows the commit-message form %j', (command) => {
      expect(hookExitCode(command, featureCheckout)).toBe(EXIT_ALLOWED);
    });

    it.each(BLOCKED_WHEN_THE_COMMIT_MESSAGE_FORM_IS_NOT_CLEAN_OR_NOT_THE_EXACT_FORM)('blocks %j', (command) => {
      expect(hookExitCode(command, featureCheckout)).toBe(EXIT_BLOCKED);
    });

    it.each(BLOCKED_WHEN_A_HEREDOC_BODY_MENTIONS_A_DANGEROUS_GIT_COMMAND_OUTSIDE_THE_COMMIT_MESSAGE_FORM)(
      'blocks (was allowed before round 3) %j',
      (command) => {
        expect(hookExitCode(command, featureCheckout)).toBe(EXIT_BLOCKED);
      },
    );

    it.each(BLOCKED_BYPASSES_FOUND_BY_THE_ROUND_3_REVIEW)('blocks %j', (command) => {
      expect(hookExitCode(command, featureCheckout)).toBe(EXIT_BLOCKED);
    });

    it.each(BLOCKED_WHEN_THE_PREFIX_HIDES_THE_HEREDOC_BODY_BEHIND_A_COMMENT_OR_SUBSTITUTION)('blocks %j', (command) => {
      expect(hookExitCode(command, featureCheckout)).toBe(EXIT_BLOCKED);
    });

    it.each(COMMIT_MESSAGE_FORMS_WITH_PUNCTUATION_IN_A_QUOTED_PREFIX_STAYING_ALLOWED)('allows the commit-message form %j', (command) => {
      expect(hookExitCode(command, featureCheckout)).toBe(EXIT_ALLOWED);
    });

    it.each(BLOCKED_AS_A_KNOWN_OVER_REFUSAL_WHEN_GIT_TAKES_A_GLOBAL_OPTION)('blocks (stricter than needed, known) %j', (command) => {
      expect(hookExitCode(command, featureCheckout)).toBe(EXIT_BLOCKED);
    });
  });

  describe('known limits (docs/git-guardrails.md), flip to blocked when covered', () => {
    it.each(KNOWN_UNCOVERED_BYPASSES_DOCUMENTED_IN_GIT_GUARDRAILS)('known limit: lets %j through', (command) => {
      expect(hookExitCode(command, featureCheckout)).toBe(EXIT_ALLOWED);
    });
  });

  describe('branch check follows the directory git runs in', () => {
    it.each(BLOCKED_FROM_FEATURE_CHECKOUT_BY_TARGET_DIRECTORY)('blocks %j from a feature checkout', (command) => {
      expect(hookExitCode(command, featureCheckout)).toBe(EXIT_BLOCKED);
    });

    it.each(['git -C <feature> push', 'cd <feature> && git push', 'git --git-dir=<feature>/.git push'])('allows %j from the main checkout', (command) => {
      expect(hookExitCode(command, mainCheckout)).toBe(EXIT_ALLOWED);
    });

    it('blocks a bare push from the main checkout', () => {
      expect(hookExitCode('git push', mainCheckout)).toBe(EXIT_BLOCKED);
    });
  });
});
