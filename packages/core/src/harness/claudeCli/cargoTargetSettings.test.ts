import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { recentLogLines } from '../../logger.js';
import { createTempDirTracker } from '../../tempDirTracker.js';
import { loadCargoTargetSettings } from './cargoTargetSettings.js';

const tempDirs = createTempDirTracker();
afterEach(() => tempDirs.removeAll());

function configWith(content: unknown): string {
  const configPath = join(tempDirs.make('of-cargo-target-settings-'), 'config.json');
  writeFileSync(configPath, JSON.stringify(content));
  return configPath;
}

describe('the cargoTarget section of config.json', () => {
  it('turns the shared target on only when shared is the boolean true', () => {
    const configPath = configWith({ cargoTarget: { shared: true } });

    expect(loadCargoTargetSettings(configPath)).toEqual({ shared: true });
  });

  it('keeps the shared target off when the file, the section or the field is absent, or the field is false', () => {
    const missingFile = join(tempDirs.make('of-cargo-target-settings-'), 'config.json');

    expect(loadCargoTargetSettings(missingFile)).toEqual({ shared: false });
    expect(loadCargoTargetSettings(configWith({ artifacts: {} }))).toEqual({ shared: false });
    expect(loadCargoTargetSettings(configWith({ cargoTarget: {} }))).toEqual({ shared: false });
    expect(loadCargoTargetSettings(configWith({ cargoTarget: { shared: false } }))).toEqual({ shared: false });
  });

  it.each([['the string "true"', 'true'], ['the number 1', 1], ['null', null]])('refuses %s with a warning and keeps the shared target off', (_label, value) => {
    const configPath = configWith({ cargoTarget: { shared: value } });
    const logLinesBefore = recentLogLines().length;

    const settings = loadCargoTargetSettings(configPath);

    expect(settings).toEqual({ shared: false });
    expect(recentLogLines().slice(logLinesBefore).join('\n')).toContain('cargoTarget.shared');
  });

  it('refuses a section that is not an object with a warning and keeps the shared target off', () => {
    const configPath = configWith({ cargoTarget: true });
    const logLinesBefore = recentLogLines().length;

    const settings = loadCargoTargetSettings(configPath);

    expect(settings).toEqual({ shared: false });
    expect(recentLogLines().slice(logLinesBefore).join('\n')).toContain('cargoTarget config');
  });

  it('keeps the shared target off, without a line, for a file that is not valid JSON', () => {
    const configPath = join(tempDirs.make('of-cargo-target-settings-'), 'config.json');
    writeFileSync(configPath, '{ not json');

    expect(loadCargoTargetSettings(configPath)).toEqual({ shared: false });
  });
});
