import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { E2E_FLAG_ENV, E2E_FLAG_ON } from '@openfleet/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

const modeOf = (path: string): number => statSync(path).mode & 0o777;

let createdHomes: string[] = [];
const makeHome = (): string => {
  const home = mkdtempSync(join(tmpdir(), 'of-home-'));
  createdHomes.push(home);
  return home;
};
afterEach(() => {
  for (const home of createdHomes) rmSync(home, { recursive: true, force: true });
  createdHomes = [];
});

describe('loadConfig', () => {
  it('uses OPENFLEET_HOME and persists a generated admin token', () => {
    const home = makeHome();
    const first = loadConfig({ OPENFLEET_HOME: home, OPENFLEET_PORT: '7999' });
    const second = loadConfig({ OPENFLEET_HOME: home });
    expect(first.port).toBe(7999);
    expect(first.adminToken).toHaveLength(43);
    expect(second.adminToken).toBe(first.adminToken);
    expect(readFileSync(join(home, 'admin.token'), 'utf8')).toBe(first.adminToken);
    expect(first.dbPath).toBe(join(home, 'openfleet.db'));
  });

  it('leaves the e2e test surface off unless the e2e flag is set to 1 (AUD-18)', () => {
    const home = makeHome();
    expect(loadConfig({ OPENFLEET_HOME: home }).e2eEnabled).toBe(false);
    expect(loadConfig({ OPENFLEET_HOME: home, [E2E_FLAG_ENV]: 'true' }).e2eEnabled).toBe(false);
    expect(loadConfig({ OPENFLEET_HOME: home, [E2E_FLAG_ENV]: E2E_FLAG_ON }).e2eEnabled).toBe(true);
  });

  it('creates a fresh home directory at 0700 (AUD-05)', () => {
    const home = join(makeHome(), 'fresh');

    loadConfig({ OPENFLEET_HOME: home });

    expect(modeOf(home)).toBe(0o700);
  });

  it('tightens an existing, looser home directory to 0700 instead of leaving it as found (AUD-05)', () => {
    const home = makeHome();
    chmodSync(home, 0o755);

    loadConfig({ OPENFLEET_HOME: home });

    expect(modeOf(home)).toBe(0o700);
  });

  it('tightens an existing, looser worktrees directory to 0700 instead of leaving it as found (AUD-05)', () => {
    const home = makeHome();
    mkdirSync(join(home, 'worktrees'), { recursive: true, mode: 0o755 });

    loadConfig({ OPENFLEET_HOME: home });

    expect(modeOf(join(home, 'worktrees'))).toBe(0o700);
  });

  it('creates a fresh sessions directory at 0700 and exposes it as sessionsRoot (AUD-11)', () => {
    const home = makeHome();

    const config = loadConfig({ OPENFLEET_HOME: home });

    expect(config.sessionsRoot).toBe(join(home, 'sessions'));
    expect(modeOf(config.sessionsRoot)).toBe(0o700);
  });

  it('exposes the working state mirror directory as stateRoot, apart from the sessions directory', () => {
    const home = makeHome();

    const config = loadConfig({ OPENFLEET_HOME: home });

    expect(config.stateRoot).toBe(join(home, 'state'));
    expect(config.stateRoot).not.toBe(config.sessionsRoot);
  });

  it('tightens an existing, looser sessions directory to 0700 instead of leaving it as found (AUD-11)', () => {
    const home = makeHome();
    mkdirSync(join(home, 'sessions'), { recursive: true, mode: 0o755 });

    loadConfig({ OPENFLEET_HOME: home });

    expect(modeOf(join(home, 'sessions'))).toBe(0o700);
  });

  it('forces admin.token back to 0600 on every load, even one that finds it already looser (AUD-05)', () => {
    const home = makeHome();
    loadConfig({ OPENFLEET_HOME: home });
    chmodSync(join(home, 'admin.token'), 0o644);

    loadConfig({ OPENFLEET_HOME: home });

    expect(modeOf(join(home, 'admin.token'))).toBe(0o600);
  });

  it('refuses to start on an empty admin token file instead of running with no secret', () => {
    const home = makeHome();
    writeFileSync(join(home, 'admin.token'), '');
    expect(() => loadConfig({ OPENFLEET_HOME: home })).toThrow(/admin token/i);
  });

  it('refuses to start on an admin token shorter than 32 characters', () => {
    const home = makeHome();
    writeFileSync(join(home, 'admin.token'), 'too-short');
    expect(() => loadConfig({ OPENFLEET_HOME: home })).toThrow(/admin token/i);
  });
});

describe('loadConfig — a sessions root that is a symbolic link', () => {
  const refusalOf = (sessionsRoot: string) => new Error(`refusing a sessions root that is a symbolic link: "${sessionsRoot}"; remove the link (to move the data, set OPENFLEET_HOME)`);

  it.each([
    { target: 'a folder of the home', targetPathIn: (home: string) => join(home, 'gemini-login') },
    { target: 'a folder outside the home', targetPathIn: () => makeHome() },
  ])('refuses a link to $target, leaves its mode and its files as they are', ({ targetPathIn }) => {
    const home = makeHome();
    const target = targetPathIn(home);
    const sentinel = join(target, 'login-file');
    mkdirSync(target, { recursive: true });
    writeFileSync(sentinel, 'fake login content');
    chmodSync(target, 0o755);
    symlinkSync(target, join(home, 'sessions'));

    expect(() => loadConfig({ OPENFLEET_HOME: home })).toThrow(refusalOf(join(home, 'sessions')));

    expect(modeOf(target)).toBe(0o755);
    expect(readFileSync(sentinel, 'utf8')).toBe('fake login content');
  });

  it('refuses a dangling link and does not create its target', () => {
    const home = makeHome();
    const missingTarget = join(home, 'nowhere');
    symlinkSync(missingTarget, join(home, 'sessions'));

    expect(() => loadConfig({ OPENFLEET_HOME: home })).toThrow(refusalOf(join(home, 'sessions')));

    expect(existsSync(missingTarget)).toBe(false);
  });

  it('accepts a home reached through a linked ancestor', () => {
    const realParent = makeHome();
    const linkedParent = join(makeHome(), 'linked-parent');
    symlinkSync(realParent, linkedParent);

    const config = loadConfig({ OPENFLEET_HOME: join(linkedParent, 'home') });

    expect(modeOf(config.sessionsRoot)).toBe(0o700);
  });
});
