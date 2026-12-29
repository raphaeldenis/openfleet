import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'merge-pr.sh'), 'utf8');
const OVERRIDE = '--override-guard-files';

/** A fake `gh` answering from the fixture: it logs every call and squashes the PR head onto the bare origin's main. */
const FAKE_GH = `#!/bin/sh
echo "$*" >> "$FIXTURE/gh-calls"
case "$*" in
  "pr view 7 --json headRefOid --jq .headRefOid") cat "$FIXTURE/pr-head" ;;
  "pr view 7 --json baseRefName --jq .baseRefName") cat "$FIXTURE/pr-base" ;;
  "pr view 7 --json mergeCommit --jq .mergeCommit.oid") cat "$FIXTURE/merge-commit" ;;
  "pr view 7 --json url --jq .url") cat "$FIXTURE/pr-url" ;;
  "pr merge 7 "*)
    [ ! -e "$FIXTURE/merge-fails" ] || exit 1
    origin="$FIXTURE/origin.git"
    squashed=$(cat "$FIXTURE/squashed-commit" 2>/dev/null || cat "$FIXTURE/pr-head")
    merge_commit=$(git -C "$origin" -c user.name=t -c user.email=t@example.com commit-tree "$squashed^{tree}" -p refs/heads/main -m squash)
    git -C "$origin" update-ref refs/heads/main "$merge_commit"
    [ ! -e "$FIXTURE/reports-off-main-commit" ] || merge_commit=$squashed
    echo "$merge_commit" > "$FIXTURE/merge-commit"
    [ ! -e "$FIXTURE/unreachable-after-merge" ] || mv "$origin" "$origin.gone" ;;
  *) exit 64 ;;
esac
`;

/**
 * A `git` in front of the real one: it logs every fetch and serves the GitHub URL from the bare origin, leaving git config alone.
 * With `clobbers-origin-main`, another process moves the local origin/main right after each fetch.
 */
const GIT_STUB = `#!/bin/sh
PATH=/usr/bin:/bin
[ "$1" = fetch ] || exec git "$@"
echo "$*" >> "$FIXTURE/fetch-calls"
for argument do
  shift
  [ "$argument" != https://github.com/owner/repo.git ] || argument="$FIXTURE/origin.git"
  set -- "$@" "$argument"
done
git "$@" || exit
[ ! -e "$FIXTURE/clobbers-origin-main" ] || git update-ref refs/remotes/origin/main "$(cat "$FIXTURE/clobbers-origin-main")"
`;

let fixture: string;
let repo: string;

const cleanEnv = () => {
  const inherited = Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_') && !key.startsWith('OPENFLEET_'));
  return { ...Object.fromEntries(inherited), HOME: fixture, FIXTURE: fixture, PATH: `${join(fixture, 'bin')}:/usr/bin:/bin` };
};

const git = (...args: string[]): string => {
  const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8', env: cleanEnv() });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
};

const writeRepoFile = (path: string, content: string) => {
  mkdirSync(join(repo, dirname(path)), { recursive: true });
  writeFileSync(join(repo, path), content);
};

const commitAll = (message: string): string => {
  git('add', '-A');
  git('commit', '-q', '-m', message);
  return git('rev-parse', 'HEAD');
};

const writeFixtureFile = (name: string, content: string) => writeFileSync(join(fixture, name), `${content}\n`);

const writeProof = (sha: string, { recordedSha = sha, tree = git('rev-parse', `${sha}^{tree}`) }: { recordedSha?: string; tree?: string } = {}) => {
  writeRepoFile(`.git/openfleet-proofs/${sha}`, `sha: ${recordedSha}\ntree: ${tree}\n`);
};

/** Commits `path` on the PR branch, publishes it to the origin and makes it the PR head. */
const publishPrHead = (path: string): string => {
  writeRepoFile(path, `${path}\n`);
  const sha = commitAll(`touch ${path}`);
  git('push', '-q', 'origin', 'feature');
  writeFixtureFile('pr-head', sha);
  return sha;
};

const advanceOriginMain = () => {
  git('checkout', '-q', 'main');
  writeRepoFile('elsewhere.md', 'x\n');
  commitAll('advance main');
  git('push', '-q', 'origin', 'main');
  git('reset', '-q', '--keep', 'HEAD~1');
  git('update-ref', 'refs/remotes/origin/main', 'main');
  git('checkout', '-q', 'feature');
};

