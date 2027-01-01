import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const LIB = join(dirname(fileURLToPath(import.meta.url)), 'pre-push-lib.sh');
const PRE_PUSH_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'pre-push.sh');
const ZEROS = '0'.repeat(40);
const INVENTED_NAME = 'Zorbulax';
const OTHER_INVENTED_NAME = 'quenthira';
const NOT_IN_CI = '';
const ACCENTED_NAME = 'Quorvélin';
const ACCENTED_NAME_OTHER_CASE = 'QUORVÉLIN';
const NEUTRAL_MESSAGE = 'update a file';
const BYTE_OUTSIDE_UTF8 = Buffer.from([0xe9, 0x20]);
const CALLER_IN_C = { LC_ALL: 'C' };
const CALLER_IN_UTF8 = { LC_ALL: 'en_US.UTF-8' };
const FOUND = 'personal or client-specific name found:';

let repo: string;
let scratch: string;

const cleanEnv = (extra: Record<string, string> = {}) => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith('GIT_') && !key.startsWith('OPENFLEET_')) env[key] = value;
  }
  return { ...env, ...extra };
};

const git = (...args: string[]): string => {
  const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, encoding: 'utf8', env: cleanEnv(ISOLATED_GIT_CONFIG) });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
};

const commitFile = ({ path, content, message = `add ${path}` }: { path: string; content: string | Buffer; message?: string }): string => {
  mkdirSync(join(repo, dirname(path)), { recursive: true });
  writeFileSync(join(repo, path), content);
  git('add', '-A');
  git('commit', '-q', '-m', message);
  return git('rev-parse', 'HEAD');
};

const writeNamesList = (content: string | Buffer): string => {
  const listPath = join(scratch, 'names.txt');
  writeFileSync(listPath, content);
  return listPath;
};

const pushLine = ({ localSha, branch = 'feature' }: { localSha: string; branch?: string }) => `refs/heads/${branch} ${localSha} refs/heads/${branch} ${ZEROS}\n`;

const ISOLATED_GIT_CONFIG = { GIT_CONFIG_GLOBAL: '/nonexistent/gitconfig', GIT_CONFIG_NOSYSTEM: '1' };
const GREP_COLOR_ALWAYS = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'color.grep', GIT_CONFIG_VALUE_0: 'always' };

const refuseForbiddenNames = ({ stdin, env, remote = 'origin', command = 'refuse_forbidden_names' }: { stdin: string; env: Record<string, string>; remote?: string; command?: string }) => {
  const result = spawnSync('/bin/sh', ['-c', `. "${LIB}"; ${command} ${remote}`], { cwd: repo, input: stdin, encoding: 'utf8', env: cleanEnv({ ...ISOLATED_GIT_CONFIG, ...env }) });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
};

const refusalOutputOf = (namesFileContent: string | Buffer, stdin: string, extra: { env?: Record<string, string>; remote?: string } = {}) =>
  refuseForbiddenNames({ stdin, remote: extra.remote, env: { OPENFLEET_FORBIDDEN_NAMES_FILE: writeNamesList(namesFileContent), CI: NOT_IN_CI, ...extra.env } });

const commitThenRemove = ({ path, content }: { path: string; content: string | Buffer }) => {
  const addingSha = commitFile({ path, content, message: NEUTRAL_MESSAGE });
  git('rm', '-q', path);
  git('commit', '-q', '-m', NEUTRAL_MESSAGE);
  return { addingSha, localSha: git('rev-parse', 'HEAD') };
};

const shortSha = (sha: string) => git('rev-parse', '--short', sha);

const printedLines = (stderr: string) => stderr.split('\n').filter(Boolean);

const entryRefusal = (entry: number, sha: string) => `${FOUND} file or folder name, entry ${entry} of git ls-tree -r --name-only ${shortSha(sha)}`;

const commitRefusal = (sha: string) => `${FOUND} commit ${shortSha(sha)}`;

const shimFolderWith = (tool: string, script: string): string => {
  const shimFolder = join(scratch, `shim-${tool}`);
  mkdirSync(shimFolder);
  writeFileSync(join(shimFolder, tool), `#!/bin/sh\n${script}\n`);
  chmodSync(join(shimFolder, tool), 0o755);
  return shimFolder;
};

const pathWithShim = (tool: string, script: string) => `${shimFolderWith(tool, script)}:${process.env.PATH}`;

const pathWithGitShim = (interception: string) => {
  const realGit = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  return pathWithShim('git', `${interception}\nexec "${realGit}" "$@"`);
};

const removeAndCommit = (path: string): string => {
  git('rm', '-q', path);
  git('commit', '-q', '-m', NEUTRAL_MESSAGE);
  return git('rev-parse', 'HEAD');
};

const publish = (sha: string) => git('update-ref', 'refs/remotes/origin/main', sha);

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'forbidden-names-repo-'));
  scratch = mkdtempSync(join(tmpdir(), 'forbidden-names-list-'));
  git('init', '-q', '-b', 'main');
  const mainSha = commitFile({ path: 'README.md', content: 'hello\n' });
  git('update-ref', 'refs/remotes/origin/main', mainSha);
  git('checkout', '-q', '-b', 'feature');
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  rmSync(scratch, { recursive: true, force: true });
});

