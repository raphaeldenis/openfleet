import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { GEMINI_LIVE_VARIABLE, STDIN_IS_TERMINAL_VARIABLE } from '../../testSetup/liveTestExclusion.testkit.js';
import { createTestWorkspace } from './geminiCli.testkit.js';
import { REFUSAL_NOT_A_TERMINAL } from './geminiLiveHome.testkit.js';
import { LIVE_BINARY_VARIABLE, LIVE_LOGIN_ROOT_VARIABLE, LIVE_REPOSITORY_VARIABLE } from './geminiLiveTurn.testkit.js';

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const VITEST_ENTRY = join(dirname(createRequire(import.meta.url).resolve('vitest/package.json')), 'vitest.mjs');
const GEMINI_LIVE_FILE = 'geminiCliHarness.live.test.ts';
const CLAUDE_LIVE_FILE = 'claudeCliHarness.live.test.ts';
const SPAWN_TIMEOUT_MS = 60_000;

// A run of vitest of its own, with an environment built from scratch: no agent session marker and no explicit variable unless the case sets it.
function runVitest({ args, extraEnvironment }: { args: string[]; extraEnvironment: Record<string, string> }) {
  const environment = { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '', NODE_OPTIONS: '--no-warnings=ExperimentalWarning', ...extraEnvironment };
  const result = spawnSync(process.execPath, [VITEST_ENTRY, ...args], { cwd: PACKAGE_ROOT, env: environment, encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS, stdio: ['pipe', 'pipe', 'pipe'] });
  return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
}

function filesCollectedWith(extraEnvironment: Record<string, string>): string {
  const listing = runVitest({ args: ['list', '--filesOnly'], extraEnvironment });
  expect(listing.status, 'vitest list must succeed for its output to say anything').toBe(0);
  return listing.output;
}

describe('the live Gemini test file', () => {
  it('is not collected when no variable is set', () => {
    const collected = filesCollectedWith({});

    expect(collected).not.toContain(GEMINI_LIVE_FILE);
    expect(collected).not.toContain(CLAUDE_LIVE_FILE);
  }, SPAWN_TIMEOUT_MS);

  it('is not collected when only OPENFLEET_LIVE=1 is set, which collects the Claude live file', () => {
    const collected = filesCollectedWith({ OPENFLEET_LIVE: '1' });

    expect(collected).toContain(CLAUDE_LIVE_FILE);
    expect(collected).not.toContain(GEMINI_LIVE_FILE);
  }, SPAWN_TIMEOUT_MS);

  it('is collected only when its own variable is set, and then its guard refuses a run without a terminal before any process is started', () => {
    const workspace = createTestWorkspace();
    const startedMarker = join(workspace.root, 'doublure-was-started');
    const doublure = join(workspace.root, 'doublure-gemini');
    writeFileSync(doublure, `#!/bin/sh\ntouch '${startedMarker}'\n`);
    chmodSync(doublure, 0o755);
    mkdirSync(workspace.loginRoot);
    const ownVariables = { [GEMINI_LIVE_VARIABLE]: '1', [LIVE_BINARY_VARIABLE]: doublure, [LIVE_LOGIN_ROOT_VARIABLE]: workspace.loginRoot, [LIVE_REPOSITORY_VARIABLE]: 'live-repository' };

    const collected = filesCollectedWith(ownVariables);
    const run = runVitest({ args: ['run', `src/harness/geminiCli/${GEMINI_LIVE_FILE}`], extraEnvironment: ownVariables });

    expect(collected).toContain(GEMINI_LIVE_FILE);
    expect(collected).not.toContain(CLAUDE_LIVE_FILE);
    expect(run.status).not.toBe(0);
    expect(run.output).toContain(REFUSAL_NOT_A_TERMINAL);
    expect(existsSync(startedMarker)).toBe(false);
  }, SPAWN_TIMEOUT_MS);
});

describe('the terminal flag the live test reads', () => {
  it('is recorded from the launching process, so an inherited value of 1 with a standard input that is not a terminal is still refused', () => {
    const workspace = createTestWorkspace();
    const startedMarker = join(workspace.root, 'doublure-was-started');
    const doublure = join(workspace.root, 'doublure-gemini');
    writeFileSync(doublure, `#!/bin/sh\ntouch '${startedMarker}'\n`);
    chmodSync(doublure, 0o755);
    mkdirSync(workspace.loginRoot);
    const forgedVariables = {
      [GEMINI_LIVE_VARIABLE]: '1', [STDIN_IS_TERMINAL_VARIABLE]: '1', [LIVE_BINARY_VARIABLE]: doublure, [LIVE_LOGIN_ROOT_VARIABLE]: workspace.loginRoot, [LIVE_REPOSITORY_VARIABLE]: 'live-repository',
    };

    const run = runVitest({ args: ['run', `src/harness/geminiCli/${GEMINI_LIVE_FILE}`], extraEnvironment: forgedVariables });

    expect(run.status).not.toBe(0);
    expect(run.output).toContain(REFUSAL_NOT_A_TERMINAL);
    expect(existsSync(startedMarker)).toBe(false);
  }, SPAWN_TIMEOUT_MS);
});

describe('the scripts that run in CI and before a push', () => {
  it('have no way to collect the live Gemini file: the explicit variable is in no script of the repository', () => {
    const NO_MATCH_STATUS = 1;
    const grep = spawnSync('grep', ['-rlE', `${GEMINI_LIVE_VARIABLE}`, '.github', 'scripts/pre-push.sh', '.husky', 'package.json', 'packages/core/package.json'], { cwd: join(PACKAGE_ROOT, '..', '..'), encoding: 'utf8' });

    expect(grep.error).toBeUndefined();
    expect(grep.status, `grep must find no match (status ${NO_MATCH_STATUS}); status 2 is an error`).toBe(NO_MATCH_STATUS);
    expect(grep.stdout.trim()).toBe('');
  });
});
