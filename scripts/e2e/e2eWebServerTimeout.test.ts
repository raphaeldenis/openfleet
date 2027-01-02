import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { E2E_HOME_ENV, E2E_HOME_PREFIX } from './e2eHome.js';
import { resolveE2eWebServerTimeout } from './e2eWebServerTimeout.js';

const TIMEOUT_ENV = 'OPENFLEET_E2E_WEBSERVER_TIMEOUT_MS';
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
/** Under the 20 s of the scripts suites, so a stuck command fails on its own output. */
const CHILD_COMMAND_TIMEOUT_MILLISECONDS = 15_000;

describe('resolveE2eWebServerTimeout', () => {
  it('keeps the default of the library when the variable is absent', () => {
    expect(resolveE2eWebServerTimeout({})).toBeUndefined();
  });

  it('keeps the default of the library when the variable is empty', () => {
    expect(resolveE2eWebServerTimeout({ [TIMEOUT_ENV]: '' })).toBeUndefined();
  });

  it.each([
    ['180000', 180_000],
    [' 180000 ', 180_000],
    ['1', 1],
    ['2147483647', 2_147_483_647],
  ])('reads "%s" as %i milliseconds', (value, milliseconds) => {
    expect(resolveE2eWebServerTimeout({ [TIMEOUT_ENV]: value })).toBe(milliseconds);
  });

  it.each(['abc', '0', '-5', '1.5', '1e5', '0x10', '2147483648', '   '])('rejects "%s", naming the variable and the value', (value) => {
    const resolveTimeout = () => resolveE2eWebServerTimeout({ [TIMEOUT_ENV]: value });

    expect(resolveTimeout).toThrow(TIMEOUT_ENV);
    expect(resolveTimeout).toThrow(`"${value}"`);
  });
});

describe('the Playwright config', () => {
  let temporaryRoot: string;
  let e2eHome: string;

  beforeEach(() => {
    temporaryRoot = mkdtempSync(join(tmpdir(), 'e2e-timeout-'));
    e2eHome = mkdtempSync(join(temporaryRoot, E2E_HOME_PREFIX));
  });
  afterEach(() => {
    rmSync(temporaryRoot, { recursive: true, force: true });
  });

  it('gives both web servers the start-up timeout of the variable', () => {
    const env: NodeJS.ProcessEnv = { ...process.env, [E2E_HOME_ENV]: e2eHome, OPENFLEET_E2E_SEEDED: '1', [TIMEOUT_ENV]: '180000' };
    const configPath = JSON.stringify(join(repoRoot, 'apps/desktop/playwright.config.ts'));
    const printWebServerTimeouts = `console.log(JSON.stringify(require(${configPath}).default.webServer.map((server) => server.timeout)))`;

    const loading = spawnSync('pnpm', ['--filter', '@openfleet/core', 'exec', 'tsx', '-e', printWebServerTimeouts], {
      cwd: repoRoot,
      env,
      encoding: 'utf8',
      timeout: CHILD_COMMAND_TIMEOUT_MILLISECONDS,
    });

    expect(loading.error).toBeUndefined();
    expect(loading.status, loading.stderr).toBe(0);
    expect(JSON.parse(loading.stdout)).toEqual([180_000, 180_000]);
  });

  it('fails on an invalid timeout, naming the variable, before any e2e data is written', () => {
    const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: temporaryRoot, [E2E_HOME_ENV]: e2eHome, [TIMEOUT_ENV]: 'abc' };
    delete env.OPENFLEET_E2E_SEEDED;

    const listing = spawnSync('pnpm', ['--filter', '@openfleet/desktop', 'exec', 'playwright', 'test', '--list'], {
      cwd: repoRoot,
      env,
      encoding: 'utf8',
      timeout: CHILD_COMMAND_TIMEOUT_MILLISECONDS,
    });

    expect(listing.error).toBeUndefined();
    expect(listing.status).not.toBe(0);
    expect(`${listing.stdout}${listing.stderr}`).toContain(TIMEOUT_ENV);
    expect(existsSync(join(e2eHome, 'openfleet.db'))).toBe(false);
  });
});
