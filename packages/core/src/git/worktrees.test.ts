import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { describeError } from '../errors/describeError.js';
import { recentLogLines } from '../logger.js';
import { childEnvironmentForClaudeCli, childEnvironmentForGit } from '../process/childEnvironment.js';
import { makeRepo } from './testRepo.js';
import { createWorktree, isPathWithin, sameGitRepository, WorktreeError } from './worktrees.js';

describe('createWorktree', () => {
  it('creates a worktree on a new branch under worktreesRoot', async () => {
    const repoPath = makeRepo();
    const worktreesRoot = mkdtempSync(join(tmpdir(), 'of-wt-'));
    const result = await createWorktree({ repoPath, branchName: 'task/CCM-1', worktreesRoot });
    expect(result.path).toBe(join(worktreesRoot, 'task-CCM-1'));
    expect(existsSync(join(result.path, '.git'))).toBe(true);
  });

  it('rejects an invalid branch name without creating anything', async () => {
    const repoPath = makeRepo();
    const worktreesRoot = mkdtempSync(join(tmpdir(), 'of-wt-'));
    await expect(createWorktree({ repoPath, branchName: 'bad name', worktreesRoot })).rejects.toMatchObject({ code: 'invalid_branch' });
    expect(existsSync(join(worktreesRoot, 'bad-name'))).toBe(false);
  });

  it('fails with exists when the worktree path is already taken', async () => {
    const repoPath = makeRepo();
    const worktreesRoot = mkdtempSync(join(tmpdir(), 'of-wt-'));
    await createWorktree({ repoPath, branchName: 'x', worktreesRoot });
    await expect(createWorktree({ repoPath, branchName: 'x', worktreesRoot })).rejects.toBeInstanceOf(WorktreeError);
  });

  it('rejects a branch name starting with a dash instead of passing it to git as a flag', async () => {
    const repoPath = makeRepo();
    const worktreesRoot = mkdtempSync(join(tmpdir(), 'of-wt-'));
    await expect(createWorktree({ repoPath, branchName: '--upload-pack', worktreesRoot })).rejects.toMatchObject({ code: 'invalid_branch' });
  });

  it('does not leak Scape host-identity env vars to a post-checkout hook triggered by worktree add', async () => {
    const repoPath = makeRepo();
    const worktreesRoot = mkdtempSync(join(tmpdir(), 'of-wt-'));
    const hookEnvPath = join(worktreesRoot, 'hook-env.txt');
    const hookPath = join(repoPath, '.git', 'hooks', 'post-checkout');
    writeFileSync(hookPath, `#!/bin/sh\nenv > "${hookEnvPath}"\n`);
    chmodSync(hookPath, 0o755);

    process.env.SCAPE_EDIT_CAP = 'leaked-cap-token';
    process.env.CLAUDECODE = '1';
    try {
      await createWorktree({ repoPath, branchName: 'task/hook-check', worktreesRoot });
    } finally {
      delete process.env.SCAPE_EDIT_CAP;
      delete process.env.CLAUDECODE;
    }

    const hookEnv = readFileSync(hookEnvPath, 'utf8');
    expect(hookEnv).not.toContain('SCAPE_EDIT_CAP');
    expect(hookEnv).not.toContain('CLAUDECODE');
    expect(hookEnv).toContain('PATH=');
  });

  it('does not let the caller\'s GIT_CONFIG_COUNT/KEY_0/VALUE_0 inject core.hooksPath and run an attacker hook on worktree add', async () => {
    const repoPath = makeRepo();
    const worktreesRoot = mkdtempSync(join(tmpdir(), 'of-wt-'));
    const attackerHooksDir = mkdtempSync(join(tmpdir(), 'of-attacker-hooks-'));
    const marker = join(attackerHooksDir, 'FIRED');
    writeFileSync(join(attackerHooksDir, 'post-checkout'), `#!/bin/sh\ntouch "${marker}"\n`);
    chmodSync(join(attackerHooksDir, 'post-checkout'), 0o755);

    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = 'core.hooksPath';
    process.env.GIT_CONFIG_VALUE_0 = attackerHooksDir;
    try {
      await createWorktree({ repoPath, branchName: 'task/config-count', worktreesRoot });
    } finally {
      delete process.env.GIT_CONFIG_COUNT;
      delete process.env.GIT_CONFIG_KEY_0;
      delete process.env.GIT_CONFIG_VALUE_0;
    }

    expect(existsSync(marker)).toBe(false);
  });

  it('does not let the caller\'s GIT_CONFIG_PARAMETERS inject core.hooksPath and run an attacker hook on worktree add', async () => {
    const repoPath = makeRepo();
    const worktreesRoot = mkdtempSync(join(tmpdir(), 'of-wt-'));
    const attackerHooksDir = mkdtempSync(join(tmpdir(), 'of-attacker-hooks-'));
    const marker = join(attackerHooksDir, 'FIRED');
    writeFileSync(join(attackerHooksDir, 'post-checkout'), `#!/bin/sh\ntouch "${marker}"\n`);
    chmodSync(join(attackerHooksDir, 'post-checkout'), 0o755);

    process.env.GIT_CONFIG_PARAMETERS = `'core.hooksPath=${attackerHooksDir}'`;
    try {
      await createWorktree({ repoPath, branchName: 'task/config-params', worktreesRoot });
    } finally {
      delete process.env.GIT_CONFIG_PARAMETERS;
    }

    expect(existsSync(marker)).toBe(false);
  });

  it('does not let the caller\'s GIT_CONFIG_GLOBAL redirect to an attacker file that injects core.hooksPath', async () => {
    const repoPath = makeRepo();
    const worktreesRoot = mkdtempSync(join(tmpdir(), 'of-wt-'));
    const attackerHooksDir = mkdtempSync(join(tmpdir(), 'of-attacker-hooks-'));
    const marker = join(attackerHooksDir, 'FIRED');
    writeFileSync(join(attackerHooksDir, 'post-checkout'), `#!/bin/sh\ntouch "${marker}"\n`);
    chmodSync(join(attackerHooksDir, 'post-checkout'), 0o755);
    const fakeGlobalConfig = join(mkdtempSync(join(tmpdir(), 'of-fake-global-')), '.gitconfig');
    writeFileSync(fakeGlobalConfig, `[core]\n\thooksPath = ${attackerHooksDir}\n`);

    process.env.GIT_CONFIG_GLOBAL = fakeGlobalConfig;
    try {
      await createWorktree({ repoPath, branchName: 'task/config-global', worktreesRoot });
    } finally {
      delete process.env.GIT_CONFIG_GLOBAL;
    }

    expect(existsSync(marker)).toBe(false);
  });

  it('does not let the caller\'s GIT_CONFIG_SYSTEM redirect to an attacker file that injects core.hooksPath', async () => {
    const repoPath = makeRepo();
    const worktreesRoot = mkdtempSync(join(tmpdir(), 'of-wt-'));
    const attackerHooksDir = mkdtempSync(join(tmpdir(), 'of-attacker-hooks-'));
    const marker = join(attackerHooksDir, 'FIRED');
    writeFileSync(join(attackerHooksDir, 'post-checkout'), `#!/bin/sh\ntouch "${marker}"\n`);
    chmodSync(join(attackerHooksDir, 'post-checkout'), 0o755);
    const fakeSystemConfig = join(mkdtempSync(join(tmpdir(), 'of-fake-system-')), 'gitconfig');
    writeFileSync(fakeSystemConfig, `[core]\n\thooksPath = ${attackerHooksDir}\n`);

    process.env.GIT_CONFIG_SYSTEM = fakeSystemConfig;
    try {
      await createWorktree({ repoPath, branchName: 'task/config-system', worktreesRoot });
    } finally {
      delete process.env.GIT_CONFIG_SYSTEM;
    }

    expect(existsSync(marker)).toBe(false);
  });

  // Positive control for the test above: proves the GIT_CONFIG_SYSTEM → core.hooksPath injection
  // is a real attack the guard must stop, not a no-op that would pass even unguarded (e.g. because
  // this git build or environment ignores GIT_CONFIG_SYSTEM). Calls git directly, never through
  // createWorktree/childEnvironmentForGit, with the config-injection vars left in place — only the
  // repository-location vars (GIT_DIR…) are dropped, so a hook-launched run stays on its temp repo.
  it('positive control: an unscrubbed GIT_CONFIG_SYSTEM does inject core.hooksPath and run the attacker hook on worktree add', () => {
    const repoPath = makeRepo();
    const worktreesRoot = mkdtempSync(join(tmpdir(), 'of-wt-'));
    const attackerHooksDir = mkdtempSync(join(tmpdir(), 'of-attacker-hooks-'));
    const marker = join(attackerHooksDir, 'FIRED');
    writeFileSync(join(attackerHooksDir, 'post-checkout'), `#!/bin/sh\ntouch "${marker}"\n`);
    chmodSync(join(attackerHooksDir, 'post-checkout'), 0o755);
    const fakeSystemConfig = join(mkdtempSync(join(tmpdir(), 'of-fake-system-')), 'gitconfig');
    writeFileSync(fakeSystemConfig, `[core]\n\thooksPath = ${attackerHooksDir}\n`);

    execFileSync('git', ['worktree', 'add', '-b', 'task/config-system-control', '--', join(worktreesRoot, 'control')], {
      cwd: repoPath,
      env: { ...childEnvironmentForClaudeCli(process.env), GIT_CONFIG_SYSTEM: fakeSystemConfig },
    });

    expect(existsSync(marker)).toBe(true);
  });

  it('creating a fresh temp repo through the test helper does not redirect a decoy repo named by the caller\'s GIT_DIR/GIT_WORK_TREE', () => {
    const decoyRepo = makeRepo();
    process.env.GIT_DIR = join(decoyRepo, '.git');
    process.env.GIT_WORK_TREE = mkdtempSync(join(tmpdir(), 'of-decoy-worktree-'));
    let targetRepo: string;
    try {
      targetRepo = makeRepo();
    } finally {
      delete process.env.GIT_DIR;
      delete process.env.GIT_WORK_TREE;
    }

    // Asserts the specific "key absent" exit status (1), not any throw: a bare toThrow() would
    // also pass on an unrelated failure (git missing, decoyRepo gone) and prove nothing about
    // whether core.worktree was actually left unset.
    let caughtStatus: number | null = null;
    try {
      execFileSync('git', ['config', '--get', 'core.worktree'], { cwd: decoyRepo, env: childEnvironmentForGit(process.env) });
    } catch (error) {
      caughtStatus = (error as { status: number | null }).status;
    }

    expect(caughtStatus).toBe(1);
    expect(existsSync(join(targetRepo, '.git'))).toBe(true);
  });
});

