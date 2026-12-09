import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { recentLogLines } from '../logger.js';
import { createTempDirTracker } from '../tempDirTracker.js';
import { loadWorktreeGrowthLimit } from './worktreeGrowthSettings.js';

const tempDirs = createTempDirTracker();
afterEach(() => tempDirs.removeAll());

const DEFAULT_LIMIT = 5;

function configWith(content: unknown): string {
  const configPath = join(tempDirs.make('of-growth-settings-'), 'config.json');
  writeFileSync(configPath, JSON.stringify(content));
  return configPath;
}

function warningsWhile(action: () => void): string {
  const logLinesBefore = recentLogLines().length;
  action();
  return recentLogLines().slice(logLinesBefore).join('\n');
}

describe('the worktreeGrowth section of config.json', () => {
  it('keeps 5 when the file, the section or the field is absent', () => {
    const missingFile = join(tempDirs.make('of-growth-settings-'), 'config.json');

    expect(loadWorktreeGrowthLimit(missingFile)).toBe(DEFAULT_LIMIT);
    expect(loadWorktreeGrowthLimit(configWith({}))).toBe(DEFAULT_LIMIT);
    expect(loadWorktreeGrowthLimit(configWith({ worktreeGrowth: {} }))).toBe(DEFAULT_LIMIT);
  });

  it('reads maxRemovable, bounds included', () => {
    expect(loadWorktreeGrowthLimit(configWith({ worktreeGrowth: { maxRemovable: 12 } }))).toBe(12);
    expect(loadWorktreeGrowthLimit(configWith({ worktreeGrowth: { maxRemovable: 1 } }))).toBe(1);
    expect(loadWorktreeGrowthLimit(configWith({ worktreeGrowth: { maxRemovable: 1000 } }))).toBe(1000);
  });

  it.each([['seven'], [0], [-3], [2.5], [1001], [1e300], [null]])('ignores maxRemovable = %j with a warning naming the key and keeps 5', (value) => {
    const configPath = configWith({ worktreeGrowth: { maxRemovable: value } });

    let limit: unknown;
    const warnings = warningsWhile(() => { limit = loadWorktreeGrowthLimit(configPath); });

    expect(limit).toBe(DEFAULT_LIMIT);
    expect(warnings).toContain('worktreeGrowth.maxRemovable');
  });

  it('ignores a section that is not an object with a warning naming the key', () => {
    let limit: unknown;
    const warnings = warningsWhile(() => { limit = loadWorktreeGrowthLimit(configWith({ worktreeGrowth: 4 })); });

    expect(limit).toBe(DEFAULT_LIMIT);
    expect(warnings).toContain('worktreeGrowth');
  });
});
