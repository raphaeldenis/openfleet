import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyzeCommand } from './commandAnalyzer.js';
import { DEFAULT_COMMAND_POLICY } from './defaultCommandPolicy.js';
import { evaluateCommandPolicy } from './policyEvaluator.js';
import { bashRequest } from './policyRequest.testkit.js';
import { isPlainReadWithin } from './readOnlyAccess.js';
import { generatedCommands } from './readOnlyCorpus.testkit.js';
import { readStrictShell } from './strictShellReader.js';

const WORKTREE = '/work/repo';
const HAS_ZSH = spawnSync('zsh', ['--version']).status === 0;
const FAKE_PROGRAMS = 'cat head tail wc ls cut tr sort uniq sed grep rg';
/**
 * Each fake program writes its name, its argument count and its arguments into the log of the text being run.
 * It fails in a text joined by `||`, so that zsh goes on to the next command.
 */
const RECORDING_SHELL = `for program in ${FAKE_PROGRAMS}; do eval "$program() { print -rN -- $program \\$# \\"\\$@\\" >> \\$LOG; return \\$STATUS }"; done
index=0
for text; do LOG=log.$index; STATUS=0; [[ $text == *'||'* ]] && STATUS=1; eval "$text"; index=$((index + 1)); done
true`;

const isAutoApproved = (command: string): boolean => {
  const verdict = evaluateCommandPolicy(bashRequest(command, { cwd: WORKTREE, worktreeRoot: WORKTREE }), DEFAULT_COMMAND_POLICY);
  return verdict.decision === 'allow' && verdict.allowedBy === 'allow-read-only-pipelines';
};

const approved = generatedCommands().filter(isAutoApproved);

function recordedCalls(log: string): string[][] {
  const fields = log.split('\0').slice(0, -1);
  const calls: string[][] = [];
  while (fields.length > 0) {
    const [program, count] = fields.splice(0, 2) as [string, string];
    // `print -N` with no argument after the count still ends each field with a NUL.
    calls.push([program, ...fields.splice(0, Number(count))]);
  }
  return calls;
}

const sorted = (calls: string[][]): string[] => calls.map((call) => JSON.stringify(call)).sort();

describe('the automatic approval of read-only commands over generated texts', () => {
  it('approves a fair share of them', () => {
    expect(approved.length).toBeGreaterThan(500);
  });

  it('never approves a text the previous reading of a command refuses', () => {
    const scope = { cwd: WORKTREE, roots: [WORKTREE] };

    const approvedBeyond = approved.filter((text) => !analyzeCommand(text).commands.every((command) => isPlainReadWithin(command, scope)));

    expect(approvedBeyond).toEqual([]);
  });

  it('reads in each approved text the programs and arguments that zsh passes', (context) => {
    context.skip(!HAS_ZSH, 'zsh is not installed');
    const folder = mkdtempSync(join(tmpdir(), 'differential-'));
    writeFileSync(join(folder, 'a'), '');

    // Globs stay literal, as the reader holds them.
    const run = spawnSync('zsh', ['-f', '-o', 'noglob', '-c', RECORDING_SHELL, 'zsh', ...approved], { cwd: folder, env: {}, input: '', encoding: 'utf8' });

    expect(run.status, run.stderr).toBe(0);
    const disagreements = approved.filter((text, index) => {
      const log = join(folder, `log.${index}`);
      const played = existsSync(log) ? recordedCalls(readFileSync(log, 'utf8')) : [];
      const read = (readStrictShell(text) ?? []).map(({ program, args }) => [program.text, ...args.map((arg) => arg.text)]);
      return JSON.stringify(sorted(played)) !== JSON.stringify(sorted(read));
    });
    expect(disagreements).toEqual([]);
  });
});