/** Commits a path through the index only, so its letter case survives a case-insensitive file system. */
const publishIndexOnlyPrHead = (path: string): string => {
  writeFixtureFile('blob', path);
  git('update-index', '--add', '--cacheinfo', `100644,${git('hash-object', '-w', join(fixture, 'blob'))},${path}`);
  git('commit', '-q', '-m', `add ${path}`);
  git('push', '-q', 'origin', 'feature');
  const sha = git('rev-parse', 'HEAD');
  writeFixtureFile('pr-head', sha);
  return sha;
};

const mergePrWithEnv = (env: Record<string, string>, ...args: string[]) => {
  const result = spawnSync('/bin/sh', ['scripts/merge-pr.sh', ...(args.length > 0 ? args : ['7'])], { cwd: repo, encoding: 'utf8', env: { ...cleanEnv(), ...env } });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
};

const mergePr = (...args: string[]) => mergePrWithEnv({}, ...args);

const ghCalls = () => (existsSync(join(fixture, 'gh-calls')) ? readFileSync(join(fixture, 'gh-calls'), 'utf8') : '');
const hasAskedToMerge = () => ghCalls().includes('pr merge');

beforeEach(() => {
  fixture = mkdtempSync(join(tmpdir(), 'merge-pr-'));
  repo = join(fixture, 'repo');
  mkdirSync(join(fixture, 'bin'));
  mkdirSync(repo);
  writeFileSync(join(fixture, 'bin/gh'), FAKE_GH);
  chmodSync(join(fixture, 'bin/gh'), 0o755);
  writeFileSync(join(fixture, 'bin/git'), GIT_STUB);
  chmodSync(join(fixture, 'bin/git'), 0o755);
  writeFixtureFile('pr-base', 'main');
  writeFixtureFile('pr-url', 'https://github.com/owner/repo/pull/7');
  git('init', '-q', '--bare', '-b', 'main', join(fixture, 'origin.git'));
  git('init', '-q', '-b', 'main');
  writeRepoFile('scripts/merge-pr.sh', SCRIPT);
  writeRepoFile('.husky/pre-push', 'exit 0\n');
  commitAll('base');
  git('remote', 'add', 'origin', join(fixture, 'origin.git'));
  git('push', '-q', 'origin', 'main');
  git('checkout', '-q', '-b', 'feature');
});

