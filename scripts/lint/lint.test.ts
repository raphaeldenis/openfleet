import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const oxlintExecutable = join(repositoryRoot, 'node_modules/.bin/oxlint');
const lintConfigPath = join(repositoryRoot, '.oxlintrc.json');
const LINT_TIMEOUT_MILLISECONDS = 15_000;

interface LintVerdict {
  readonly isBlocked: boolean;
  readonly report: string;
}

function lintSource(source: string, fileName = 'subject.ts'): LintVerdict {
  const scratchDirectory = mkdtempSync(join(tmpdir(), 'of-lint-'));
  const sourcePath = join(scratchDirectory, fileName);
  writeFileSync(sourcePath, source);
  const run = spawnSync(oxlintExecutable, ['-c', lintConfigPath, sourcePath], { encoding: 'utf8', timeout: LINT_TIMEOUT_MILLISECONDS });
  return { isBlocked: run.status !== 0, report: `${run.stdout}${run.stderr}` };
}

function expectFlagged(source: string, ruleName: string): void {
  const verdict = lintSource(source);
  expect(verdict.report).toContain(`of(${ruleName})`);
  expect(verdict.isBlocked).toBe(true);
}

function expectAccepted(source: string, fileName?: string): void {
  const verdict = lintSource(source, fileName);
  expect(verdict.report).not.toMatch(/of\(/);
  expect(verdict.report).not.toMatch(/Failed to parse/);
  expect(verdict.isBlocked).toBe(false);
}

describe('of/exec-needs-timeout', () => {
  it('blocks a synchronous child process started without options', () => {
    expectFlagged(`import { execFileSync } from 'node:child_process';\nexecFileSync('git', ['status']);\n`, 'exec-needs-timeout');
  });

  it('blocks a synchronous child process whose options carry no timeout', () => {
    expectFlagged(`import { spawnSync } from 'node:child_process';\nspawnSync('git', ['status'], { encoding: 'utf8' });\n`, 'exec-needs-timeout');
  });

  it('accepts a synchronous child process with a timeout', () => {
    expectAccepted(`import { execFileSync } from 'node:child_process';\nexecFileSync('git', ['status'], { encoding: 'utf8', timeout: 5000 });\n`);
  });

  it('accepts options it cannot read statically', () => {
    expectAccepted(`import { execFileSync } from 'node:child_process';\nconst gitOptions = { timeout: 5000 };\nexecFileSync('git', ['status'], gitOptions);\nexecFileSync('git', ['status'], { ...gitOptions, encoding: 'utf8' });\n`);
  });

  it('accepts a fixture command started by a test file', () => {
    expectAccepted(`import { execFileSync } from 'node:child_process';\nexecFileSync('git', ['init']);\n`, 'subject.test.ts');
  });

  it('accepts a regular expression exec', () => {
    expectAccepted(`export const match = /a/.exec('a');\n`);
  });
});

describe('of/kill-needs-validated-pid', () => {
  it('flags a pid forced with a non-null assertion', () => {
    expectFlagged(`import type { ChildProcess } from 'node:child_process';\nexport function stop(child: ChildProcess) { process.kill(-child.pid!, 'SIGKILL'); }\n`, 'kill-needs-validated-pid');
  });

  it('flags a pid read straight from a child process', () => {
    expectFlagged(`import type { ChildProcess } from 'node:child_process';\nexport function stop(child: ChildProcess) { process.kill(child.pid as number, 'SIGTERM'); }\n`, 'kill-needs-validated-pid');
  });

  it('accepts a pid already validated by the caller', () => {
    expectAccepted(`export function stop(pid: number) { process.kill(-pid, 'SIGKILL'); }\n`);
  });

  it('accepts a signal sent to the current process', () => {
    expectAccepted(`process.kill(process.pid, 'SIGTERM');\n`);
  });
});

describe('of/no-empty-catch', () => {
  it('flags a catch that swallows the error', () => {
    expectFlagged(`try { JSON.parse('{'); } catch {}\n`, 'no-empty-catch');
  });

  it('accepts a catch whose comment says why the error is ignored', () => {
    expectAccepted(`try { JSON.parse('{'); } catch {\n  // the preference is a convenience; an unreadable value falls back to the default\n}\n`);
  });

  it('accepts a catch that handles the error', () => {
    expectAccepted(`export function parse(text: string) { try { return JSON.parse(text); } catch (error) { return { error }; } }\n`);
  });
});

describe('of/no-notice-cast', () => {
  it('flags a string cast to Notice', () => {
    expectFlagged(`type Notice = string & { readonly brand: true };\nexport const body = 'raw ' as Notice;\n`, 'no-notice-cast');
  });

  it('flags a string cast to NoticeField through unknown', () => {
    expectFlagged(`type NoticeField = string & { readonly brand: true };\nexport const text = 'raw' as unknown as NoticeField;\n`, 'no-notice-cast');
  });

  it('flags an angle bracket cast to Notice', () => {
    expectFlagged(`type Notice = string & { readonly brand: true };\nexport const body = <Notice>'raw';\n`, 'no-notice-cast');
  });

  it('accepts a cast to another type', () => {
    expectAccepted(`type Id = string & { readonly brand: true };\nexport const id = 'raw' as Id;\n`);
  });
});

describe('of/no-secret-logging', () => {
  it('flags a token passed to console.log', () => {
    expectFlagged(`const sessionToken = 'x';\nconsole.log(sessionToken);\n`, 'no-secret-logging');
  });

  it('flags a secret interpolated in a logged template', () => {
    expectFlagged(`const settings = { apiKey: 'x' };\nconsole.error(\`failed with \${settings.apiKey}\`);\n`, 'no-secret-logging');
  });

  it('accepts logging a non-secret value', () => {
    expectAccepted(`const sessionId = 'x';\nconsole.log(sessionId);\n`);
  });

  it('accepts a secret that is not logged', () => {
    expectAccepted(`const sessionToken = 'x';\nexport const header = { authorization: sessionToken };\n`);
  });
});
