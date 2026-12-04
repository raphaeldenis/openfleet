import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from './config.js';
import { startDaemon, type Daemon } from './daemon.js';
import { createTempDirTracker } from './tempDirTracker.js';

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('no process is spawned by this test'); } }));

const tempDirs = createTempDirTracker();
let daemon: Daemon | undefined;

afterEach(async () => {
  await daemon?.close();
  daemon = undefined;
  tempDirs.removeAll();
});

async function bootWithConfig(configJson: unknown): Promise<string[]> {
  const home = tempDirs.make('of-daemon-gemini-registration-');
  writeFileSync(join(home, 'config.json'), JSON.stringify(configJson));
  daemon = await startDaemon(loadConfig({ OPENFLEET_HOME: home, OPENFLEET_PORT: '0' }));
  return daemon.harnesses.map((harness) => harness.id);
}

describe('the registration of the Gemini adapter at boot', () => {
  it('registers gemini-cli when a repository is reserved and a binary is pinned', async () => {
    const harnessIds = await bootWithConfig({ geminiCli: { reservedRepositories: ['acme/reserved-app.git'], binaryPath: '/opt/gemini/bin/gemini' } });

    expect(harnessIds).toContain('gemini-cli');
  });

  it.each([
    { description: 'there is no geminiCli section', config: {} },
    { description: 'no repository is reserved', config: { geminiCli: { reservedRepositories: [], binaryPath: '/opt/gemini/bin/gemini' } } },
    { description: 'no binary is pinned', config: { geminiCli: { reservedRepositories: ['acme/reserved-app.git'] } } },
  ])('does not register gemini-cli when $description', async ({ config }) => {
    const harnessIds = await bootWithConfig(config);

    expect(harnessIds).not.toContain('gemini-cli');
  });
});
