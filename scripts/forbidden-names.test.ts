import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const LIB = join(dirname(fileURLToPath(import.meta.url)), 'pre-push-lib.sh');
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
  const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8', env: cleanEnv() });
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

const refuseForbiddenNames = ({ stdin, env }: { stdin: string; env: Record<string, string> }) => {
  const result = spawnSync('/bin/sh', ['-c', `. "${LIB}"; refuse_forbidden_names`], { cwd: repo, input: stdin, encoding: 'utf8', env: cleanEnv(env) });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
};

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
      expect(stderr).toBe(`forbidden-names list not found at ${absentList}: step skipped\n`);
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