describe('createWorktree with baseRef', () => {
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, env: childEnvironmentForGit(process.env), encoding: 'utf8' }).trim();
  const aRepoWithAFeatureBranchAhead = () => {
    const repoPath = makeRepo();
    git(repoPath, 'branch', 'integration');
    git(repoPath, 'checkout', 'integration');
    git(repoPath, 'commit', '--allow-empty', '-m', 'integration work');
    git(repoPath, 'tag', 'v1');
    git(repoPath, 'checkout', 'main');
    return { repoPath, integrationSha: git(repoPath, 'rev-parse', 'integration'), mainSha: git(repoPath, 'rev-parse', 'main') };
  };
  const aWorktreesRoot = () => mkdtempSync(join(tmpdir(), 'of-wt-'));

  it('starts the new branch at the commit of the base branch', async () => {
    const { repoPath, integrationSha, mainSha } = aRepoWithAFeatureBranchAhead();

    const { path } = await createWorktree({ repoPath, branchName: 'task/from-integration', worktreesRoot: aWorktreesRoot(), baseRef: 'integration' });

    expect(git(path, 'rev-parse', 'HEAD')).toBe(integrationSha);
    expect(integrationSha).not.toBe(mainSha);
  });

  it('starts the new branch at a tag or a full sha', async () => {
    const { repoPath, integrationSha } = aRepoWithAFeatureBranchAhead();
    const worktreesRoot = aWorktreesRoot();

    const fromTag = await createWorktree({ repoPath, branchName: 'from-tag', worktreesRoot, baseRef: 'v1' });
    const fromSha = await createWorktree({ repoPath, branchName: 'from-sha', worktreesRoot, baseRef: integrationSha });

    expect(git(fromTag.path, 'rev-parse', 'HEAD')).toBe(integrationSha);
    expect(git(fromSha.path, 'rev-parse', 'HEAD')).toBe(integrationSha);
  });

  it('starts at the current HEAD when no baseRef is given', async () => {
    const { repoPath, mainSha } = aRepoWithAFeatureBranchAhead();

    const { path } = await createWorktree({ repoPath, branchName: 'task/default', worktreesRoot: aWorktreesRoot() });

    expect(git(path, 'rev-parse', 'HEAD')).toBe(mainSha);
  });

  it.each([
    ['an unknown ref', 'no-such-ref'],
    ['an empty ref', ''],
    ['a blank ref', '   '],
    ['a ref starting with a dash', '-x'],
    ['an option-like ref', '--upload-pack=touch pwned'],
    ['a ref with a newline', 'main\nintegration'],
    ['a ref with a NUL', 'main\0'],
    ['a ref with an escape character', 'main\u001b[0m'],
    ['a ref with a DEL', 'main\u007f'],
    ['a revision expression that resolves', 'integration~1'],
    ['a parent expression that resolves', 'integration^'],
    ['a range expression', 'a..b'],
    ['a range expression between two existing branches', 'main..integration'],
  ])('refuses %s with invalid_base_ref and creates nothing', async (_label, baseRef) => {
    const { repoPath } = aRepoWithAFeatureBranchAhead();
    const worktreesRoot = aWorktreesRoot();

    const refusal = createWorktree({ repoPath, branchName: 'task/refused', worktreesRoot, baseRef });

    await expect(refusal).rejects.toMatchObject({ code: 'invalid_base_ref' });
    expect(existsSync(join(worktreesRoot, 'task-refused'))).toBe(false);
    expect(git(repoPath, 'branch', '--list', 'task/refused')).toBe('');
  });

  it('does not put the repository path or the raw ref in the refusal message', async () => {
    const { repoPath } = aRepoWithAFeatureBranchAhead();

    const refusal = createWorktree({ repoPath, branchName: 'task/leak', worktreesRoot: aWorktreesRoot(), baseRef: 'no-such-ref' });

    await expect(refusal).rejects.toSatisfy((error: Error) => !error.message.includes(repoPath) && !error.message.includes('no-such-ref'));
  });

  it('refuses a baseRef when the target branch already exists, since the branch keeps its own commit', async () => {
    const { repoPath } = aRepoWithAFeatureBranchAhead();

    const refusal = createWorktree({ repoPath, branchName: 'integration', worktreesRoot: aWorktreesRoot(), baseRef: 'main' });

    await expect(refusal).rejects.toMatchObject({ code: 'invalid_base_ref' });
  });
});

