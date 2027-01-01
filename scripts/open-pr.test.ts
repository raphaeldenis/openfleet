import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const OPEN_PR = join(dirname(fileURLToPath(import.meta.url)), 'open-pr.sh');
const REFUSAL = /add or change a test/i;

const FAKE_GH = `#!/bin/sh
printf '%s\\0' "$@" >> "$FIXTURE/gh-calls"
`;

/** A `git` in front of the real one: it logs every call and serves the GitHub URL of a fetch from the bare origin. */
const GIT_STUB = `#!/bin/sh
PATH=/usr/bin:/bin
echo "$*" >> "$FIXTURE/git-calls"
is_fetch=no
for argument do
  [ "$argument" != fetch ] || is_fetch=yes
done
if [ "$is_fetch" = yes ]; then
  for argument do
    shift
    [ "$argument" != https://github.com/owner/project.git ] || argument="$FIXTURE/origin.git"
    set -- "$@" "$argument"
  done
fi
exec git "$@"
`;

const PRODUCTION_FILE = 'packages/core/src/pulley/pulley-wheel.ts';
const EXISTING_TEST = 'packages/core/src/pulley/pulley-brake.test.ts';
const EXISTING_TEST_CONTENT = "it('brakes', () => {\n  expect(brake()).toBe(true);\n});\n";

const RUST_FILE = 'apps/desktop/src-tauri/src/pulley.rs';
const RUST_SOURCE = `pub fn wheel_turns() -> u32 {
    1
}

#[cfg(test)]
pub fn spare_wheel() {}

pub fn wheel_teeth() -> u32 {
    8
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn turns_once() {
        assert_eq!(wheel_turns(), 1);
    }

    #[test]
    fn has_teeth() {
        assert_eq!(wheel_teeth(), 8);
    }
}
`;

let fixture: string;
let repo: string;

const cleanEnv = () => {
  const inherited = Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_') && !key.startsWith('OPENFLEET_'));
  return {
    ...Object.fromEntries(inherited),
    HOME: fixture,
    FIXTURE: fixture,
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_CONFIG_NOSYSTEM: '1',
    XDG_CONFIG_HOME: join(fixture, 'xdg'),
    PATH: `${join(fixture, 'bin')}:/usr/bin:/bin`,
  };
};

const git = (...args: string[]): string => {
  const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];
  const result = spawnSync('/usr/bin/env', ['git', ...identity, ...args], { cwd: repo, encoding: 'utf8', env: cleanEnv() });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
};

const writeRepoFile = (path: string, content = `${path}\n`) => {
  mkdirSync(join(repo, dirname(path)), { recursive: true });
  writeFileSync(join(repo, path), content);
};

const commitAll = (message: string) => {
  git('add', '-A');
  git('commit', '-q', '-m', message);
};

const startBranch = (name: string, from = 'main') => git('checkout', '-q', '-b', name, from);

const publish = (branch: string) => git('push', '-q', 'origin', branch);

/** Cuts `branch` from main, commits a production change plus what `change` does, and publishes it. */
const publishBranch = (branch: string, change: () => void = () => undefined) => {
  startBranch(branch);
  writeRepoFile(PRODUCTION_FILE, 'export const turns = 2;\n');
  change();
  commitAll('work');
  publish(branch);
};

const editRustFile = (from: string, to: string) => writeRepoFile(RUST_FILE, RUST_SOURCE.replace(from, to));

const moveRustFile = (change: (source: string) => string = (source) => source) => {
  const movedFile = 'apps/desktop/src-tauri/src/wheel.rs';
  git('mv', RUST_FILE, movedFile);
  writeRepoFile(movedFile, change(RUST_SOURCE));
};
const changeCode = (source: string) => source.replace('    1\n', '    2\n');
const changeModTests = (source: string) => source.replace('wheel_turns(), 1', 'wheel_turns(), 2');

const logged = (name: string) => (existsSync(join(fixture, name)) ? readFileSync(join(fixture, name), 'utf8') : '');

const openPr = ({ head, base = 'main', cwd = repo, extraArgs = [] }: { head: string; base?: string; cwd?: string; extraArgs?: string[] }) => {
  const bodyFile = join(fixture, 'body.md');
  const prArgs = ['--repo', 'owner/project', '--title', 'fix: pulley', '--body-file', bodyFile, '--base', base, '--head', head];
  const result = spawnSync('/bin/bash', [OPEN_PR, ...prArgs, ...extraArgs], { cwd, encoding: 'utf8', env: cleanEnv() });
  return {
    status: result.status,
    stderr: result.stderr,
    ghCall: logged('gh-calls').split('\0').slice(0, -1),
    expectedGhCall: ['pr', 'create', ...prArgs],
  };
};