describe('refuse_forbidden_names', () => {
  describe('tracked files', () => {
    it('refuses with file:line only, never the name nor the line content', () => {
      const lineContent = `the owner is ${INVENTED_NAME.toUpperCase()} indeed`;
      const localSha = commitFile({ path: 'notes/a.md', content: `clean\n${lineContent}\n` });
      const namesList = writeNamesList(`${INVENTED_NAME.toLowerCase()}\n`);

      const { status, stdout, stderr } = refuseForbiddenNames({ stdin: pushLine({ localSha }), env: { OPENFLEET_FORBIDDEN_NAMES_FILE: namesList, CI: NOT_IN_CI } });

      expect(status).not.toBe(0);
      expect(stderr).toContain('personal or client-specific name found: notes/a.md:2');
      const everythingPrinted = `${stdout}${stderr}`.toLowerCase();
      expect(everythingPrinted).not.toContain(INVENTED_NAME.toLowerCase());
      expect(everythingPrinted).not.toContain('the owner is');
    });

    it('prints one refusal per file:line, deduplicated when several names hit the same line', () => {
      const localSha = commitFile({ path: 'notes/b.md', content: `${INVENTED_NAME} and ${OTHER_INVENTED_NAME}\n` });
      const namesList = writeNamesList(`${INVENTED_NAME}\n${OTHER_INVENTED_NAME}\n`);

      const { stderr } = refuseForbiddenNames({ stdin: pushLine({ localSha }), env: { OPENFLEET_FORBIDDEN_NAMES_FILE: namesList, CI: NOT_IN_CI } });

      const refusals = stderr.split('\n').filter((line) => line.includes('notes/b.md:1'));
      expect(refusals).toHaveLength(1);
    });

    it('passes when no tracked file contains a listed name', () => {
      const localSha = commitFile({ path: 'notes/c.md', content: 'nothing special\n' });
      const namesList = writeNamesList(`${INVENTED_NAME}\n`);

      const { status, stderr } = refuseForbiddenNames({ stdin: pushLine({ localSha }), env: { OPENFLEET_FORBIDDEN_NAMES_FILE: namesList, CI: NOT_IN_CI } });

      expect(status).toBe(0);
      expect(stderr).toBe('');
    });
  });

  describe('the names list', () => {
    it('skips the step with a one-line warning when the list is absent', () => {
      const localSha = commitFile({ path: 'notes/d.md', content: `${INVENTED_NAME}\n` });
      const absentList = join(scratch, 'absent.txt');

      const { status, stderr } = refuseForbiddenNames({ stdin: pushLine({ localSha }), env: { OPENFLEET_FORBIDDEN_NAMES_FILE: absentList, CI: NOT_IN_CI } });

      expect(status).toBe(0);
      expect(stderr).toBe('forbidden-names list not found: step skipped\n');
    });

    it.each([['an empty file', ''], ['blank lines only', '\n  \n\t\n']])('reports the step as skipped with %s', (_label, content) => {
      const localSha = commitFile({ path: 'notes/e.md', content: `${INVENTED_NAME}\n` });

      const { status, stderr } = refusalOutputOf(content, pushLine({ localSha }));

      expect(status).toBe(0);
      expect(stderr).toBe('forbidden-names list holds no name: step skipped\n');
    });

    it('prints nothing for a clean push when the list holds names and blank lines', () => {
      const localSha = commitFile({ path: 'notes/e2.md', content: 'clean\n' });

      const { status, stderr } = refusalOutputOf(`\n${INVENTED_NAME}\n  \n\n`, pushLine({ localSha }));

      expect(status).toBe(0);
      expect(stderr).toBe('');
    });

    it.each([['nothing around it', INVENTED_NAME], ['spaces around it', `  ${INVENTED_NAME}  `], ['tabs around it', `\t${INVENTED_NAME}\t`]])('finds an entry written with %s', (_label, entry) => {
      const localSha = commitFile({ path: 'notes/e3.md', content: `by ${INVENTED_NAME}.\n`, message: NEUTRAL_MESSAGE });

      const { status, stderr } = refusalOutputOf(`${entry}\n`, pushLine({ localSha }));

      expect(status).toBe(1);
      expect(printedLines(stderr)).toEqual([commitRefusal(localSha), `${FOUND} notes/e3.md:1`]);
    });

    it('defaults to ~/.config/openfleet/forbidden-names.txt', () => {
      const result = spawnSync('/bin/sh', ['-c', `. "${LIB}"; printf '%s' "$FORBIDDEN_NAMES_DEFAULT_PATH"`], { encoding: 'utf8', env: cleanEnv({ HOME: scratch }) });

      expect(result.stdout).toBe(join(scratch, '.config', 'openfleet', 'forbidden-names.txt'));
    });
  });

  describe('the pushed range', () => {
    it('refuses a name in a commit message of the pushed commits, naming the short sha only', () => {
      const localSha = commitFile({ path: 'notes/f.md', content: 'clean\n', message: `for ${INVENTED_NAME}` });
      const namesList = writeNamesList(`${INVENTED_NAME}\n`);

      const { status, stdout, stderr } = refuseForbiddenNames({ stdin: pushLine({ localSha }), env: { OPENFLEET_FORBIDDEN_NAMES_FILE: namesList, CI: NOT_IN_CI } });

      expect(status).not.toBe(0);
      expect(stderr).toContain(`personal or client-specific name found: commit ${git('rev-parse', '--short', localSha)}`);
      expect(`${stdout}${stderr}`.toLowerCase()).not.toContain(INVENTED_NAME.toLowerCase());
    });

    it('refuses a name in the branch name without printing it', () => {
      const branch = `feature-${OTHER_INVENTED_NAME}`;
      const localSha = commitFile({ path: 'notes/g.md', content: 'clean\n' });
      const namesList = writeNamesList(`${OTHER_INVENTED_NAME}\n`);

      const { status, stdout, stderr } = refuseForbiddenNames({ stdin: pushLine({ localSha, branch }), env: { OPENFLEET_FORBIDDEN_NAMES_FILE: namesList, CI: NOT_IN_CI } });

      expect(status).not.toBe(0);
      expect(stderr).toContain('personal or client-specific name found: branch name');
      expect(`${stdout}${stderr}`.toLowerCase()).not.toContain(OTHER_INVENTED_NAME);
    });

    it('ignores a name in a commit that is already on origin', () => {
      const publishedSha = commitFile({ path: 'notes/h.md', content: 'clean\n', message: `for ${INVENTED_NAME}` });
      git('update-ref', 'refs/remotes/origin/main', publishedSha);
      const localSha = commitFile({ path: 'notes/i.md', content: 'clean\n' });
      const namesList = writeNamesList(`${INVENTED_NAME}\n`);

      const { status } = refuseForbiddenNames({ stdin: pushLine({ localSha }), env: { OPENFLEET_FORBIDDEN_NAMES_FILE: namesList, CI: NOT_IN_CI } });

      expect(status).toBe(0);
    });
  });

  describe('the pushed tree, not the working copy', () => {
    it('refuses a pushed blob even when the working copy deleted the file without committing', () => {
      const localSha = commitFile({ path: 'notes/k.md', content: `${INVENTED_NAME}\n` });
      rmSync(join(repo, 'notes/k.md'));

      const { status, stderr } = refusalOutputOf(`${INVENTED_NAME}\n`, pushLine({ localSha }));

      expect(status).toBe(1);
      expect(stderr).toContain('personal or client-specific name found: notes/k.md:1');
    });

    it('passes a clean pushed tree even when an uncommitted draft holds a name', () => {
      const localSha = commitFile({ path: 'notes/l.md', content: 'clean\n' });
      writeFileSync(join(repo, 'notes/l.md'), `${INVENTED_NAME} draft\n`);

      const { status } = refusalOutputOf(`${INVENTED_NAME}\n`, pushLine({ localSha }));

      expect(status).toBe(0);
    });

    it('reads a file that holds a NUL byte', () => {
      const localSha = commitFile({ path: 'data/m.bin', content: `\0${INVENTED_NAME}\n` });

      const { stderr } = refusalOutputOf(`${INVENTED_NAME}\n`, pushLine({ localSha }));

      expect(stderr).toContain('personal or client-specific name found: data/m.bin:1');
    });

    it('refuses an intermediate commit that adds a name a later commit removes', () => {
      const leakingSha = commitFile({ path: 'notes/n.md', content: `${INVENTED_NAME}\n` });
      git('rm', '-q', 'notes/n.md');
      git('commit', '-q', '-m', 'remove the file');
      const localSha = git('rev-parse', 'HEAD');

      const { status, stdout, stderr } = refusalOutputOf(`${INVENTED_NAME}\n`, pushLine({ localSha }));

      expect(status).toBe(1);
      expect(stderr).toContain(`personal or client-specific name found: commit ${git('rev-parse', '--short', leakingSha)}`);
      expect(`${stdout}${stderr}`.toLowerCase()).not.toContain(INVENTED_NAME.toLowerCase());
    });
  });

  describe('output safety', () => {
    it('never prints a matching line when git is configured to colour its results', () => {
      const lineContent = `private ${INVENTED_NAME} sentence`;
      const localSha = commitFile({ path: 'notes/o.md', content: `${lineContent}\n` });

      const { stdout, stderr } = refusalOutputOf(`${INVENTED_NAME}\n`, pushLine({ localSha }), { env: GREP_COLOR_ALWAYS });

      expect(stderr).toContain('personal or client-specific name found: notes/o.md:1');
      expect(`${stdout}${stderr}`).not.toContain('private');
      expect(`${stdout}${stderr}`).not.toContain('\u001b');
    });

    it('keeps a path that contains a colon whole', () => {
      const localSha = commitFile({ path: 'notes/a:b.md', content: `${INVENTED_NAME}\n` });

      const { stderr } = refusalOutputOf(`${INVENTED_NAME}\n`, pushLine({ localSha }), { env: GREP_COLOR_ALWAYS });

      expect(stderr).toContain('personal or client-specific name found: notes/a:b.md:1');
    });

    it('masks a path that contains a name', () => {
      const localSha = commitFile({ path: `notes/${INVENTED_NAME}-plan.md`, content: `${INVENTED_NAME}\n` });

      const { status, stdout, stderr } = refusalOutputOf(`${INVENTED_NAME}\n`, pushLine({ localSha }), { env: GREP_COLOR_ALWAYS });

      expect(status).toBe(1);
      expect(stderr).toContain('personal or client-specific name found: <masked path>:1');
      expect(`${stdout}${stderr}`.toLowerCase()).not.toContain(INVENTED_NAME.toLowerCase());
    });

    it('fails the check with the step name only when git cannot read the pushed commit', () => {
      const unknownSha = 'f'.repeat(40);

      const { status, stderr } = refusalOutputOf(`${INVENTED_NAME}\n`, pushLine({ localSha: unknownSha }));

      expect(status).not.toBe(0);
      expect(stderr).toContain('forbidden-names check failed: tree file names');
    });
  });

  describe('a check that cannot run never passes', () => {
    it('fails when the names list is a directory, even with a name in the pushed tree', () => {
      const localSha = commitFile({ path: 'notes/w.md', content: `${INVENTED_NAME}\n` });
      const listIsADirectory = join(scratch, 'a-directory');
      mkdirSync(listIsADirectory);

      const { status, stdout, stderr } = refuseForbiddenNames({ stdin: pushLine({ localSha }), env: { OPENFLEET_FORBIDDEN_NAMES_FILE: listIsADirectory, CI: NOT_IN_CI } });

      expect(status).toBe(2);
      expect(stderr).toContain('forbidden-names check failed: names list');
      expect(`${stdout}${stderr}`.toLowerCase()).not.toContain(INVENTED_NAME.toLowerCase());
      expect(stderr).not.toContain(listIsADirectory);
    });

    it.skipIf(process.getuid?.() === 0)('fails, rather than skipping, when a parent folder of the names list cannot be entered', () => {
      const localSha = commitFile({ path: 'notes/lk.md', content: `${INVENTED_NAME}\n` });
      const lockedFolder = join(scratch, 'locked');
      mkdirSync(lockedFolder);
      writeFileSync(join(lockedFolder, 'names.txt'), `${INVENTED_NAME}\n`);
      chmodSync(lockedFolder, 0o000);

      const { status, stderr } = refuseForbiddenNames({ stdin: pushLine({ localSha }), env: { OPENFLEET_FORBIDDEN_NAMES_FILE: join(lockedFolder, 'names.txt'), CI: NOT_IN_CI } });
      chmodSync(lockedFolder, 0o755);

      expect(status).toBe(2);
      expect(stderr).toContain('forbidden-names check failed: names list');
      expect(stderr).not.toContain('locked');
    });

    it('fails when a parent of the names list path is a regular file', () => {
      const localSha = commitFile({ path: 'notes/nd.md', content: `${INVENTED_NAME}\n` });
      const regularFile = join(scratch, 'regular-file');
      writeFileSync(regularFile, 'x\n');

      const { status, stderr } = refuseForbiddenNames({ stdin: pushLine({ localSha }), env: { OPENFLEET_FORBIDDEN_NAMES_FILE: join(regularFile, 'names.txt'), CI: NOT_IN_CI } });

      expect(status).toBe(2);
      expect(stderr).toContain('forbidden-names check failed: names list');
    });

    it('skips with the warning when the parent folder of the names list does not exist', () => {
      const localSha = commitFile({ path: 'notes/np.md', content: `${INVENTED_NAME}\n` });

      const { status, stderr } = refuseForbiddenNames({ stdin: pushLine({ localSha }), env: { OPENFLEET_FORBIDDEN_NAMES_FILE: join(scratch, 'missing-folder', 'names.txt'), CI: NOT_IN_CI } });

      expect(status).toBe(0);
      expect(stderr).toBe('forbidden-names list not found: step skipped\n');
    });

    it('fails when a tool of the masking step errors, instead of losing the refusal', () => {
      const localSha = commitFile({ path: 'notes/ma.md', content: `${INVENTED_NAME}\n` });
      const path = pathWithGitShim('for argument in "$@"; do case $argument in candidate|*/candidate) exit 2 ;; esac; done');

      const refWithoutBranchName = `refs/pull/1/head ${localSha} refs/pull/1/head ${ZEROS}\n`;

      const { status, stderr } = refuseForbiddenNames({ stdin: refWithoutBranchName, env: { OPENFLEET_FORBIDDEN_NAMES_FILE: writeNamesList(`${INVENTED_NAME}\n`), CI: NOT_IN_CI, PATH: path } });

      expect(status).toBe(2);
      expect(stderr).toContain('forbidden-names check failed: ref and path names');
    });

    it.skipIf(process.getuid?.() === 0)('fails when the names list has no read permission', () => {
      const localSha = commitFile({ path: 'notes/x.md', content: `${INVENTED_NAME}\n` });
      const namesList = writeNamesList(`${INVENTED_NAME}\n`);
      chmodSync(namesList, 0o000);

      const { status, stderr } = refuseForbiddenNames({ stdin: pushLine({ localSha }), env: { OPENFLEET_FORBIDDEN_NAMES_FILE: namesList, CI: NOT_IN_CI } });

      expect(status).toBe(2);
      expect(stderr).toContain('forbidden-names check failed: names list');
    });

    it('fails when git cannot list the commits of the push', () => {
      const lostParentSha = commitFile({ path: 'notes/y.md', content: 'clean\n' });
      const localSha = commitFile({ path: 'notes/y2.md', content: 'clean\n' });
      rmSync(join(repo, '.git', 'objects', lostParentSha.slice(0, 2), lostParentSha.slice(2)), { force: true });

      const { status, stderr } = refusalOutputOf(`${INVENTED_NAME}\n`, pushLine({ localSha }));

      expect(status).toBe(2);
      expect(stderr).toContain('forbidden-names check failed: pushed commits');
    });
  });

  describe('a file name the check cannot read safely', () => {
    it.each([['a line feed', 'notes/line\nfeed.md'], ['the 0x1f byte', 'notes/unit\u001fseparator.md']])('refuses the push without printing the name when a pushed file name holds %s', (_label, path) => {
      const localSha = commitFile({ path, content: `${INVENTED_NAME}\n` });

      const { status, stdout, stderr } = refusalOutputOf(`${INVENTED_NAME}\n`, pushLine({ localSha }));

      expect(status).toBe(2);
      expect(stderr).toContain('unsupported file name (control character)');
      expect(`${stdout}${stderr}`).not.toContain('notes/');
    });
  });

  describe('the files an unpublished commit adds', () => {
    it('refuses a merge commit whose conflict resolution introduces a name that a later commit removes', () => {
      commitFile({ path: 'notes/mg.txt', content: 'base\n' });
      git('checkout', '-q', '-b', 'side');
      commitFile({ path: 'notes/mg.txt', content: 'side\n' });
      git('checkout', '-q', 'feature');
      commitFile({ path: 'notes/mg.txt', content: 'feature\n' });
      spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'merge', '-q', '--no-edit', 'side'], { cwd: repo, env: cleanEnv(ISOLATED_GIT_CONFIG) });
      git('rev-parse', '-q', '--verify', 'MERGE_HEAD');
      writeFileSync(join(repo, 'notes/mg.txt'), `${INVENTED_NAME}\n`);
      git('add', '-A');
      git('commit', '-q', '-m', 'merge side');
      const mergeSha = git('rev-parse', 'HEAD');
      expect(git('rev-list', '--parents', '-n1', 'HEAD').split(' ')).toHaveLength(3);
      git('rm', '-q', 'notes/mg.txt');
      git('commit', '-q', '-m', 'remove the file');
      const localSha = git('rev-parse', 'HEAD');

      const { status, stderr } = refusalOutputOf(`${INVENTED_NAME}\n`, pushLine({ localSha }));

      expect(status).toBe(1);
      expect(stderr).toContain(`personal or client-specific name found: commit ${git('rev-parse', '--short', mergeSha)}`);
    });

    it('refuses a commit that replaces a symbolic link with a file holding a name which a later commit removes', () => {
      symlinkSync('README.md', join(repo, 'link'));
      git('add', '-A');
      git('commit', '-q', '-m', 'add a link');
      unlinkSync(join(repo, 'link'));
      writeFileSync(join(repo, 'link'), `${INVENTED_NAME}\n`);
      git('add', '-A');
      git('commit', '-q', '-m', 'turn the link into a file');
      const leakingSha = git('rev-parse', 'HEAD');
      git('rm', '-q', 'link');
      git('commit', '-q', '-m', 'remove the file');
      const localSha = git('rev-parse', 'HEAD');

      const { status, stderr } = refusalOutputOf(`${INVENTED_NAME}\n`, pushLine({ localSha }));

      expect(status).toBe(1);
      expect(stderr).toContain(`personal or client-specific name found: commit ${git('rev-parse', '--short', leakingSha)}`);
    });

    it('refuses a commit that adds a binary file holding a name which a later commit removes', () => {
      const leakingSha = commitFile({ path: 'data/z.bin', content: `\0${INVENTED_NAME}\n` });
      git('rm', '-q', 'data/z.bin');
      git('commit', '-q', '-m', 'remove the file');
      const localSha = git('rev-parse', 'HEAD');

      const { status, stdout, stderr } = refusalOutputOf(`${INVENTED_NAME}\n`, pushLine({ localSha }));

      expect(status).toBe(1);
      expect(stderr).toContain(`personal or client-specific name found: commit ${git('rev-parse', '--short', leakingSha)}`);
      expect(`${stdout}${stderr}`.toLowerCase()).not.toContain(INVENTED_NAME.toLowerCase());
    });

    it('refuses a commit that adds a file marked -diff holding a name which a later commit removes', () => {
      commitFile({ path: '.gitattributes', content: '*.dat -diff\n' });
      const leakingSha = commitFile({ path: 'data/v.dat', content: `${INVENTED_NAME}\n` });
      git('rm', '-q', 'data/v.dat');
      git('commit', '-q', '-m', 'remove the file');
      const localSha = git('rev-parse', 'HEAD');

      const { status, stderr } = refusalOutputOf(`${INVENTED_NAME}\n`, pushLine({ localSha }));

      expect(status).toBe(1);
      expect(stderr).toContain(`personal or client-specific name found: commit ${git('rev-parse', '--short', leakingSha)}`);
    });
  });

  describe('one search over all the files of a commit', () => {
    it('refuses a root commit whose content holds a listed name', () => {
      git('checkout', '-q', '--orphan', 'rooted');
      git('rm', '-q', '-r', '-f', '.');
      writeFileSync(join(repo, 'keep.md'), 'clean\n');
      const rootSha = commitFile({ path: 'notes/root.md', content: `${INVENTED_NAME}\n`, message: NEUTRAL_MESSAGE });
      const localSha = removeAndCommit('notes/root.md');

      const { status, stderr } = refusalOutputOf(`${INVENTED_NAME}\n`, pushLine({ localSha }));

      expect(status).toBe(1);
      expect(printedLines(stderr)).toEqual([commitRefusal(rootSha)]);
    });

    it('refuses a commit that holds a name in one file among several', () => {
      writeFileSync(join(repo, 'a-first.md'), 'clean\n');
      writeFileSync(join(repo, 'b-second.md'), `${INVENTED_NAME}\n`);
      writeFileSync(join(repo, 'c-third.md'), 'clean too\n');
      git('add', '-A');
      git('commit', '-q', '-m', NEUTRAL_MESSAGE);
      const addingSha = git('rev-parse', 'HEAD');
      const localSha = removeAndCommit('b-second.md');

      const { status, stderr } = refusalOutputOf(`${INVENTED_NAME}\n`, pushLine({ localSha }));

      expect(status).toBe(1);
      expect(printedLines(stderr)).toEqual([commitRefusal(addingSha)]);
    });

    it('leaves the working copy out of a commit that only removes files', () => {
      commitFile({ path: 'notes/keep.md', content: 'clean\n' });
      commitFile({ path: 'notes/gone.md', content: 'clean\n' });
      const localSha = removeAndCommit('notes/gone.md');
      writeFileSync(join(repo, 'notes/keep.md'), `${INVENTED_NAME}\n`);

      const { status, stderr } = refusalOutputOf(`${INVENTED_NAME}\n`, pushLine({ localSha }));

      expect(status).toBe(0);
      expect(stderr).toBe('');
    });

    it('passes a commit that adds a submodule entry whose object is absent', () => {
      git('update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},vendor/sub`);
      git('commit', '-q', '-m', NEUTRAL_MESSAGE);
      const localSha = git('rev-parse', 'HEAD');

      const { status, stderr } = refusalOutputOf(`${INVENTED_NAME}\n`, pushLine({ localSha }));

      expect(status).toBe(0);
      expect(stderr).toBe('');
    });

    it('fails when the search of the files of a commit cannot run', () => {
      const localSha = commitFile({ path: 'notes/big.md', content: 'clean\n', message: NEUTRAL_MESSAGE });
      const blob = git('rev-parse', `${localSha}:notes/big.md`);
      const path = pathWithGitShim(`case " $* " in *" grep "*" ${blob}"*) exit 126 ;; esac`);

      const { status, stderr } = refusalOutputOf(`${INVENTED_NAME}\n`, pushLine({ localSha }), { env: { PATH: path } });

      expect(status).toBe(2);
      expect(stderr).toBe('forbidden-names check failed: commit files\n');
    });
  });

  describe('the remote the push targets', () => {
    it('checks a commit another remote already holds when the target remote lacks it', () => {
      const localSha = commitFile({ path: 'notes/p.md', content: 'clean\n', message: `for ${INVENTED_NAME}` });
      git('update-ref', 'refs/remotes/fork/feature', localSha);

      const toOrigin = refusalOutputOf(`${INVENTED_NAME}\n`, pushLine({ localSha }), { remote: 'origin' });
      const toFork = refusalOutputOf(`${INVENTED_NAME}\n`, pushLine({ localSha }), { remote: 'fork' });

      expect(toOrigin.status).toBe(1);
      expect(toFork.status).toBe(0);
    });

    it('checks every commit when the target remote is unknown', () => {
      const localSha = commitFile({ path: 'notes/q.md', content: 'clean\n', message: `for ${INVENTED_NAME}` });

      const { status } = refusalOutputOf(`${INVENTED_NAME}\n`, pushLine({ localSha }), { remote: 'nowhere' });

      expect(status).toBe(1);
    });
  });

  describe('the names list format and the pushed refs', () => {
    it('reads a list written with a BOM and CRLF line endings', () => {
      const localSha = commitFile({ path: 'notes/r.md', content: `${INVENTED_NAME}\n` });

      const { status } = refusalOutputOf(`﻿${INVENTED_NAME}\r\n\r\n`, pushLine({ localSha }));

      expect(status).toBe(1);
    });

    it('does not compare a deleted branch name', () => {
      const deletion = `(delete) ${ZEROS} refs/heads/feature-${OTHER_INVENTED_NAME} ${'a'.repeat(40)}\n`;

      const { status, stderr } = refusalOutputOf(`${OTHER_INVENTED_NAME}\n`, deletion);

      expect(status).toBe(0);
      expect(stderr).toBe('forbidden-names check: no pushed ref to compare: step skipped\n');
    });

    it('compares the short branch name, never the refs/heads/ prefix', () => {
      const localSha = commitFile({ path: 'notes/s.md', content: 'clean\n' });

      const { status } = refusalOutputOf('heads\n', pushLine({ localSha }));

      expect(status).toBe(0);
    });

    it('scans every pushed ref', () => {
      const cleanSha = commitFile({ path: 'notes/t.md', content: 'clean\n' });
      const leakingSha = commitFile({ path: 'notes/u.md', content: `${INVENTED_NAME}\n` });
      const twoRefs = pushLine({ localSha: cleanSha, branch: 'one' }) + pushLine({ localSha: leakingSha, branch: 'two' });

      const { status, stderr } = refusalOutputOf(`${INVENTED_NAME}\n`, twoRefs);

      expect(status).toBe(1);
      expect(stderr).toContain('notes/u.md:1');
    });
  });

  describe('report_forbidden_names_check, the hook envelope', () => {
    const reportCheck = (namesFile: string, stdin: string) => refuseForbiddenNames({ stdin, command: 'report_forbidden_names_check', env: { OPENFLEET_FORBIDDEN_NAMES_FILE: namesFile, CI: NOT_IN_CI } });

    it('returns 0 and prints nothing when the push is clean', () => {
      const localSha = commitFile({ path: 'notes/ok.md', content: 'clean\n' });

      expect(reportCheck(writeNamesList(`${INVENTED_NAME}\n`), pushLine({ localSha }))).toEqual({ status: 0, stdout: '', stderr: '' });
    });

    it('returns 1 with the "name found" message when a name is in the push', () => {
      const localSha = commitFile({ path: 'notes/found.md', content: `${INVENTED_NAME}\n` });

      const { status, stderr } = reportCheck(writeNamesList(`${INVENTED_NAME}\n`), pushLine({ localSha }));

      expect(status).toBe(1);
      expect(stderr).toContain('a personal or client-specific name is in the push');
    });

    it('returns 2 with the "could not run" message when the check cannot run', () => {
      const localSha = commitFile({ path: 'notes/broken.md', content: 'clean\n' });
      const listIsADirectory = join(scratch, 'a-directory');
      mkdirSync(listIsADirectory);

      const { status, stderr } = reportCheck(listIsADirectory, pushLine({ localSha }));

      expect(status).toBe(2);
      expect(stderr).toContain('the names check could not run');
    });

    it('is the call the hook makes, keeping its exit code', () => {
      const hookScript = readFileSync(PRE_PUSH_SCRIPT, 'utf8');

      expect(hookScript).toContain('report_forbidden_names_check "$1" || exit $?');
    });
  });

  describe('CI', () => {
    it('reports the step as skipped when CI is set, with a matching name and with an absent list', () => {
      const localSha = commitFile({ path: 'notes/j.md', content: `${INVENTED_NAME}\n` });
      const namesList = writeNamesList(`${INVENTED_NAME}\n`);
      const skipped = { status: 0, stdout: '', stderr: 'forbidden-names check: CI is set: step skipped\n' };

      const withMatch = refuseForbiddenNames({ stdin: pushLine({ localSha }), env: { OPENFLEET_FORBIDDEN_NAMES_FILE: namesList, CI: 'true' } });
      const withAbsentList = refuseForbiddenNames({ stdin: pushLine({ localSha }), env: { OPENFLEET_FORBIDDEN_NAMES_FILE: join(scratch, 'absent.txt'), CI: 'false' } });

      expect(withMatch).toEqual(skipped);
      expect(withAbsentList).toEqual(skipped);
    });
  });

  describe('nothing to compare', () => {
    it('reports the step as skipped when the push carries no ref line', () => {
      const { status, stderr } = refusalOutputOf(`${INVENTED_NAME}\n`, '');

      expect(status).toBe(0);
      expect(stderr).toBe('forbidden-names check: no pushed ref to compare: step skipped\n');
    });
  });

  describe('file and folder names', () => {
    it.each([['a file name', `notes/${INVENTED_NAME}-plan.md`], ['a folder name', `${INVENTED_NAME}/a.md`]])('refuses a listed name in %s, by entry number', (_label, path) => {
      const localSha = commitFile({ path, content: 'clean\n', message: NEUTRAL_MESSAGE });

      const { status, stdout, stderr } = refusalOutputOf(`${INVENTED_NAME}\n`, pushLine({ localSha }));

      expect(status).toBe(1);
      expect(printedLines(stderr)).toEqual([commitRefusal(localSha), entryRefusal(2, localSha)]);
      expect(`${stdout}${stderr}`.toLowerCase()).not.toContain(INVENTED_NAME.toLowerCase());
    });

    it('refuses a commit that adds a listed file name which a later commit removes', () => {
      const { addingSha, localSha } = commitThenRemove({ path: `notes/${INVENTED_NAME}-plan.md`, content: 'clean\n' });

      const { status, stdout, stderr } = refusalOutputOf(`${INVENTED_NAME}\n`, pushLine({ localSha }));

      expect(status).toBe(1);
      expect(printedLines(stderr)).toEqual([commitRefusal(addingSha)]);
      expect(`${stdout}${stderr}`.toLowerCase()).not.toContain(INVENTED_NAME.toLowerCase());
    });

    const refusesOnlyCommit = (sha: string) => {
      const { status, stderr } = refusalOutputOf(`${INVENTED_NAME}\n`, pushLine({ localSha: git('rev-parse', 'HEAD') }));

      expect(status).toBe(1);
      expect(printedLines(stderr)).toEqual([commitRefusal(sha)]);
    };
    const namedPath = `notes/${INVENTED_NAME}-plan.md`;

    it('refuses a merge commit that introduces a listed file name', () => {
      commitFile({ path: 'notes/base.md', content: 'base\n', message: NEUTRAL_MESSAGE });
      git('checkout', '-q', '-b', 'side');
      commitFile({ path: 'notes/side.md', content: 'side\n', message: NEUTRAL_MESSAGE });
      git('checkout', '-q', 'feature');
      commitFile({ path: 'notes/own.md', content: 'own\n', message: NEUTRAL_MESSAGE });
      git('merge', '-q', '--no-ff', '--no-commit', 'side');
      const mergeSha = commitFile({ path: namedPath, content: 'clean\n', message: NEUTRAL_MESSAGE });
      removeAndCommit(namedPath);

      refusesOnlyCommit(mergeSha);
    });

    it('refuses a root commit that adds a listed file name', () => {
      git('checkout', '-q', '--orphan', 'rooted');
      git('rm', '-q', '-r', '-f', '.');
      writeFileSync(join(repo, 'keep.md'), 'clean\n');
      const rootSha = commitFile({ path: namedPath, content: 'clean\n', message: NEUTRAL_MESSAGE });
      removeAndCommit(namedPath);

      refusesOnlyCommit(rootSha);
    });

    it('refuses a commit that modifies a file with a listed name', () => {
      publish(commitFile({ path: namedPath, content: 'clean\n', message: NEUTRAL_MESSAGE }));
      const modifyingSha = commitFile({ path: namedPath, content: 'still clean\n', message: NEUTRAL_MESSAGE });
      removeAndCommit(namedPath);

      refusesOnlyCommit(modifyingSha);
    });

    it('refuses a commit that changes the type of a file with a listed name', () => {
      publish(commitFile({ path: namedPath, content: 'clean\n', message: NEUTRAL_MESSAGE }));
      unlinkSync(join(repo, namedPath));
      symlinkSync('../README.md', join(repo, namedPath));
      git('add', '-A');
      git('commit', '-q', '-m', NEUTRAL_MESSAGE);
      const typeChangingSha = git('rev-parse', 'HEAD');
      removeAndCommit(namedPath);

      refusesOnlyCommit(typeChangingSha);
    });

    it('fails on a control character in a file name that a later commit removes', () => {
      const { localSha } = commitThenRemove({ path: 'notes/line\nfeed.md', content: 'clean\n' });

      const { status, stderr } = refusalOutputOf(`${INVENTED_NAME}\n`, pushLine({ localSha }));

      expect(status).toBe(2);
      expect(stderr).toBe('forbidden-names check failed: unsupported file name (control character)\n');
    });
  });

  describe('a names list that is read safely or not at all', () => {
    const cleanPush = () => pushLine({ localSha: commitFile({ path: 'notes/clean.md', content: 'clean\n' }) });
    const listFailure = (reason: string) => `forbidden-names check failed: names list: ${reason}\n`;

    it('reads every name of a list with CR line endings', () => {
      const localSha = commitFile({ path: 'notes/cr.md', content: `${INVENTED_NAME}\n`, message: NEUTRAL_MESSAGE });

      const { status, stderr } = refusalOutputOf(`${OTHER_INVENTED_NAME}\r${INVENTED_NAME}\r`, pushLine({ localSha }));

      expect(status).toBe(1);
      expect(printedLines(stderr)).toEqual([commitRefusal(localSha), `${FOUND} notes/cr.md:1`]);
    });

    it.each([['a NUL byte', '\0'], ['another control byte', '\u0001']])('fails on %s', (_label, byte) => {
      const { status, stderr } = refusalOutputOf(`${INVENTED_NAME}${byte}\n`, cleanPush());

      expect(status).toBe(2);
      expect(stderr).toBe(listFailure('control character'));
    });

    it.each([['U+00A0', '\u00a0'], ['U+2009', '\u2009'], ['U+200B', '\u200b'], ['U+200E', '\u200e'], ['U+202C', '\u202c'], ['U+FEFF', '\ufeff'], ['U+00AD', '\u00ad'], ['U+3000', '\u3000'], ['the C1 control U+0085', '\u0085']])('fails on %s inside the list', (_label, character) => {
      const { status, stderr } = refusalOutputOf(`${OTHER_INVENTED_NAME}\n${INVENTED_NAME}${character}\nplain\n`, cleanPush());

      expect(status).toBe(2);
      expect(stderr).toBe(listFailure('unsupported space character'));
    });

    it('fails on a list that is not UTF-8', () => {
      const { status, stderr } = refusalOutputOf(Buffer.from(`${ACCENTED_NAME}\n`, 'latin1'), cleanPush(), { env: CALLER_IN_C });

      expect(status).toBe(2);
      expect(stderr).toBe(listFailure('not UTF-8'));
    });

    it('fails on a tab inside a name', () => {
      const { status, stderr } = refusalOutputOf('Zor\tbulax\n', cleanPush());

      expect(status).toBe(2);
      expect(stderr).toBe(listFailure('tab inside a name'));
    });

    it.each([['a plain name', 'Zorbu\\lax'], ['an accented name', 'Quorvé\\lin']])('fails on a backslash inside %s, without printing it', (_label, listed) => {
      const localSha = commitFile({ path: 'notes/backslash.md', content: `${listed}\n`, message: NEUTRAL_MESSAGE });

      const { status, stdout, stderr } = refusalOutputOf(`${listed}\n`, pushLine({ localSha }));

      expect(status).toBe(2);
      expect(stderr).toBe(listFailure('backslash inside a name'));
      expect(stdout).toBe('');
    });

    it.each([['is absent or fails', 'exit 127'], ['accepts an invalid byte', 'exec cat']])('fails when iconv %s', (_label, script) => {
      const path = pathWithShim('iconv', script);

      const { status, stderr } = refusalOutputOf(`${INVENTED_NAME}\n`, cleanPush(), { env: { PATH: path } });

      expect(status).toBe(2);
      expect(stderr).toBe(listFailure('iconv cannot be used'));
    });

    it('fails when the search for unsupported characters errors', () => {
      const realGrep = spawnSync('/bin/sh', ['-c', 'command -v grep'], { encoding: 'utf8' }).stdout.trim();
      const path = pathWithShim('grep', `for argument in "$@"; do case $argument in */space-patterns) exit 2 ;; esac; done\nexec "${realGrep}" "$@"`);

      const { status, stderr } = refusalOutputOf(`${INVENTED_NAME}\n`, cleanPush(), { env: { PATH: path } });

      expect(status).toBe(2);
      expect(stderr).toBe('forbidden-names check failed: names list\n');
    });
  });

  describe('comparisons in both locales', () => {
    const afterInvalidByte = (name: string) => Buffer.concat([BYTE_OUTSIDE_UTF8, Buffer.from(`${name}\n`)]);

    it.each([
      ['a name', INVENTED_NAME, INVENTED_NAME],
      ['an accented name in another case', ACCENTED_NAME, ACCENTED_NAME_OTHER_CASE],
    ])('refuses %s after a byte outside UTF-8 in a file of an intermediate commit', (_label, listed, written) => {
      const { addingSha, localSha } = commitThenRemove({ path: 'notes/bytes.txt', content: afterInvalidByte(written) });

      const { status, stderr } = refusalOutputOf(`${listed}\n`, pushLine({ localSha }), { env: CALLER_IN_UTF8 });

      expect(status).toBe(1);
      expect(printedLines(stderr)).toEqual([commitRefusal(addingSha)]);
    });

    it.each([
      ['the C locale', '[ "$LC_ALL" = C ]'],
      ['a UTF-8 locale', '[ "$LC_ALL" != C ]'],
    ])('still refuses a name in the tree and in the commit when the search in %s finds nothing', (_label, isBlindLocale) => {
      const localSha = commitFile({ path: 'notes/both.md', content: `${INVENTED_NAME}\n`, message: NEUTRAL_MESSAGE });
      const path = pathWithGitShim(`case " $* " in *" grep "*" -f "*) ${isBlindLocale} && exit 1 ;; esac`);

      const { status, stderr } = refusalOutputOf(`${INVENTED_NAME}\n`, pushLine({ localSha }), { env: { PATH: path } });

      expect(status).toBe(1);
      expect(printedLines(stderr)).toEqual([commitRefusal(localSha), `${FOUND} notes/both.md:1`]);
    });

    it('refuses an accented name in another case after a byte outside UTF-8 in the pushed tree', () => {
      const localSha = commitFile({ path: 'notes/tree-bytes.txt', content: afterInvalidByte(ACCENTED_NAME_OTHER_CASE), message: NEUTRAL_MESSAGE });

      const { status, stderr } = refusalOutputOf(`${ACCENTED_NAME}\n`, pushLine({ localSha }), { env: CALLER_IN_UTF8 });

      expect(status).toBe(1);
      expect(printedLines(stderr)).toEqual([commitRefusal(localSha), `${FOUND} notes/tree-bytes.txt:1`]);
    });

    it('refuses an accented name in another case in the pushed tree for a caller in the C locale', () => {
      const localSha = commitFile({ path: 'notes/tree.md', content: `${ACCENTED_NAME_OTHER_CASE}\n`, message: NEUTRAL_MESSAGE });

      const { status, stderr } = refusalOutputOf(`${ACCENTED_NAME}\n`, pushLine({ localSha }), { env: CALLER_IN_C });

      expect(status).toBe(1);
      expect(printedLines(stderr)).toEqual([commitRefusal(localSha), `${FOUND} notes/tree.md:1`]);
    });

    it('refuses an accented name in another case in a commit message for a caller in the C locale', () => {
      const localSha = commitFile({ path: 'notes/msg.md', content: 'clean\n', message: `for ${ACCENTED_NAME_OTHER_CASE}` });

      const { status, stderr } = refusalOutputOf(`${ACCENTED_NAME}\n`, pushLine({ localSha }), { env: CALLER_IN_C });

      expect(status).toBe(1);
      expect(printedLines(stderr)).toEqual([commitRefusal(localSha)]);
    });

    it('reads a commit message as UTF-8 whatever the repository sets for log output', () => {
      git('config', 'i18n.logOutputEncoding', 'ISO-8859-1');
      const localSha = commitFile({ path: 'notes/enc.md', content: 'clean\n', message: `for ${ACCENTED_NAME}` });

      const { status, stderr } = refusalOutputOf(`${ACCENTED_NAME}\n`, pushLine({ localSha }));

      expect(status).toBe(1);
      expect(printedLines(stderr)).toEqual([commitRefusal(localSha)]);
    });

    it.each([['UTF-8', CALLER_IN_UTF8], ['C', CALLER_IN_C]])('passes binary and Latin-1 files that hold no listed name, for a caller in the %s locale', (_label, env) => {
      commitThenRemove({ path: 'data/old.bin', content: Buffer.from([0x00, 0x01, 0xff, 0xe9, 0x0a]) });
      commitThenRemove({ path: 'notes/old-latin1.txt', content: Buffer.from('café\n', 'latin1') });
      commitFile({ path: 'data/new.bin', content: Buffer.from([0x00, 0xc3, 0x28, 0x0a]) });
      const localSha = commitFile({ path: 'notes/new-latin1.txt', content: Buffer.from('déjà\n', 'latin1') });

      const { status, stderr } = refusalOutputOf(`${ACCENTED_NAME}\n`, pushLine({ localSha }), { env });

      expect(status).toBe(0);
      expect(stderr).toBe('');
    });

    it('fails when no UTF-8 locale folds accented case', () => {
      const localSha = commitFile({ path: 'notes/locale.md', content: 'clean\n' });
      const namesList = writeNamesList(`${INVENTED_NAME}\n`);

      const { status, stderr } = refuseForbiddenNames({ stdin: pushLine({ localSha }), command: 'NAMES_UTF8_LOCALES=C; refuse_forbidden_names', env: { OPENFLEET_FORBIDDEN_NAMES_FILE: namesList, CI: NOT_IN_CI } });

      expect(status).toBe(2);
      expect(stderr).toBe('forbidden-names check failed: UTF-8 locale\n');
    });

    it('takes the first locale that folds accented case', () => {
      const localSha = commitFile({ path: 'notes/second.md', content: 'clean\n', message: `for ${ACCENTED_NAME_OTHER_CASE}` });
      const namesList = writeNamesList(`${ACCENTED_NAME}\n`);

      const { status, stderr } = refuseForbiddenNames({ stdin: pushLine({ localSha }), command: 'NAMES_UTF8_LOCALES="C en_US.UTF-8"; refuse_forbidden_names', env: { OPENFLEET_FORBIDDEN_NAMES_FILE: namesList, CI: NOT_IN_CI, ...CALLER_IN_C } });

      expect(status).toBe(1);
      expect(printedLines(stderr)).toEqual([commitRefusal(localSha)]);
    });
  });
});