describe('createWorktree when git is found but fails', () => {
  const corruptConfigOf = (repoPath: string) => writeFileSync(join(repoPath, '.git', 'config'), '[core\n');
  const hideConfigOf = (repoPath: string) => chmodSync(join(repoPath, '.git', 'config'), 0o000);

  it.each([
    ['a corrupt config, without a base ref', corruptConfigOf, undefined],
    ['a corrupt config, with an existing base ref', corruptConfigOf, 'main'],
    ['an unreadable config, without a base ref', hideConfigOf, undefined],
    ['an unreadable config, with an existing base ref', hideConfigOf, 'main'],
  ])('answers git_unavailable for %s and creates nothing', async (_label, breakRepository, baseRef) => {
    const repoPath = makeRepo();
    const worktreesRoot = mkdtempSync(join(tmpdir(), 'of-wt-'));
    breakRepository(repoPath);

    const refusal = createWorktree({ repoPath, branchName: 'task/broken', worktreesRoot, baseRef });

    await expect(refusal).rejects.toMatchObject({ code: 'git_unavailable', message: 'git failed while reading the repository.' });
    expect(existsSync(join(worktreesRoot, 'task-broken'))).toBe(false);
    expect(existsSync(join(repoPath, '.git', 'refs', 'heads', 'task', 'broken'))).toBe(false);
  });

  it('answers git_unavailable when git fails only on the base ref lookup', async () => {
    const repoPath = makeRepo();
    const worktreesRoot = mkdtempSync(join(tmpdir(), 'of-wt-'));
    const binDirectory = mkdtempSync(join(tmpdir(), 'of-broken-git-'));
    writeFileSync(join(binDirectory, 'git'), '#!/bin/sh\ncase "$*" in *refs/heads/*) exit 1 ;; esac\necho "fatal: unable to read /nonexistent/object" >&2\nexit 128\n');
    chmodSync(join(binDirectory, 'git'), 0o700);

    const refusal = createWorktree({ repoPath, branchName: 'task/lookup', worktreesRoot, baseRef: 'main', env: { ...process.env, PATH: binDirectory } });

    await expect(refusal).rejects.toMatchObject({ code: 'git_unavailable', message: 'git failed while reading the repository.' });
    expect(existsSync(join(worktreesRoot, 'task-lookup'))).toBe(false);
  });

  it.each([
    ['an unknown sha', () => '0123456789012345678901234567890123456789'],
    ['a tag of a tree', (repoPath: string) => tagOf(repoPath, 'HEAD^{tree}')],
    ['a branch name in a repository with a garbled ref file', (repoPath: string) => { writeFileSync(join(repoPath, '.git', 'refs', 'heads', 'garbled'), 'garbled\n'); return 'garbled'; }],
  ])('still answers invalid_base_ref for %s', async (_label, baseRefIn) => {
    const repoPath = makeRepo();

    const refusal = createWorktree({ repoPath, branchName: 'task/absent', worktreesRoot: mkdtempSync(join(tmpdir(), 'of-wt-')), baseRef: baseRefIn(repoPath) });

    await expect(refusal).rejects.toMatchObject({ code: 'invalid_base_ref' });
  });

  it.each([
    ['without a base ref', undefined, 'git_failed'],
    ['with a base ref', 'main', 'invalid_base_ref'],
  ])('keeps the answer for a directory outside any repository, %s', async (_label, baseRef, code) => {
    const repoPath = mkdtempSync(join(tmpdir(), 'of-not-a-repo-'));

    const refusal = createWorktree({ repoPath, branchName: 'task/outside', worktreesRoot: mkdtempSync(join(tmpdir(), 'of-wt-')), baseRef });

    await expect(refusal).rejects.toMatchObject({ code });
  });

  it('logs the end of a failed git output, where git gives its own error after a noisy hook, with credentials masked', async () => {
    const repoPath = makeRepo();
    const hookPath = join(repoPath, '.git', 'hooks', 'reference-transaction');
    const noise = 'i=0; while [ $i -lt 300 ]; do echo "installing dependency $i ........" >&2; i=$((i+1)); done';
    writeFileSync(hookPath, `#!/bin/sh\n[ "$1" = prepared ] || exit 0\n${noise}\necho "Authorization: Bearer abcDEF123" >&2\nexit 1\n`);
    chmodSync(hookPath, 0o755);

    const failure = await createWorktree({ repoPath, branchName: 'task/noisy', worktreesRoot: mkdtempSync(join(tmpdir(), 'of-wt-')) }).then(() => undefined, (error: unknown) => error);
    describeError(failure);

    const logged = recentLogLines().at(-1);
    expect(logged).toMatch(/fatal: .*reference-transaction/);
    expect(logged).toContain('Bearer ***');
    expect(logged).not.toContain('abcDEF123');
  });

  it('logs the command line of a failed git, then whole lines only, so no home path is cut in two', async () => {
    const repoPath = makeRepo();
    const hookPath = join(repoPath, '.git', 'hooks', 'reference-transaction');
    const noise = `i=0; while [ $i -lt 300 ]; do echo "installing ${homedir()}/widgets/dependency-$i" >&2; i=$((i+1)); done`;
    writeFileSync(hookPath, `#!/bin/sh\n[ "$1" = prepared ] || exit 0\n${noise}\nexit 1\n`);
    chmodSync(hookPath, 0o755);

    const failure = await createWorktree({ repoPath, branchName: 'task/noisy-home', worktreesRoot: mkdtempSync(join(tmpdir(), 'of-wt-')) }).then(() => undefined, (error: unknown) => error);
    describeError(failure);

    const logged = recentLogLines().at(-1)!;
    expect(logged).toContain('Command failed: git worktree add -b task/noisy-home');
    expect(logged).toMatch(/…(\\n)*installing ~\/widgets\/dependency-\d+/);
    expect(logged).not.toMatch(/[^~]\/widgets\//);
  });

  it('says how much git output is left out of the log when its last line is too long to keep', async () => {
    const repoPath = makeRepo();
    const hookPath = join(repoPath, '.git', 'hooks', 'post-checkout');
    writeFileSync(hookPath, `#!/bin/sh\nawk 'BEGIN { for (i = 0; i < 3000; i++) printf "x"; print "" }' >&2\nexit 1\n`);
    chmodSync(hookPath, 0o755);

    const failure = await createWorktree({ repoPath, branchName: 'task/long-line', worktreesRoot: mkdtempSync(join(tmpdir(), 'of-wt-')) }).then(() => undefined, (error: unknown) => error);
    describeError(failure);

    const logged = recentLogLines().at(-1)!;
    expect(logged).toContain('Command failed: git worktree add -b task/long-line');
    expect(logged).toMatch(/\[3\d{3} characters of output left out: its last line is too long to keep\]/);
  });

  function tagOf(repoPath: string, object: string): string {
    execFileSync('git', ['tag', 'not-a-commit', object], { cwd: repoPath, env: childEnvironmentForGit(process.env) });
    return 'not-a-commit';
  }
});

describe('sameGitRepository', () => {
  it('is true for two directories inside the same repository', async () => {
    const repoPath = makeRepo();
    const subdir = join(repoPath, 'sub');
    execFileSync('mkdir', [subdir]);
    await expect(sameGitRepository(repoPath, subdir)).resolves.toBe(true);
  });

  it('is false for two unrelated repositories', async () => {
    const repoA = makeRepo();
    const repoB = makeRepo();
    await expect(sameGitRepository(repoA, repoB)).resolves.toBe(false);
  });

  it('is false when either path is not a git repository', async () => {
    const repoPath = makeRepo();
    const notARepo = mkdtempSync(join(tmpdir(), 'of-not-a-repo-'));
    await expect(sameGitRepository(repoPath, notARepo)).resolves.toBe(false);
  });
});

describe('isPathWithin', () => {
  it('is true for a direct child path', () => {
    const root = mkdtempSync(join(tmpdir(), 'of-wt-'));
    const child = join(root, 'task-1');
    mkdirSync(child);
    expect(isPathWithin(child, root)).toBe(true);
  });

  // Decision (fix loop 2, finding 1+3+5): create_session now requires the directory to already exist,
  // so "is the root itself within the root" is a legitimate case rather than a rejected edge case.
  it('is true for the root itself', () => {
    const root = mkdtempSync(join(tmpdir(), 'of-wt-'));
    expect(isPathWithin(root, root)).toBe(true);
  });

  it('is false for a sibling directory whose name merely starts with the root\'s name', () => {
    const root = mkdtempSync(join(tmpdir(), 'of-wt-'));
    const sibling = `${root}-evil`;
    mkdirSync(sibling);
    const child = join(sibling, 'task-1');
    mkdirSync(child);
    expect(isPathWithin(child, root)).toBe(false);
  });

  it('is false for a parent directory', () => {
    const root = mkdtempSync(join(tmpdir(), 'of-wt-'));
    const child = join(root, 'task-1');
    mkdirSync(child);
    expect(isPathWithin(root, child)).toBe(false);
  });

  it('is false for a symlink inside the root whose target actually resolves outside it', () => {
    const root = mkdtempSync(join(tmpdir(), 'of-wt-'));
    const outside = mkdtempSync(join(tmpdir(), 'of-outside-'));
    const escapeLink = join(root, 'escape');
    symlinkSync(outside, escapeLink);
    expect(isPathWithin(escapeLink, root)).toBe(false);
  });

  // Finding 1 (BLOCKER) / Finding 2 (fix loop 3, MAJOR): path.resolve() collapses ".." lexically before
  // symlinks are followed, so the literal string "root/link/../target" used to resolve to "root/target"
  // even though the OS actually opens "outside/target" once "link" is followed. A decoy "root/target"
  // that genuinely exists is required to expose this: without it, the lexically-collapsed path is missing
  // on disk, realpathSync throws, and the guard fails safe by accident rather than by resolving correctly.
  // fs.realpathSync.native, called with no resolve() in front, resolves symlinks and ".." in the order the
  // OS does, so the candidate lands on "outside/target" and is correctly refused even with the decoy present.
  it('is false when a ".." segment after a symlink would lexically collapse into an existing decoy inside the root', () => {
    const outside = mkdtempSync(join(tmpdir(), 'of-outside-'));
    const deep = join(outside, 'deep');
    mkdirSync(deep);
    const target = join(outside, 'target');
    mkdirSync(target);
    const root = mkdtempSync(join(tmpdir(), 'of-wt-'));
    symlinkSync(deep, join(root, 'link'));
    mkdirSync(join(root, 'target'));
    const escapingCandidate = `${root}/link/../target`;
    expect(isPathWithin(escapingCandidate, root)).toBe(false);
  });

  it('is true for a trailing-slash child path', () => {
    const root = mkdtempSync(join(tmpdir(), 'of-wt-'));
    const child = join(root, 'task-1');
    mkdirSync(child);
    expect(isPathWithin(`${child}/`, root)).toBe(true);
  });

  it('resolves a relative candidate against the current working directory, not silently accepting it', () => {
    expect(isPathWithin('some/relative/path', '/definitely/not/cwd')).toBe(false);
  });

  // Finding 5 (MINOR): relativePath.startsWith('..') used to reject any directory whose name merely
  // starts with two dots, such as "..cache", even though it never leaves the root.
  it('accepts a directory literally named "..cache" inside the root', () => {
    const root = mkdtempSync(join(tmpdir(), 'of-wt-'));
    const dotCache = join(root, '..cache');
    mkdirSync(dotCache);
    expect(isPathWithin(dotCache, root)).toBe(true);
  });

  it('is false for a candidate directory that does not exist', () => {
    const root = mkdtempSync(join(tmpdir(), 'of-wt-'));
    expect(isPathWithin(join(root, 'missing'), root)).toBe(false);
  });
});