const expectOpened = (result: ReturnType<typeof openPr>) => {
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  expect(result.ghCall).toEqual(result.expectedGhCall);
};

const expectRefused = (result: ReturnType<typeof openPr>, reason: RegExp = REFUSAL) => {
  expect(result.stderr).toMatch(reason);
  expect(result.status).toBe(2);
  expect(result.ghCall).toEqual([]);
};

beforeEach(() => {
  fixture = mkdtempSync(join(tmpdir(), 'open-pr-'));
  repo = join(fixture, 'repo');
  mkdirSync(join(fixture, 'bin'));
  mkdirSync(repo);
  writeFileSync(join(fixture, 'body.md'), 'PR description');
  writeFileSync(join(fixture, 'bin/gh'), FAKE_GH);
  chmodSync(join(fixture, 'bin/gh'), 0o755);
  writeFileSync(join(fixture, 'bin/git'), GIT_STUB);
  chmodSync(join(fixture, 'bin/git'), 0o755);
  git('init', '-q', '--bare', '-b', 'main', join(fixture, 'origin.git'));
  git('init', '-q', '-b', 'main');
  writeRepoFile(PRODUCTION_FILE, 'export const turns = 1;\n');
  writeRepoFile(EXISTING_TEST, EXISTING_TEST_CONTENT);
  writeRepoFile(RUST_FILE, RUST_SOURCE);
  commitAll('base');
  git('remote', 'add', 'origin', join(fixture, 'origin.git'));
  publish('main');
});