afterEach(() => {
  rmSync(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('merge-pr', () => {
  it('squash merges the proven head, pinned to that commit', () => {
    const sha = publishPrHead('docs/a.md');
    writeProof(sha);

    const { status, output } = mergePr();

    expect(status).toBe(0);
    expect(ghCalls()).toContain(`pr merge 7 --squash --match-head-commit ${sha}\n`);
    expect(output).toContain('the squash commit holds the proven tree');
  });

  it.each([
    { label: 'no proof', prove: () => undefined, reason: 'no proof for' },
    { label: 'a proof of an earlier head only', prove: (sha: string) => writeProof(git('rev-parse', `${sha}~1`)), reason: 'no proof for' },
    { label: 'a proof recording another sha', prove: (sha: string) => writeProof(sha, { recordedSha: git('rev-parse', 'main') }), reason: 'does not record' },
    { label: 'a proof recording another tree', prove: (sha: string) => writeProof(sha, { tree: git('rev-parse', 'main^{tree}') }), reason: 'does not record' },
  ])('refuses a head with $label', ({ prove, reason }) => {
    const sha = publishPrHead('docs/a.md');
    prove(sha);

    const { status, output } = mergePr();

    expect(status).not.toBe(0);
    expect(output).toContain(reason);
    expect(hasAskedToMerge()).toBe(false);
  });

  it('names a recovery that runs the hook on a new commit when the proof is missing', () => {
    publishPrHead('docs/a.md');

    const { output } = mergePr();

    expect(output).toContain('git commit --allow-empty');
    expect(output).toContain('git push');
    expect(output).toContain('clean');
  });

  it('refuses a head that does not contain the fetched origin/main', () => {
    writeProof(publishPrHead('docs/a.md'));
    advanceOriginMain();

    const { status, output } = mergePr();

    expect(status).not.toBe(0);
    expect(output).toContain('main is not in');
    expect(hasAskedToMerge()).toBe(false);
  });

  it('refuses a PR whose base is not main', () => {
    writeProof(publishPrHead('docs/a.md'));
    writeFixtureFile('pr-base', 'release');

    const { status, output } = mergePr();

    expect(status).not.toBe(0);
    expect(output).toContain('not main');
    expect(hasAskedToMerge()).toBe(false);
  });

  it('refuses when gh cannot read the PR', () => {
    const { status } = mergePr();

    expect(status).not.toBe(0);
    expect(hasAskedToMerge()).toBe(false);
  });

  it.each([[['seven']], [['7', '--force']], [['7', '8']]])('refuses the arguments %j without calling gh', (args) => {
    const { status, output } = mergePr(...args);

    expect(status).not.toBe(0);
    expect(output).toContain('usage');
    expect(ghCalls()).toBe('');
  });

  it('fails when gh refuses the merge, as it does when the head changes', () => {
    writeProof(publishPrHead('docs/a.md'));
    writeFixtureFile('merge-fails', '');

    const { status, output } = mergePr();

    expect(status).not.toBe(0);
    expect(output).toContain('gh did not merge');
  });

  it('fails, saying the PR is merged, when the squash commit holds another tree', () => {
    writeProof(publishPrHead('docs/a.md'));
    writeFixtureFile('squashed-commit', git('rev-parse', 'main'));

    const { status, output } = mergePr();

    expect(status).not.toBe(0);
    expect(output).toContain('MERGED, but');
  });

  describe('fetching main from the repository of the PR', () => {
    const breakOriginRemote = () => git('remote', 'set-url', 'origin', join(fixture, 'no-such-repository'));

    it('merges without reading origin', () => {
      writeProof(publishPrHead('docs/a.md'));
      breakOriginRemote();

      const { status, output } = mergePr();

      expect(status).toBe(0);
      expect(output).toContain('the squash commit holds the proven tree');
    });

    it('checks the head against the fetched main, not the stale local ref', () => {
      writeProof(publishPrHead('docs/a.md'));
      advanceOriginMain();
      breakOriginRemote();

      const { status, output } = mergePr();

      expect(status).not.toBe(0);
      expect(output).toContain('main is not in');
      expect(hasAskedToMerge()).toBe(false);
    });

    it('fetches twice, only from the PR repository into a ref of this run that it deletes', () => {
      writeProof(publishPrHead('docs/a.md'));

      mergePr();

      const fetches = readFileSync(join(fixture, 'fetch-calls'), 'utf8').trim().split('\n');
      const expectedFetch = /^fetch --quiet --no-tags https:\/\/github\.com\/owner\/repo\.git \+refs\/heads\/main:refs\/merge-pr\/\d+$/;
      expect(fetches).toEqual([expect.stringMatching(expectedFetch), expect.stringMatching(expectedFetch)]);
      expect(git('for-each-ref', 'refs/merge-pr')).toBe('');
    });

    it('deletes its ref when it refuses', () => {
      writeProof(publishPrHead('docs/a.md'));
      advanceOriginMain();

      mergePr();

      expect(git('for-each-ref', 'refs/merge-pr')).toBe('');
    });

    it('keeps checking the fetched main when another process moves origin/main', () => {
      writeProof(publishPrHead('docs/a.md'));
      advanceOriginMain();
      writeFixtureFile('clobbers-origin-main', git('rev-parse', 'main'));

      const { status, output } = mergePr();

      expect(status).not.toBe(0);
      expect(output).toContain('main is not in');
      expect(hasAskedToMerge()).toBe(false);
    });

    it('fails, saying the PR is merged, when the squash commit is not in the fetched main', () => {
      writeProof(publishPrHead('docs/a.md'));
      writeFixtureFile('reports-off-main-commit', '');

      const { status, output } = mergePr();

      expect(status).not.toBe(0);
      expect(output).toContain('MERGED, but');
      expect(output).toContain('is not in the fetched main');
    });

    it('refuses, before any fetch, a git config that rewrites the URL', () => {
      writeProof(publishPrHead('docs/a.md'));
      writeFixtureFile('.gitconfig', '[url "git@forge.test:"]\n\tinsteadOf = https://github.com/');

      const { status, output } = mergePr();

      expect(status).not.toBe(0);
      expect(output).toContain('git config rewrites https://github.com/owner/repo.git');
      expect(output).not.toContain('forge.test');
      expect(existsSync(join(fixture, 'fetch-calls'))).toBe(false);
      expect(hasAskedToMerge()).toBe(false);
    });

    it('refuses when main cannot be fetched before the merge', () => {
      writeProof(publishPrHead('docs/a.md'));
      rmSync(join(fixture, 'origin.git'), { recursive: true });

      const { status, output } = mergePr();

      expect(status).not.toBe(0);
      expect(output).toContain('cannot fetch main from https://github.com/owner/repo.git');
      expect(output).not.toContain('MERGED');
      expect(hasAskedToMerge()).toBe(false);
    });

    it('fails, saying the PR is merged, when main cannot be fetched after the merge', () => {
      writeProof(publishPrHead('docs/a.md'));
      writeFixtureFile('unreachable-after-merge', '');

      const { status, output } = mergePr();

      expect(status).not.toBe(0);
      expect(output).toContain('PR 7 is MERGED, but cannot fetch main');
    });

    it.each([
      'http://github.com/owner/repo/pull/7',
      'https://forge.test/owner/repo/pull/7',
      'https://github.com.forge.test/owner/repo/pull/7',
      'https://user:hunter2@github.com/owner/repo/pull/7',
      'https://github.com/owner/repo@hunter2/pull/7',
      'https://github.com/owner/repo/pull/7?token=hunter2',
      'https://github.com/owner/repo',
    ])('refuses the PR URL %s without printing its credentials', (url) => {
      writeProof(publishPrHead('docs/a.md'));
      writeFixtureFile('pr-url', url);

      const { status, output } = mergePr();

      expect(status).not.toBe(0);
      expect(output).toContain('not a https://github.com/ pull request');
      expect(output).not.toContain('hunter2');
      expect(hasAskedToMerge()).toBe(false);
    });
  });

  describe('guard files', () => {
    const GUARD_PATHS = ['.husky/commit-msg', 'scripts/pre-push.sh', 'scripts/pre-push.conf', '.claude/hooks/block.py', '.claude/settings.json'];

    it.each(GUARD_PATHS)('refuses a PR touching %s', (path) => {
      writeProof(publishPrHead(path));

      const { status, output } = mergePr();

      expect(status).not.toBe(0);
      expect(output).toContain(path);
      expect(output).toContain(OVERRIDE);
      expect(hasAskedToMerge()).toBe(false);
    });

    it.each(['.Husky/commit-msg', 'Scripts/Pre-Push.sh', 'scripts/Merge-PR.sh', '.Claude/Hooks/block.py', '.claude/Settings.json'])('refuses a PR touching the case variant %s', (path) => {
      writeProof(publishIndexOnlyPrHead(path));

      const { status, output } = mergePr();

      expect(status).not.toBe(0);
      expect(output).toContain(path);
      expect(hasAskedToMerge()).toBe(false);
    });

    it.each(['GIT_LITERAL_PATHSPECS', 'GIT_NOGLOB_PATHSPECS'])('refuses a guard file with %s set', (variable) => {
      writeProof(publishPrHead('scripts/pre-push.sh'));

      const { status, output } = mergePrWithEnv({ [variable]: '1' });

      expect(status).not.toBe(0);
      expect(output).toContain('scripts/pre-push.sh');
      expect(hasAskedToMerge()).toBe(false);
    });

    it('refuses a PR editing the merge script', () => {
      writeProof(publishPrHead('docs/a.md'));
      writeRepoFile('scripts/merge-pr.sh', `${SCRIPT}\n# edited\n`);
      const sha = commitAll('edit the merge script');
      writeFixtureFile('pr-head', sha);
      writeProof(sha);

      const { status, output } = mergePr();

      expect(status).not.toBe(0);
      expect(output).toContain('scripts/merge-pr.sh');
      expect(hasAskedToMerge()).toBe(false);
    });

    it('refuses a PR moving a guard file away', () => {
      mkdirSync(join(repo, 'docs'));
      git('mv', '.husky/pre-push', 'docs/pre-push');
      const sha = commitAll('move the hook');
      writeFixtureFile('pr-head', sha);
      writeProof(sha);

      const { status, output } = mergePr();

      expect(status).not.toBe(0);
      expect(output).toContain('.husky/pre-push');
      expect(hasAskedToMerge()).toBe(false);
    });

    it('merges with the named override and logs it with the files', () => {
      writeProof(publishPrHead('scripts/pre-push.sh'));

      const { status, output } = mergePr('7', OVERRIDE);

      expect(status).toBe(0);
      expect(output).toContain(`override ${OVERRIDE}`);
      expect(output).toContain('scripts/pre-push.sh');
      expect(hasAskedToMerge()).toBe(true);
    });

    it('still asks for a proof under the override', () => {
      publishPrHead('scripts/pre-push.sh');

      const { status } = mergePr('7', OVERRIDE);

      expect(status).not.toBe(0);
      expect(hasAskedToMerge()).toBe(false);
    });
  });
});
