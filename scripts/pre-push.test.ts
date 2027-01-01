import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const LIB = join(dirname(fileURLToPath(import.meta.url)), 'pre-push-lib.sh');
const ZEROS = '0'.repeat(40);

const cleanEnv = (extra: Record<string, string> = {}) => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith('GIT_') && !key.startsWith('OPENFLEET_')) env[key] = value;
  }
  return { ...env, ...extra };
};

let repo: string;

/** A git child may still be writing under the fixture (auto gc, index refresh) when the test ends; rmSync retries ENOTEMPTY instead of failing the hook. */
const removeFixtureTree = (directory: string) => rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

const git = (...args: string[]): string => {
  const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8', env: cleanEnv() });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
};

const commitFiles = (...paths: string[]): string => {
  for (const path of paths) {
    mkdirSync(join(repo, dirname(path)), { recursive: true });
    writeFileSync(join(repo, path), `${path} ${Math.random()}\n`);
  }
  git('add', '-A');
  git('commit', '-m', `touch ${paths.join(',')}`);
  return git('rev-parse', 'HEAD');
};

const runLibCapturingAll = (script: string, { stdin = '', env = {} }: { stdin?: string; env?: Record<string, string> } = {}) => {
  const result = spawnSync('/bin/sh', ['-c', `. "${LIB}"; ${script}`], { cwd: repo, input: stdin, encoding: 'utf8', env: cleanEnv(env) });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
};

const runLib = (script: string, { stdin = '', env = {} }: { stdin?: string; env?: Record<string, string> } = {}): string[] => {
  const result = runLibCapturingAll(script, { stdin, env });
  if (result.status !== 0) throw new Error(`sh failed: ${result.stderr}`);
  return result.stdout.split('\n').filter(Boolean);
};

const pushLine = ({ localRef = 'refs/heads/feature', localSha, remoteRef = 'refs/heads/feature', remoteSha = ZEROS }: { localRef?: string; localSha: string; remoteRef?: string; remoteSha?: string }) => `${localRef} ${localSha} ${remoteRef} ${remoteSha}\n`;

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'pre-push-lib-'));
  git('init', '-q', '-b', 'main');
  const mainSha = commitFiles('README.md');
  git('update-ref', 'refs/remotes/origin/main', mainSha);
  git('checkout', '-q', '-b', 'feature');
});

afterEach(() => {
  removeFixtureTree(repo);
});