afterEach(() => {
  rmSync(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('open-pr.sh on a fix/ branch', () => {
  it('refuses production code alone and says what to do', () => {
    publishBranch('fix/wheel');

    const result = openPr({ head: 'fix/wheel' });

    expectRefused(result);
    for (const step of ['commit', 'push', 'chore/', 'docs/']) expect(result.stderr).toContain(step);
  });

  it('reads the fix/ prefix without letter case', () => {
    publishBranch('Fix/wheel');

    expectRefused(openPr({ head: 'Fix/wheel' }));
  });

  it.each([
    'packages/core/src/pulley/pulley-wheel.test.ts',
    'packages/shared/src/pulley-format.test.ts',
    'scripts/pulley-report.test.ts',
    'apps/web/src/app/pulley/pulley.component.spec.ts',
    'e2e/pulley.spec.ts',
    'packages/core/src/pulley/roue à dents.test.ts',
    'apps/desktop/src-tauri/src/pulley_test.rs',
  ])('opens the PR when the branch adds %s', (testFile) => {
    publishBranch('fix/wheel', () => writeRepoFile(testFile));

    expectOpened(openPr({ head: 'fix/wheel' }));
  });

  it('opens the PR when the branch changes an existing test', () => {
    publishBranch('fix/wheel', () => writeRepoFile(EXISTING_TEST, `${EXISTING_TEST_CONTENT}it('holds', () => {});\n`));

    expectOpened(openPr({ head: 'fix/wheel' }));
  });

  it('opens the PR when the branch renames a test and changes it', () => {
    publishBranch('fix/wheel', () => {
      git('mv', EXISTING_TEST, 'packages/core/src/pulley/pulley-stop.test.ts');
      writeRepoFile('packages/core/src/pulley/pulley-stop.test.ts', `${EXISTING_TEST_CONTENT}it('holds', () => {});\n`);
    });

    expectOpened(openPr({ head: 'fix/wheel' }));
  });

  it.each([
    { label: 'only deletes a test', change: () => git('rm', '-q', EXISTING_TEST) },
    { label: 'only renames a test', change: () => git('mv', EXISTING_TEST, 'packages/core/src/pulley/pulley-stop.test.ts') },
    { label: 'only adds a testkit', change: () => writeRepoFile('packages/core/src/testing/pulley-testkit.ts') },
    { label: 'only adds a fixture', change: () => writeRepoFile('packages/core/src/pulley/fixtures/pulley.json') },
    { label: 'only adds e2e support', change: () => writeRepoFile('e2e/support/pulley-support.ts') },
    { label: 'only changes a test setup', change: () => writeRepoFile('apps/web/src/test-setup.ts') },
    { label: 'only adds a live test', change: () => writeRepoFile('packages/core/src/pulley/pulley.live.test.ts') },
    { label: 'only adds a Rust file under src-tauri/tests', change: () => writeRepoFile('apps/desktop/src-tauri/tests/pulley.rs') },
    {
      label: 'adds a test and removes it in a later commit',
      change: () => {
        writeRepoFile('scripts/pulley-report.test.ts');
        commitAll('add a test');
        git('rm', '-q', 'scripts/pulley-report.test.ts');
      },
    },
  ])('refuses a branch that $label', ({ change }) => {
    publishBranch('fix/wheel', change);

    expectRefused(openPr({ head: 'fix/wheel' }));
  });

  it.each([
    { label: 'changes a line of mod tests', change: () => editRustFile('wheel_turns(), 1', 'wheel_turns(), 2') },
    { label: 'changes code and mod tests', change: () => writeRepoFile(RUST_FILE, RUST_SOURCE.replace('    1\n', '    2\n').replace('wheel_turns(), 1', 'wheel_turns(), 2')) },
    { label: 'adds a file holding a mod tests', change: () => writeRepoFile('apps/desktop/src-tauri/src/rope.rs', RUST_SOURCE) },
    { label: 'renames a file and changes its code and mod tests', change: () => moveRustFile((source) => changeModTests(changeCode(source))) },
  ])('opens the PR when a Rust fix $label', ({ change }) => {
    publishBranch('fix/wheel', change);

    expectOpened(openPr({ head: 'fix/wheel' }));
  });

  it.each([
    { label: 'only changes code above mod tests', change: () => editRustFile('    1\n', '    2\n') },
    { label: 'only changes code between an earlier cfg(test) and mod tests', change: () => editRustFile('    8\n}', '    9\n}') },
    { label: 'only removes a test from mod tests', change: () => editRustFile('\n    #[test]\n    fn has_teeth() {\n        assert_eq!(wheel_teeth(), 8);\n    }\n', '') },
    { label: 'only adds a mod tests outside the desktop sources', change: () => writeRepoFile('tools/pulley/src/rope.rs', RUST_SOURCE) },
    { label: 'renames a file and changes only code above mod tests', change: () => moveRustFile(changeCode) },
    { label: 'only renames a file', change: () => moveRustFile() },
    { label: 'only adds a file without a mod tests', change: () => writeRepoFile('apps/desktop/src-tauri/src/rope.rs', 'pub fn knots() -> u32 {\n    3\n}\n') },
  ])('refuses a Rust fix that $label', ({ change }) => {
    publishBranch('fix/wheel', change);

    expectRefused(openPr({ head: 'fix/wheel' }));
  });

  it('ignores the test that arrived by merging a base newer than the local origin/main', () => {
    const staleBase = git('rev-parse', 'main');
    writeRepoFile('packages/core/src/pulley/other-work.test.ts');
    commitAll('another fix with its test');
    publish('main');
    const newerBase = git('rev-parse', 'main');
    git('reset', '-q', '--hard', staleBase);
    git('update-ref', 'refs/remotes/origin/main', staleBase);
    publishBranch('fix/wheel');
    git('merge', '-q', '--no-edit', newerBase);
    publish('fix/wheel');

    expectRefused(openPr({ head: 'fix/wheel' }));
  });

  describe('against a base other than main', () => {
    beforeEach(() => {
      startBranch('release/pulley');
      writeRepoFile('packages/core/src/pulley/released.test.ts');
      commitAll('released with its test');
      publish('release/pulley');
    });

    const publishFixOfRelease = (change: () => void) => {
      startBranch('fix/wheel', 'release/pulley');
      writeRepoFile(PRODUCTION_FILE, 'export const turns = 2;\n');
      change();
      commitAll('work');
      publish('fix/wheel');
    };

    it('ignores a test that base already holds', () => {
      publishFixOfRelease(() => undefined);

      expectRefused(openPr({ head: 'fix/wheel', base: 'release/pulley' }));
    });

    it('opens the PR when the branch adds a test of its own', () => {
      publishFixOfRelease(() => writeRepoFile('scripts/pulley-report.test.ts'));

      expectOpened(openPr({ head: 'fix/wheel', base: 'release/pulley' }));
    });
  });

  describe('when another branch is checked out', () => {
    const addTest = () => writeRepoFile('scripts/pulley-report.test.ts');

    it('refuses a head without a test, whatever the checked out branch holds', () => {
      publishBranch('fix/wheel');
      startBranch('feat/rope', 'fix/wheel');
      addTest();
      commitAll('a test on another branch');

      expectRefused(openPr({ head: 'fix/wheel' }));
    });

    it('opens the PR of a head with a test, whatever the checked out branch lacks', () => {
      publishBranch('fix/wheel', addTest);
      git('checkout', '-q', 'main');

      expectOpened(openPr({ head: 'fix/wheel' }));
    });

    it('reads the mod tests of the head, not those of the checked out branch', () => {
      publishBranch('fix/wheel', () => editRustFile('wheel_turns(), 1', 'wheel_turns(), 2'));
      git('checkout', '-q', 'main');

      expectOpened(openPr({ head: 'fix/wheel' }));
    });

    it('ignores a mod tests change that only the checked out branch holds', () => {
      publishBranch('fix/wheel', () => writeRepoFile(RUST_FILE, changeCode(RUST_SOURCE)));
      startBranch('feat/rope', 'fix/wheel');
      writeRepoFile(RUST_FILE, changeModTests(changeCode(RUST_SOURCE)));
      commitAll('a Rust test on another branch');

      expectRefused(openPr({ head: 'fix/wheel' }));
    });
  });

  describe('from a directory other than the worktree', () => {
    const openFromElsewhere = () => openPr({ head: 'fix/wheel', cwd: fixture, extraArgs: ['--worktree', repo] });

    it('opens the PR when the worktree branch brings a test', () => {
      publishBranch('fix/wheel', () => writeRepoFile('scripts/pulley-report.test.ts'));

      expectOpened(openFromElsewhere());
    });

    it('refuses when the worktree branch brings none', () => {
      publishBranch('fix/wheel');

      expectRefused(openFromElsewhere());
    });
  });

  describe('when the branch cannot be compared to its base', () => {
    const addTest = () => writeRepoFile('scripts/pulley-report.test.ts');

    it('refuses a base GitHub does not have', () => {
      publishBranch('fix/wheel', addTest);

      expectRefused(openPr({ head: 'fix/wheel', base: 'release/absent' }), /cannot fetch release\/absent/i);
    });

    it('refuses when the repository cannot be reached', () => {
      publishBranch('fix/wheel', addTest);
      rmSync(join(fixture, 'origin.git'), { recursive: true });

      expectRefused(openPr({ head: 'fix/wheel' }), /cannot fetch main/i);
    });

    it('refuses when git config rewrites the GitHub URL', () => {
      publishBranch('fix/wheel', addTest);
      git('config', `url.${join(fixture, 'origin.git')}.insteadOf`, 'https://github.com/owner/project.git');

      expectRefused(openPr({ head: 'fix/wheel' }), /insteadOf/);
    });

    it('refuses a branch sharing no history with its base', () => {
      git('checkout', '-q', '--orphan', 'fix/wheel');
      addTest();
      commitAll('unrelated history');
      publish('fix/wheel');

      expectRefused(openPr({ head: 'fix/wheel' }), /cannot list the files/i);
    });
  });

  it.each([
    { label: 'opens', change: () => writeRepoFile('scripts/pulley-report.test.ts'), status: 0 },
    { label: 'refuses', change: () => undefined, status: 2 },
  ])('leaves no ref behind when it $label the PR', ({ change, status }) => {
    publishBranch('fix/wheel', change);
    const refsBefore = git('for-each-ref');

    const result = openPr({ head: 'fix/wheel' });

    expect(result.status).toBe(status);
    expect(git('for-each-ref')).toBe(refsBefore);
  });
});

describe('open-pr.sh on another branch', () => {
  it.each(['chore/wheel', 'docs/wheel', 'feat/fix/wheel', 'fixes/wheel', 'fix-wheel'])('opens the PR of %s without a test and without reading the base', (branch) => {
    publishBranch(branch);
    rmSync(join(fixture, 'origin.git'), { recursive: true });

    expectOpened(openPr({ head: branch }));
    expect(logged('git-calls')).not.toMatch(/\b(fetch|diff|ls-remote)\b/);
  });
});
