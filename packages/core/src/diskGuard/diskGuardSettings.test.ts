import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { recentLogLines } from '../logger.js';
import { createTempDirTracker } from '../tempDirTracker.js';
import { freeBytesOfFilesystem } from './freeBytesOfFilesystem.js';
import { loadDiskGuardSettings } from './diskGuardSettings.js';

const tempDirs = createTempDirTracker();
afterEach(() => tempDirs.removeAll());

const DEFAULTS = { minFreeGiB: 20, rearmFreeGiB: 25 };

function configWith(content: unknown): string {
  const configPath = join(tempDirs.make('of-disk-guard-settings-'), 'config.json');
  writeFileSync(configPath, JSON.stringify(content));
  return configPath;
}

function warningsWhile(action: () => void): string {
  const logLinesBefore = recentLogLines().length;
  action();
  return recentLogLines().slice(logLinesBefore).join('\n');
}

describe('the diskGuard section of config.json', () => {
  it('keeps 20 and 25 when the file, the section or the fields are absent', () => {
    const missingFile = join(tempDirs.make('of-disk-guard-settings-'), 'config.json');

    expect(loadDiskGuardSettings(missingFile)).toEqual(DEFAULTS);
    expect(loadDiskGuardSettings(configWith({}))).toEqual(DEFAULTS);
    expect(loadDiskGuardSettings(configWith({ diskGuard: {} }))).toEqual(DEFAULTS);
  });

  it('reads minFreeGiB and rearmFreeGiB', () => {
    expect(loadDiskGuardSettings(configWith({ diskGuard: { minFreeGiB: 10, rearmFreeGiB: 12.5 } }))).toEqual({ minFreeGiB: 10, rearmFreeGiB: 12.5 });
  });

  it.each([['minFreeGiB', 'twenty'], ['minFreeGiB', -1], ['minFreeGiB', 0], ['rearmFreeGiB', null], ['rearmFreeGiB', '25']])('ignores %s = %j with a warning naming the key and keeps the default', (key, value) => {
    const configPath = configWith({ diskGuard: { [key]: value } });

    let settings: unknown;
    const warnings = warningsWhile(() => { settings = loadDiskGuardSettings(configPath); });

    expect(settings).toEqual(DEFAULTS);
    expect(warnings).toContain(`diskGuard.${key}`);
  });

  it.each([['minFreeGiB', 1e300], ['minFreeGiB', 0.5], ['minFreeGiB', 100_001], ['rearmFreeGiB', 1e300], ['rearmFreeGiB', 100_001]])('ignores %s = %j as out of the 1 to 100000 GiB range, with a warning naming the key', (key, value) => {
    const configPath = configWith({ diskGuard: { [key]: value } });

    let settings: unknown;
    const warnings = warningsWhile(() => { settings = loadDiskGuardSettings(configPath); });

    expect(settings).toEqual(DEFAULTS);
    expect(warnings).toContain(`diskGuard.${key}`);
  });

  it('accepts the bounds 1 and 100000', () => {
    expect(loadDiskGuardSettings(configWith({ diskGuard: { minFreeGiB: 1, rearmFreeGiB: 100_000 } }))).toEqual({ minFreeGiB: 1, rearmFreeGiB: 100_000 });
  });

  it('ignores a rearm level under the threshold with a warning naming the key and keeps the rearm default above the threshold', () => {
    const configPath = configWith({ diskGuard: { minFreeGiB: 30, rearmFreeGiB: 10 } });

    let settings: unknown;
    const warnings = warningsWhile(() => { settings = loadDiskGuardSettings(configPath); });

    expect(settings).toEqual({ minFreeGiB: 30, rearmFreeGiB: 35 });
    expect(warnings).toContain('diskGuard.rearmFreeGiB');
  });

  it('ignores a section that is not an object with a warning', () => {
    const configPath = configWith({ diskGuard: 12 });

    let settings: unknown;
    const warnings = warningsWhile(() => { settings = loadDiskGuardSettings(configPath); });

    expect(settings).toEqual(DEFAULTS);
    expect(warnings).toContain('diskGuard config');
  });
});

describe('the default free-space probe', () => {
  it('measures a real directory', async () => {
    const directory = tempDirs.make('of-disk-probe-');

    expect(await freeBytesOfFilesystem(directory)).toBeGreaterThan(0);
  });

  it('measures the nearest existing ancestor of a directory that does not exist yet', async () => {
    const missing = join(tempDirs.make('of-disk-probe-'), 'worktrees', 'not-yet');

    expect(await freeBytesOfFilesystem(missing)).toBeGreaterThan(0);
  });
});
