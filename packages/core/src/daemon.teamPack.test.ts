import { appendFileSync, cpSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';
import { startDaemon, type Daemon } from './daemon.js';
import { shippedTeamPackDirectory } from './teamPack/loadTeamPack.js';
import { createTempDirTracker } from './tempDirTracker.js';

const tempDirs = createTempDirTracker();
let daemon: Daemon | undefined;

afterEach(async () => {
  await daemon?.close();
  daemon = undefined;
  tempDirs.removeAll();
});

describe('a daemon with an invalid team pack', () => {
  it('refuses to boot and creates no database', async () => {
    const home = tempDirs.make('of-daemon-team-pack-');
    const teamPackDirectory = join(home, 'team');
    cpSync(shippedTeamPackDirectory(), teamPackDirectory, { recursive: true });
    appendFileSync(join(teamPackDirectory, 'roles/dev.md'), 'zorbulax\n');
    const config = loadConfig({ OPENFLEET_HOME: home, OPENFLEET_PORT: '0' });

    const boot = async () => {
      daemon = await startDaemon(config, { teamPackDirectory, claudeConfigPath: join(home, '.claude.json') });
    };

    await expect(boot()).rejects.toThrow('team pack: sha256 mismatch: roles/dev.md');
    expect(existsSync(config.dbPath)).toBe(false);
  });
});
