import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ACCEPTED_REDIRECTIONS, readStrictShell } from './strictShellReader.js';

const HAS_ZSH = spawnSync('zsh', ['--version']).status === 0;

/** What follows the operator: nothing for a duplication, a file of the folder for an input, else the null device. */
const targetOf = (form: string): string => {
  if (form.includes('>&')) return '';
  return form === '<' ? ' a' : ' /dev/null';
};

const writtenWithEveryForm = ACCEPTED_REDIRECTIONS.flatMap((form) => {
  const redirection = `${form}${targetOf(form)}`;
  return [`cat A ${redirection} B`, `cat A B ${redirection}`, `cat ${redirection} A B`];
});

function argumentsZshPasses(command: string): string[] {
  const folder = mkdtempSync(join(tmpdir(), 'redirections-'));
  writeFileSync(join(folder, 'a'), '');
  const recording = `cat() { print -rN -- "$@" >> log }\n${command}`;
  const run = spawnSync('zsh', ['-f', '-c', recording], { cwd: folder, env: {}, input: '', encoding: 'utf8' });
  expect(run.status, run.stderr).toBe(0);
  return readFileSync(join(folder, 'log'), 'utf8').split('\0').slice(0, -1);
}

describe('the redirections the strict reader accepts', () => {
  it.for(writtenWithEveryForm)('reads the words zsh passes: %s', (command, context) => {
    context.skip(!HAS_ZSH, 'zsh is not installed');
    const read = readStrictShell(command)?.[0]?.args.map((argument) => argument.text);

    expect(read).toEqual(argumentsZshPasses(command));
  });
});