describe('require_cargo', () => {
  let emptyBin: string;

  beforeEach(() => {
    emptyBin = mkdtempSync(join(tmpdir(), 'pre-push-nocargo-'));
  });

  afterEach(() => {
    removeFixtureTree(emptyBin);
  });

  it('fails with a message saying how to install Rust when cargo is not on the PATH', () => {
    const { status, stderr } = runLibCapturingAll('require_cargo', { env: { PATH: emptyBin } });

    expect(status).toBe(1);
    expect(stderr).toContain('cargo is not installed: install Rust (rustup)');
  });

  it('succeeds silently when cargo is on the PATH', () => {
    writeFileSync(join(emptyBin, 'cargo'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(emptyBin, 'cargo'), 0o755);

    const { status, stderr } = runLibCapturingAll('require_cargo', { env: { PATH: emptyBin } });

    expect(status).toBe(0);
    expect(stderr).toBe('');
  });
});

describe('untracked_test_inputs', () => {
  it('lists untracked files under packages, apps and scripts', () => {
    mkdirSync(join(repo, 'packages/core/src'), { recursive: true });
    writeFileSync(join(repo, 'packages/core/src/forgotten.ts'), 'x\n');
    mkdirSync(join(repo, 'scripts'), { recursive: true });
    writeFileSync(join(repo, 'scripts/helper.sh'), 'x\n');

    expect(runLib('untracked_test_inputs')).toEqual(['packages/core/src/forgotten.ts', 'scripts/helper.sh']);
  });

  it('ignores gitignored files and untracked files outside the test directories', () => {
    commitFiles('.gitignore');
    writeFileSync(join(repo, '.gitignore'), 'dist/\n');
    mkdirSync(join(repo, 'apps/desktop/dist'), { recursive: true });
    writeFileSync(join(repo, 'apps/desktop/dist/main.js'), 'x\n');
    writeFileSync(join(repo, 'notes.md'), 'x\n');

    expect(runLib('untracked_test_inputs')).toEqual([]);
  });

  it('prints a path with a space unquoted', () => {
    mkdirSync(join(repo, 'apps'), { recursive: true });
    writeFileSync(join(repo, 'apps/my file.ts'), 'x\n');

    expect(runLib('untracked_test_inputs')).toEqual(['apps/my file.ts']);
  });
});

describe('uncommitted_test_inputs', () => {
  it('lists tracked files modified in the working tree under the test directories', () => {
    commitFiles('packages/core/src/a.ts', 'docs/b.md');
    writeFileSync(join(repo, 'packages/core/src/a.ts'), 'changed\n');
    writeFileSync(join(repo, 'docs/b.md'), 'changed\n');

    expect(runLib('uncommitted_test_inputs')).toEqual(['packages/core/src/a.ts']);
  });

  it('ignores untracked files', () => {
    mkdirSync(join(repo, 'apps'), { recursive: true });
    writeFileSync(join(repo, 'apps/new.ts'), 'x\n');

    expect(runLib('uncommitted_test_inputs')).toEqual([]);
  });
});

describe('claude_free_core_tests', () => {
  let fakeBin: string;

  const installFakeTool = (name: string, body: string) => {
    writeFileSync(join(fakeBin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(fakeBin, name), 0o755);
  };

  const installFakePnpm = ({ versionExitCode, suiteExitCode }: { versionExitCode: number; suiteExitCode: number }) => {
    installFakeTool('node', 'exit 0');
    installFakeTool('pnpm', `[ "$1" = "--version" ] && exit ${versionExitCode}\necho "suite args=$* tmpdir=$TMPDIR corepack=$COREPACK_ENABLE_DOWNLOAD_PROMPT verifydeps=$PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN claude=$(command -v claude)"\nexit ${suiteExitCode}`);
  };

  const runClaudeFreeCoreTests = (prefix = '') => runLibCapturingAll(`${prefix}claude_free_core_tests`, { env: { PATH: `${fakeBin}:/usr/bin:/bin` } });

  beforeEach(() => {
    fakeBin = mkdtempSync(join(tmpdir(), 'pre-push-fakebin-'));
  });

  afterEach(() => {
    removeFixtureTree(fakeBin);
  });

  it('runs the core suite in a minimal environment without claude and without corepack prompts', () => {
    installFakePnpm({ versionExitCode: 0, suiteExitCode: 0 });

    const { status, stdout } = runClaudeFreeCoreTests();

    expect(status).toBe(0);
    expect(stdout).toContain('suite args=--filter @openfleet/core test');
    expect(stdout).toContain('corepack=0');
    expect(stdout).toContain('claude=\n');
  });

  it('tells pnpm never to install before the suite: the empty HOME points at a store the node_modules were not linked from', () => {
    installFakePnpm({ versionExitCode: 0, suiteExitCode: 0 });

    const { stdout } = runClaudeFreeCoreTests();

    expect(stdout).toContain('verifydeps=false');
  });

  it('fails with a clear message when pnpm is not installed at all', () => {
    installFakeTool('node', 'exit 0');

    const { status, stdout, stderr } = runClaudeFreeCoreTests();

    expect(status).toBe(1);
    expect(stdout).not.toContain('suite args');
    expect(stderr).toContain('pre-push: pnpm is not installed: the core tests cannot run');
  });

  it('skips with a warning instead of failing when pnpm cannot run in the minimal environment', () => {
    installFakePnpm({ versionExitCode: 1, suiteExitCode: 1 });

    const { status, stdout, stderr } = runClaudeFreeCoreTests();

    expect(status).toBe(0);
    expect(stdout).not.toContain('suite args');
    expect(stderr).toContain('pnpm cannot run in a minimal PATH here: claude-free check skipped');
  });

  it('blames neither claude nor anything specific when the suite fails', () => {
    installFakePnpm({ versionExitCode: 0, suiteExitCode: 1 });

    const { status, stderr } = runClaudeFreeCoreTests();

    expect(status).toBe(1);
    expect(stderr).toContain('the core tests fail without claude on the PATH (a test may depend on claude being installed, or on TMPDIR/HOME): see the output above');
    expect(stderr).not.toContain('depends on claude being installed: CI');
  });

  it('gives the suite an absolute TMPDIR when the caller has none', () => {
    installFakePnpm({ versionExitCode: 0, suiteExitCode: 0 });

    const { stdout } = runClaudeFreeCoreTests('unset TMPDIR; ');

    expect(stdout).toMatch(/tmpdir=\/\S+/);
  });
});

describe('pre-push gate', () => {
  const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
  const CUT_OFF_LINE = 'e2e : non joué, coupé par le réglage du dépôt';
  let fakeBin: string;

  const writeRepoFile = (path: string, content: string) => {
    mkdirSync(join(repo, dirname(path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  };

  const installFakeTool = (name: string, body: string) => {
    writeFileSync(join(fakeBin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(fakeBin, name), 0o755);
  };

  const installHook = ({ e2eSetting }: { e2eSetting: string }) => {
    for (const script of ['pre-push.sh', 'pre-push-lib.sh']) writeRepoFile(`scripts/${script}`, readFileSync(join(SCRIPTS_DIR, script), 'utf8'));
    writeRepoFile('.husky/pre-push', readFileSync(join(SCRIPTS_DIR, '..', '.husky', 'pre-push'), 'utf8'));
    writeRepoFile('scripts/pre-push.conf', e2eSetting);
    writeRepoFile('scripts/release/node-version.txt', '26.13.0\n');
    writeRepoFile('apps/desktop/src-tauri/Cargo.toml', 'rust-version = "1.88.0"\n');
    writeRepoFile('scripts/cargo-clippy.sh', 'exit 0\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'install hook');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  };

  const MANUAL_CALL = ['scripts/pre-push.sh'];
  const CALL_BY_GIT_PUSH = ['.husky/pre-push', 'origin', 'git@example.com:owner/repo.git'];

  const pushDocumentationOnly = ({ env = {}, dryRun = '1', call = MANUAL_CALL, beforeRun }: { env?: Record<string, string>; dryRun?: string; call?: string[]; beforeRun?: (headSha: string) => string | undefined } = {}) => {
    const headSha = commitFiles('docs/a.md');
    const localSha = beforeRun?.(headSha) ?? headSha;
    const result = spawnSync('/bin/sh', call, {
      cwd: repo,
      input: pushLine({ localSha }),
      encoding: 'utf8',
      env: cleanEnv({ PATH: `${fakeBin}:/usr/bin:/bin`, HOME: fakeBin, OPENFLEET_FORBIDDEN_NAMES_FILE: join(fakeBin, 'no-list'), OPENFLEET_PREPUSH_DRYRUN: dryRun, ...env }),
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };

  beforeEach(() => {
    fakeBin = mkdtempSync(join(tmpdir(), 'pre-push-gate-'));
    installFakeTool('node', 'echo 26.13.0');
    for (const tool of ['cargo', 'rustup', 'pnpm']) installFakeTool(tool, 'exit 0');
  });

  afterEach(() => {
    removeFixtureTree(fakeBin);
  });

  it.each([
    'pnpm install --frozen-lockfile',
    'pnpm --filter @openfleet/desktop build',
    'cargo +1.88.0 test --locked',
    'clippy --locked',
    'pnpm e2e',
  ])('plans "%s" for a documentation-only push', (command) => {
    installHook({ e2eSetting: '' });

    const { status, stdout } = pushDocumentationOnly();

    expect(status).toBe(0);
    expect(stdout).toContain(command);
  });

  it('prints the cut-off instead of running the e2e when the repository setting turns it off', () => {
    installHook({ e2eSetting: '# reason\nE2E=off\n' });

    const { status, stdout } = pushDocumentationOnly();

    expect(status).toBe(0);
    expect(stdout).toContain(CUT_OFF_LINE);
    expect(stdout).not.toContain('pnpm e2e');
    expect(stdout).toContain('cargo +1.88.0 test --locked');
  });

  it('runs the e2e despite the cut-off when OPENFLEET_PREPUSH_E2E=1', () => {
    installHook({ e2eSetting: 'E2E=off\n' });

    const { stdout } = pushDocumentationOnly({ env: { OPENFLEET_PREPUSH_E2E: '1' } });

    expect(stdout).toContain('pnpm e2e');
    expect(stdout).not.toContain(CUT_OFF_LINE);
  });

  it('runs the e2e when only OPENFLEET_PREPUSH_E2E=0 asks to skip it', () => {
    installHook({ e2eSetting: '' });

    const { stdout } = pushDocumentationOnly({ env: { OPENFLEET_PREPUSH_E2E: '0' } });

    expect(stdout).toContain('pnpm e2e');
  });

  it('aborts on a failing step without suggesting to bypass the hook', () => {
    installHook({ e2eSetting: 'E2E=off\n' });
    installFakeTool('pnpm', 'exit 1');

    const { status, stderr } = pushDocumentationOnly({ dryRun: '0' });

    expect(status).toBe(1);
    expect(stderr).toContain("failed at step 'install' — push aborted");
    expect(stderr).not.toContain('no-verify');
  });

  it('runs the steps on a git push even when OPENFLEET_PREPUSH_DRYRUN=1 is in the environment', () => {
    installHook({ e2eSetting: 'E2E=off\n' });
    installFakeTool('pnpm', 'exit 1');

    const { status, stdout, stderr } = pushDocumentationOnly({ call: CALL_BY_GIT_PUSH });

    expect(status).toBe(1);
    expect(stderr).toContain("failed at step 'install' — push aborted");
    expect(stdout).not.toContain('(dry run)');
    expect(stdout).toContain('OPENFLEET_PREPUSH_DRYRUN ignored');
  });

  it('never mentions a bypass in the hook sources', () => {
    const sources = ['pre-push.sh', 'pre-push-lib.sh'].map((script) => readFileSync(join(SCRIPTS_DIR, script), 'utf8')).join('\n');

    expect(sources).not.toContain('no-verify');
  });

  it('runs the e2e when the repository has no settings file', () => {
    installHook({ e2eSetting: '' });
    unlinkSync(join(repo, 'scripts/pre-push.conf'));

    const { stdout } = pushDocumentationOnly();

    expect(stdout).toContain('pnpm e2e');
  });

  describe('proof file', () => {
    const proofPath = (sha: string) => join(repo, '.git/openfleet-proofs', sha);
    const readProof = () => readFileSync(proofPath(git('rev-parse', 'HEAD')), 'utf8');
    const hasProofForHead = () => existsSync(proofPath(git('rev-parse', 'HEAD')));
    const gitPush = (options: Parameters<typeof pushDocumentationOnly>[0] = {}) => pushDocumentationOnly({ dryRun: '0', call: CALL_BY_GIT_PUSH, ...options });

    it('records the sha, its tree, the date, origin/main and every step of a green push', () => {
      installHook({ e2eSetting: 'E2E=off\n' });

      const { status } = gitPush();

      expect(status).toBe(0);
      const proof = readProof();
      expect(proof).toContain(`sha: ${git('rev-parse', 'HEAD')}\n`);
      expect(proof).toContain(`tree: ${git('rev-parse', 'HEAD^{tree}')}\n`);
      expect(proof).toContain(`origin-main: ${git('rev-parse', 'origin/main')}\n`);
      expect(proof).toMatch(/^date: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/m);
      for (const step of ['install', 'architecture', 'lint', 'typecheck', 'desktop build', 'root tests', 'desktop tests', 'Rust test toolchain', 'Rust clippy toolchain', 'cargo test', 'cargo clippy']) {
        expect(proof).toMatch(new RegExp(`^step: ${step} \\| ok \\| \\d+s$`, 'm'));
      }
      expect(proof).toContain('not-run: e2e | coupé par le réglage du dépôt\n');
      expect(proof).toContain('not-run: core tests without claude | claude is not installed\n');
      expect(proof).not.toMatch(/^step: e2e/m);
    });

    it('records the core tests as not run when pnpm cannot run in the minimal environment', () => {
      installHook({ e2eSetting: '' });
      installFakeTool('claude', 'exit 0');
      installFakeTool('pnpm', '[ "$1" = "--version" ] && exit 1\nexit 0');

      gitPush();

      expect(readProof()).toContain('not-run: core tests without claude | pnpm cannot run in a minimal PATH\n');
      expect(readProof()).toMatch(/^step: e2e \| ok \| \d+s$/m);
    });

    it('is written in the common git directory when the push comes from a linked worktree', () => {
      installHook({ e2eSetting: '' });
      const linkedWorktree = join(fakeBin, 'linked');
      git('worktree', 'add', '-q', '-b', 'linked', linkedWorktree);
      const sha = git('rev-parse', 'linked');

      const result = spawnSync('/bin/sh', CALL_BY_GIT_PUSH, { cwd: linkedWorktree, input: pushLine({ localSha: sha }), encoding: 'utf8', env: cleanEnv({ PATH: `${fakeBin}:/usr/bin:/bin`, HOME: fakeBin, OPENFLEET_FORBIDDEN_NAMES_FILE: join(fakeBin, 'no-list') }) });

      expect(result.status).toBe(0);
      expect(existsSync(proofPath(sha))).toBe(true);
    });

    it('is not written by a dry run', () => {
      installHook({ e2eSetting: '' });

      pushDocumentationOnly();

      expect(hasProofForHead()).toBe(false);
    });

    const toolCallsLog = () => join(fakeBin, 'tool-calls.log');
    const recordToolCalls = () => {
      for (const tool of ['pnpm', 'cargo', 'rustup']) installFakeTool(tool, `echo "${tool} $*" >>"${toolCallsLog()}"`);
    };
    const toolCalls = () => (existsSync(toolCallsLog()) ? readFileSync(toolCallsLog(), 'utf8') : '');

    it('refuses a push of HEAD from a dirty tree before any step, counting the paths without naming them', () => {
      installHook({ e2eSetting: '' });
      commitFiles('packages/core/src/tracked.ts');
      recordToolCalls();

      const { status, stdout, stderr } = gitPush({
        beforeRun: () => {
          writeRepoFile('packages/core/src/tracked.ts', 'changed\n');
          writeRepoFile('notes-zorblax.txt', 'x\n');
          writeRepoFile('drafts/first-zorblax.txt', 'x\n');
          writeRepoFile('drafts/second-zorblax.txt', 'x\n');
          return undefined;
        },
      });

      expect(status).toBe(1);
      expect(stderr).toContain('no proof written: the working tree is not clean (4 paths) — push aborted');
      expect(stdout + stderr).not.toMatch(/tracked\.ts|zorblax|drafts/);
      expect(stdout + stderr).not.toContain('step skipped');
      expect(toolCalls()).toBe('');
      expect(hasProofForHead()).toBe(false);
    });

    it('ends the dirty-tree refusal with the way out that loses nothing', () => {
      installHook({ e2eSetting: '' });

      const { stderr } = gitPush({ beforeRun: () => void writeRepoFile('notes.txt', 'x\n') });

      expect(stderr.trimEnd().endsWith('Commit what belongs to this push; stash the rest, or move untracked files under .scratch/ (.scratch/ is deleted with the worktree). Delete or discard nothing to pass.')).toBe(true);
    });

    it('refuses a push of HEAD before any step when the state of the working tree cannot be read', () => {
      installHook({ e2eSetting: '' });
      recordToolCalls();

      const { status, stdout, stderr } = gitPush({ beforeRun: () => void writeRepoFile('.git/index', 'not an index\n') });

      expect(status).toBe(1);
      expect(stderr.trimEnd().endsWith('no proof written: the state of the working tree cannot be read — push aborted. Delete or discard nothing to pass; tell a human.')).toBe(true);
      expect(stdout + stderr).not.toContain('paths)');
      expect(toolCalls()).toBe('');
      expect(hasProofForHead()).toBe(false);
    });

    it('runs every step and writes the proof for a push of HEAD from a clean tree', () => {
      installHook({ e2eSetting: '' });
      recordToolCalls();

      const { status, stdout, stderr } = gitPush();

      expect(status).toBe(0);
      expect(stderr).not.toContain('not clean');
      expect(stdout).toContain('proof written for');
      expect(toolCalls()).toContain('pnpm test\n');
      expect(toolCalls()).toContain('pnpm e2e\n');
    });

    it('runs every step for a push that does not include HEAD, even from a dirty tree', () => {
      installHook({ e2eSetting: '' });
      recordToolCalls();

      const { status, stdout } = gitPush({
        beforeRun: () => {
          writeRepoFile('notes.txt', 'x\n');
          return git('rev-parse', 'HEAD~1');
        },
      });

      expect(status).toBe(0);
      expect(stdout).toContain('no proof written: the push does not include HEAD');
      expect(toolCalls()).toContain('pnpm test\n');
    });

    it('is not refused to a dry run on a dirty tree, which writes no proof anyway', () => {
      installHook({ e2eSetting: '' });

      const { status, stdout } = pushDocumentationOnly({ beforeRun: () => void writeRepoFile('notes.txt', 'x\n') });

      expect(status).toBe(0);
      expect(stdout).toContain('pnpm e2e');
    });

    it('is not written when a step dirties the tree', () => {
      installHook({ e2eSetting: '' });
      installFakeTool('pnpm', '[ "$1" = "lint" ] && echo x > left-behind.txt\nexit 0');

      const { stdout } = gitPush();

      expect(stdout).toContain('no proof written: the working tree is not clean');
      expect(hasProofForHead()).toBe(false);
    });

    it('is not written when HEAD moves during the run', () => {
      installHook({ e2eSetting: '' });
      installFakeTool('pnpm', '[ "$1" = "lint" ] && git -c user.name=t -c user.email=t@example.com -c commit.gpgsign=false commit -q --allow-empty -m moved\nexit 0');

      const { status, stdout } = gitPush();

      expect(status).toBe(0);
      expect(stdout).toContain('no proof written: HEAD moved during the run');
      expect(existsSync(join(repo, '.git/openfleet-proofs', git('rev-parse', 'HEAD~1')))).toBe(false);
      expect(hasProofForHead()).toBe(false);
    });

    it('is not written when the pushed commit is not HEAD', () => {
      installHook({ e2eSetting: '' });

      const { status, stdout } = gitPush({ beforeRun: () => git('rev-parse', 'HEAD~1') });

      expect(status).toBe(0);
      expect(stdout).toContain('no proof written: the push does not include HEAD');
      expect(hasProofForHead()).toBe(false);
    });

    it('is not written by a call with no pushed ref', () => {
      installHook({ e2eSetting: '' });
      commitFiles('docs/b.md');

      spawnSync('/bin/sh', MANUAL_CALL, { cwd: repo, input: '', encoding: 'utf8', env: cleanEnv({ PATH: `${fakeBin}:/usr/bin:/bin`, HOME: fakeBin, OPENFLEET_FORBIDDEN_NAMES_FILE: join(fakeBin, 'no-list') }) });

      expect(hasProofForHead()).toBe(false);
    });

    const INVENTED_NAME = 'zorblax-inventia';
    const commitInventedName = () => {
      writeRepoFile('docs/client.md', `${INVENTED_NAME}\n`);
      git('add', '-A');
      git('commit', '-q', '-m', 'add a note');
      return git('rev-parse', 'HEAD');
    };

    const pushAgain = (sha: string, env: Record<string, string> = {}) =>
      spawnSync('/bin/sh', CALL_BY_GIT_PUSH, { cwd: repo, input: pushLine({ localSha: sha }), encoding: 'utf8', env: cleanEnv({ PATH: `${fakeBin}:/usr/bin:/bin`, HOME: fakeBin, CI: '', OPENFLEET_FORBIDDEN_NAMES_FILE: join(fakeBin, 'no-list'), ...env }) });

    it.each([
      {
        refusal: 'the names check',
        refuse: () => {
          writeFileSync(join(fakeBin, 'names'), `${INVENTED_NAME}\n`);
          return { OPENFLEET_FORBIDDEN_NAMES_FILE: join(fakeBin, 'names') };
        },
      },
      { refusal: 'an untracked test input', refuse: () => writeRepoFile('scripts/forgotten.sh', 'x\n') },
      { refusal: 'the Node version', refuse: () => installFakeTool('node', 'echo 1.0.0') },
      { refusal: 'a missing pnpm', refuse: () => unlinkSync(join(fakeBin, 'pnpm')) },
      { refusal: 'a dirty tree', refuse: () => writeRepoFile('notes.txt', 'x\n') },
    ])('of an earlier green run is removed when $refusal refuses the same commit', ({ refuse }) => {
      installHook({ e2eSetting: '' });
      gitPush({ beforeRun: commitInventedName, env: { CI: '' } });
      const sha = git('rev-parse', 'HEAD');
      expect(existsSync(proofPath(sha))).toBe(true);

      const result = pushAgain(sha, refuse() ?? {});

      expect(result.status).not.toBe(0);
      expect(existsSync(proofPath(sha))).toBe(false);
    });

    const callByHandFromATerminal = () => {
      const runWithTerminalStdin = 'import os, subprocess, sys; _, terminal = os.openpty(); sys.exit(subprocess.call(sys.argv[1:], stdin=terminal))';
      return spawnSync('python3', ['-I', '-c', runWithTerminalStdin, '/bin/sh', ...MANUAL_CALL], { cwd: repo, encoding: 'utf8', env: cleanEnv({ PATH: `${fakeBin}:/usr/bin:/bin`, HOME: fakeBin, OPENFLEET_FORBIDDEN_NAMES_FILE: join(fakeBin, 'no-list') }) });
    };

    it.each([
      { outcome: 'green', pnpm: 'exit 0', status: 0 },
      { outcome: 'red', pnpm: 'exit 1', status: 1 },
    ])('survives a $outcome call by hand from a terminal', ({ pnpm, status }) => {
      installHook({ e2eSetting: '' });
      gitPush();
      const proofOfThePush = readProof();
      installFakeTool('pnpm', pnpm);

      const result = callByHandFromATerminal();

      expect(result.status).toBe(status);
      expect(readProof()).toBe(proofOfThePush);
    });

    it('is not refused to a call by hand from a terminal on a dirty tree', () => {
      installHook({ e2eSetting: '' });
      writeRepoFile('notes.txt', 'x\n');

      const result = callByHandFromATerminal();

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('no proof written: the call is by hand, with no pushed ref');
    });

    it('missing after a push that a step left dirty comes with a new commit pushed from a clean tree', () => {
      installHook({ e2eSetting: '' });
      installFakeTool('pnpm', '[ "$1" = "lint" ] && echo x > left-behind.txt\nexit 0');
      gitPush();
      unlinkSync(join(repo, 'left-behind.txt'));
      installFakeTool('pnpm', 'exit 0');
      const upToDatePush = spawnSync('/bin/sh', CALL_BY_GIT_PUSH, { cwd: repo, input: '', encoding: 'utf8', env: cleanEnv({ PATH: `${fakeBin}:/usr/bin:/bin`, HOME: fakeBin, OPENFLEET_FORBIDDEN_NAMES_FILE: join(fakeBin, 'no-list') }) });
      expect(upToDatePush.status).toBe(0);
      expect(hasProofForHead()).toBe(false);
      git('commit', '-q', '--allow-empty', '-m', 'chore: prove the head commit');

      pushAgain(git('rev-parse', 'HEAD'));

      expect(hasProofForHead()).toBe(true);
    });

    it.skipIf(process.getuid?.() === 0)('that cannot be removed aborts the push', () => {
      installHook({ e2eSetting: '' });
      gitPush();
      const sha = git('rev-parse', 'HEAD');
      chmodSync(join(repo, '.git/openfleet-proofs'), 0o500);

      const result = pushAgain(sha);
      chmodSync(join(repo, '.git/openfleet-proofs'), 0o700);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('cannot remove the earlier proof');
    });

    it('of an earlier green run is removed when the same commit fails', () => {
      installHook({ e2eSetting: '' });
      gitPush();
      const sha = git('rev-parse', 'HEAD');
      installFakeTool('pnpm', 'exit 1');

      const result = spawnSync('/bin/sh', CALL_BY_GIT_PUSH, { cwd: repo, input: pushLine({ localSha: sha }), encoding: 'utf8', env: cleanEnv({ PATH: `${fakeBin}:/usr/bin:/bin`, HOME: fakeBin, OPENFLEET_FORBIDDEN_NAMES_FILE: join(fakeBin, 'no-list') }) });

      expect(result.status).toBe(1);
      expect(existsSync(proofPath(sha))).toBe(false);
    });
  });
});

describe('pre-push.conf', () => {
  const isUndatedCutOff = (setting: string) => /^E2E=off$/m.test(setting) && !/^# \d{4}-\d{2}-\d{2}: \S/m.test(setting);

  it.each([
    { label: 'a cut with no date and reason', setting: 'E2E=off\n', expected: true },
    { label: 'a dated cut', setting: '# 2026-01-31: flaky\nE2E=off\n', expected: false },
    { label: 'no cut', setting: '', expected: false },
  ])('tells whether $label is undated', ({ setting, expected }) => {
    expect(isUndatedCutOff(setting)).toBe(expected);
  });

  it('gives a date and a reason for any cut active in this repository', () => {
    const settingsPath = join(dirname(fileURLToPath(import.meta.url)), 'pre-push.conf');
    const setting = existsSync(settingsPath) ? readFileSync(settingsPath, 'utf8') : '';

    expect(isUndatedCutOff(setting)).toBe(false);
  });
});

describe('assert_pinned_node', () => {
  const PINNED_VERSION_FILE = 'scripts/release/node-version.txt';
  let fakeBin: string;

  const installFakeNodeReporting = (version: string, { exitCode = 0 }: { exitCode?: number } = {}) => {
    writeFileSync(join(fakeBin, 'node'), `#!/bin/sh\necho ${version}\nexit ${exitCode}\n`);
    chmodSync(join(fakeBin, 'node'), 0o755);
  };

  const writePinFileContent = (content: string) => {
    mkdirSync(join(repo, 'scripts/release'), { recursive: true });
    writeFileSync(join(repo, PINNED_VERSION_FILE), content);
  };

  const pinNodeVersion = (version: string) => writePinFileContent(`${version}\n`);

  const runAssertPinnedNode = () => runLibCapturingAll(`assert_pinned_node ${PINNED_VERSION_FILE}`, { env: { PATH: `${fakeBin}:/usr/bin:/bin` } });

  beforeEach(() => {
    fakeBin = mkdtempSync(join(tmpdir(), 'pre-push-pinned-node-'));
  });

  afterEach(() => {
    removeFixtureTree(fakeBin);
  });

  it('succeeds when the running Node is exactly the pinned version', () => {
    pinNodeVersion('26.13.0');
    installFakeNodeReporting('26.13.0');

    const { status } = runAssertPinnedNode();

    expect(status).toBe(0);
  });

  it('fails naming the expected version when only the patch differs', () => {
    pinNodeVersion('26.13.0');
    installFakeNodeReporting('26.13.1');

    const { status, stderr } = runAssertPinnedNode();

    expect(status).toBe(1);
    expect(stderr).toContain('Node 26.13.0 expected (scripts/release/node-version.txt), found 26.13.1');
  });

  it('fails when node is not on the PATH', () => {
    pinNodeVersion('26.13.0');

    const { status, stderr } = runAssertPinnedNode();

    expect(status).toBe(1);
    expect(stderr).toContain('node not found on the PATH (Node 26.13.0 expected, scripts/release/node-version.txt)');
  });

  it('fails when the pin file is empty, even with no node on the PATH', () => {
    writePinFileContent('');

    const { status, stderr } = runAssertPinnedNode();

    expect(status).toBe(1);
    expect(stderr).toContain('the Node version pin (scripts/release/node-version.txt) must hold an exact version');
  });

  it('succeeds when the pin file is the version followed by one newline', () => {
    writePinFileContent('26.13.0\n');
    installFakeNodeReporting('26.13.0');

    const { status } = runAssertPinnedNode();

    expect(status).toBe(0);
  });

  it.each([
    ['a space inside', '26.1 3.0\n'],
    ['a newline inside', '26.\n13.0\n'],
    ['a second line', '26.13.0\nfoo\n'],
    ['a leading blank', ' 26.13.0\n'],
    ['a CRLF line ending', '26.13.0\r\n'],
    ['only a newline', '\n'],
    ['no patch number', '26.13\n'],
    ['a major version only', '26\n'],
  ])('fails when the pin file holds %s, whatever node prints', (_description, pinFileContent) => {
    writePinFileContent(pinFileContent);
    installFakeNodeReporting('26.13.0');

    const { status, stderr } = runAssertPinnedNode();

    expect(status).toBe(1);
    expect(stderr).toContain('the Node version pin (scripts/release/node-version.txt) must hold an exact version');
  });

  it('fails when the pin file does not exist', () => {
    installFakeNodeReporting('26.13.0');

    const { status, stderr } = runAssertPinnedNode();

    expect(status).toBe(1);
    expect(stderr).toContain('cannot read the Node version pin (scripts/release/node-version.txt)');
  });

  it('fails when node prints the pinned version but exits with an error', () => {
    pinNodeVersion('26.13.0');
    installFakeNodeReporting('26.13.0', { exitCode: 1 });

    const { status, stderr } = runAssertPinnedNode();

    expect(status).toBe(1);
    expect(stderr).toContain('the node probe failed (exit 1, output "26.13.0")');
  });

  it('fails when node exits cleanly but prints nothing', () => {
    pinNodeVersion('26.13.0');
    installFakeNodeReporting('', { exitCode: 0 });

    const { status, stderr } = runAssertPinnedNode();

    expect(status).toBe(1);
    expect(stderr).toContain('the node probe failed (exit 0, output "")');
  });
});

describe('lint scope', () => {
  const ROOT_PACKAGE_JSON = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
  const readLintScript = (): string => {
    const packageJson: { scripts?: Record<string, string> } = JSON.parse(readFileSync(ROOT_PACKAGE_JSON, 'utf8'));
    const lintScript = packageJson.scripts?.lint;
    if (typeof lintScript !== 'string') throw new Error('package.json has no "lint" script');
    return lintScript;
  };

  const positionalTargetsOf = (command: string): string[] => {
    const [, ...argumentsAfterExecutable] = command.split(/\s+/);
    const targets: string[] = [];
    let isNextArgumentAnOptionValue = false;
    for (const argument of argumentsAfterExecutable) {
      if (isNextArgumentAnOptionValue) {
        isNextArgumentAnOptionValue = false;
        continue;
      }
      const isOption = argument.startsWith('-');
      if (isOption) isNextArgumentAnOptionValue = true;
      else targets.push(argument);
    }
    return targets;
  };

  const lintScriptTargets = (): string[] => positionalTargetsOf(readLintScript());

  it('lints the e2e specs, where the pre-push and CI lint step would otherwise let an unbounded exec through', () => {
    const targets = lintScriptTargets();

    expect(targets).toContain('apps/desktop/e2e');
  });
});
