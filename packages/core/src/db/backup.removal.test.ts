import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { recentLogLines } from '../logger.js';
import { createTempDirTracker } from '../tempDirTracker.js';
import { openDatabase } from './database.js';

const directories = createTempDirTracker();
afterEach(() => { directories.removeAll(); vi.restoreAllMocks(); });

function upToDateDatabase(): { path: string; markerPath: string } {
  const home = directories.make('of-backup-removal-');
  const path = join(home, 'openfleet.db');
  openDatabase(path).close();
  return { path, markerPath: join(home, 'backups', 'pre-upgrade.marker') };
}

function recordsLoggedByBooting(path: string, logging: 'default' | 'silent'): { level: string; msg: string }[] {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const logCount = recentLogLines().length;
  openDatabase(path, { migrationLogging: logging }).close();
  return recentLogLines().slice(logCount).map((line) => JSON.parse(line) as { level: string; msg: string });
}

describe('a boot that cannot remove the pre-upgrade marker', () => {
  it('warns that the file could not be removed', () => {
    const { path, markerPath } = upToDateDatabase();
    mkdirSync(markerPath, { recursive: true });

    const records = recordsLoggedByBooting(path, 'default');

    expect(records).toMatchObject([{ level: 'warn', msg: 'backup file could not be removed' }]);
  });

  it('logs nothing under silent migration logging', () => {
    const { path, markerPath } = upToDateDatabase();
    mkdirSync(markerPath, { recursive: true });

    expect(recordsLoggedByBooting(path, 'silent')).toEqual([]);
  });

  it('logs nothing when there is no marker to remove', () => {
    const { path } = upToDateDatabase();

    expect(recordsLoggedByBooting(path, 'default')).toEqual([]);
  });
});
