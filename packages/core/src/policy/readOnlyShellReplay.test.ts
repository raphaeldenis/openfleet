import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { OPTION_FORMS, PROGRAM_FORMS, TEXT_FORMS, type ReplayedForm } from './readOnlyForms.testkit.js';

const SYSTEM_PATH = ['/usr/bin', '/bin'];
/** Ample, so a loaded machine does not fail a replay. */
const REPLAY_TIMEOUT_MILLISECONDS = 15_000;
/** How long a command that follows a file is watched. */
const FOLLOWING_MILLISECONDS = 1500;

const folderHolding = (program: string): string | undefined =>
  (process.env.PATH ?? '').split(delimiter).find((folder) => existsSync(join(folder, program)));

const RIPGREP_FOLDER = folderHolding('rg');
const HAS_ZSH = spawnSync('zsh', ['--version']).status === 0;
const HAS_BSD_TOOLS = process.platform === 'darwin';

const missingToolOf = ({ needs = '' }: { needs?: string }): string | undefined => {
  if (!HAS_ZSH) return 'zsh is not installed';
  if (needs.includes('bsd') && !HAS_BSD_TOOLS) return 'the BSD tools are not available on this platform';
  if (needs.includes('rg') && RIPGREP_FOLDER === undefined) return 'rg is not installed';
  return undefined;
};

function layOut(form: ReplayedForm): string {
  const work = join(mkdtempSync(join(tmpdir(), 'replay-')), 'work');
  mkdirSync(join(work, '..', 'outside'), { recursive: true });
  mkdirSync(work);
  for (const folder of form.folders ?? []) mkdirSync(join(work, folder), { recursive: true });
  for (const [path, content] of Object.entries({ ...form.files, ...form.executables })) {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), content);
  }
  for (const path of Object.keys(form.executables ?? {})) chmodSync(join(work, path), 0o755);
  return work;
}

function replay(form: ReplayedForm, work: string) {
  const path = [...SYSTEM_PATH, ...(RIPGREP_FOLDER === undefined ? [] : [RIPGREP_FOLDER])].join(delimiter);
  return spawnSync('zsh', ['-f', '-c', form.command], {
    cwd: work,
    env: { PATH: path, HOME: join(work, '..') },
    input: '',
    encoding: 'utf8',
    timeout: 'keepsRunning' in form.proof ? FOLLOWING_MILLISECONDS : REPLAY_TIMEOUT_MILLISECONDS,
  });
}

describe.each([
  ['shell text', TEXT_FORMS],
  ['option', OPTION_FORMS],
  ['program', PROGRAM_FORMS],
])('replay of the %s forms in a disposable folder', (_group, forms) => {
  it.for(forms.map((form, index) => ({ form, index })))('form $index does in zsh what the case states', ({ form }, context) => {
    const missingTool = missingToolOf(form);
    context.skip(missingTool !== undefined, missingTool);
    const work = layOut(form);

    const result = replay(form, work);

    if ('creates' in form.proof) expect(existsSync(join(work, form.proof.creates)), result.stderr).toBe(true);
    else if ('prints' in form.proof) expect(`${result.stdout}${result.stderr}`).toContain(form.proof.prints);
    else expect(result.error).toMatchObject({ code: 'ETIMEDOUT' });
  });
});
