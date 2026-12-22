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

const commitFile = ({ path, content, message = `add ${path}` }: { path: string; content: string; message?: string }): string => {
  mkdirSync(join(repo, dirname(path)), { recursive: true });
  writeFileSync(join(repo, path), content);
  git('add', '-A');
  git('commit', '-q', '-m', message);
  return git('rev-parse', 'HEAD');
};

const writeNamesList = (content: string): string => {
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

const refusalOutputOf = (namesFileContent: string, stdin: string, extra: { env?: Record<string, string>; remote?: string } = {}) =>
  refuseForbiddenNames({ stdin, remote: extra.remote, env: { OPENFLEET_FORBIDDEN_NAMES_FILE: writeNamesList(namesFileContent), CI: NOT_IN_CI, ...extra.env } });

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

    it.each([['an empty file', ''], ['blank lines only', '\n  \n\t\n']])('passes with %s, a blank line never matching everything', (_label, content) => {
      const localSha = commitFile({ path: 'notes/e.md', content: `${INVENTED_NAME}\n` });
      const namesList = writeNamesList(content);

      const { status, stderr } = refuseForbiddenNames({ stdin: pushLine({ localSha }), env: { OPENFLEET_FORBIDDEN_NAMES_FILE: namesList, CI: NOT_IN_CI } });

      expect(status).toBe(0);
      expect(stderr).toBe('');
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
      const shimFolder = join(scratch, 'shim');
      mkdirSync(shimFolder);
      const shimmedGrep = join(shimFolder, 'grep');
      writeFileSync(shimmedGrep, '#!/bin/sh\nfor argument in "$@"; do case $argument in */candidate) exit 2 ;; esac; done\nexec /usr/bin/grep "$@"\n');
      chmodSync(shimmedGrep, 0o755);

      const refWithoutBranchName = `refs/pull/1/head ${localSha} refs/pull/1/head ${ZEROS}\n`;

      const { status, stderr } = refuseForbiddenNames({ stdin: refWithoutBranchName, env: { OPENFLEET_FORBIDDEN_NAMES_FILE: writeNamesList(`${INVENTED_NAME}\n`), CI: NOT_IN_CI, PATH: `${shimFolder}:${process.env.PATH}` } });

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
      expect(stderr).toBe('');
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
    it('does not run the step when CI is set, even with a matching name and an absent list', () => {
      const localSha = commitFile({ path: 'notes/j.md', content: `${INVENTED_NAME}\n` });
      const namesList = writeNamesList(`${INVENTED_NAME}\n`);

      const withMatch = refuseForbiddenNames({ stdin: pushLine({ localSha }), env: { OPENFLEET_FORBIDDEN_NAMES_FILE: namesList, CI: 'true' } });
      const withAbsentList = refuseForbiddenNames({ stdin: pushLine({ localSha }), env: { OPENFLEET_FORBIDDEN_NAMES_FILE: join(scratch, 'absent.txt'), CI: 'true' } });

      expect(withMatch).toEqual({ status: 0, stdout: '', stderr: '' });
      expect(withAbsentList).toEqual({ status: 0, stdout: '', stderr: '' });
    });
  });
});
