import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from './config.js';
import { startDaemon, type Daemon } from './daemon.js';
import { recentLogLines } from './logger.js';
import { createTempDirTracker } from './tempDirTracker.js';

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('no process is spawned by this test'); } }));

const tempDirs = createTempDirTracker();
let daemon: Daemon | undefined;

afterEach(async () => {
  await daemon?.close();
  daemon = undefined;
  tempDirs.removeAll();
});

const RESERVED = ['acme/reserved-app.git'];

function anExecutable({ mode }: { mode: number }): string {
  const directory = tempDirs.make('of-daemon-gemini-binary-');
  const path = join(directory, 'gemini');
  writeFileSync(path, '#!/bin/sh\n');
  chmodSync(path, mode);
  return path;
}

async function bootWithConfig(configJson: unknown): Promise<string[]> {
  const home = tempDirs.make('of-daemon-gemini-registration-');
  writeFileSync(join(home, 'config.json'), JSON.stringify(configJson));
  daemon = await startDaemon(loadConfig({ OPENFLEET_HOME: home, OPENFLEET_PORT: '0' }));
  return daemon.harnesses.map((harness) => harness.id);
}

describe('the registration of the Gemini adapter at boot', () => {
  it('registers gemini-cli when a repository is reserved and an executable binary is pinned', async () => {
    const harnessIds = await bootWithConfig({ geminiCli: { reservedRepositories: RESERVED, binaryPath: anExecutable({ mode: 0o755 }) } });

    expect(harnessIds).toContain('gemini-cli');
  });

  it.each([
    { description: 'there is no geminiCli section', config: () => ({}) },
    { description: 'no repository is reserved', config: () => ({ geminiCli: { reservedRepositories: [], binaryPath: anExecutable({ mode: 0o755 }) } }) },
    { description: 'no binary is pinned', config: () => ({ geminiCli: { reservedRepositories: RESERVED } }) },
  ])('does not register gemini-cli when $description', async ({ config }) => {
    const harnessIds = await bootWithConfig(config());

    expect(harnessIds).not.toContain('gemini-cli');
  });

  it.each([
    { description: 'does not exist', binaryPath: () => join(tempDirs.make('of-daemon-gemini-missing-'), 'gemini') },
    { description: 'is not executable', binaryPath: () => anExecutable({ mode: 0o644 }) },
    { description: 'is a directory', binaryPath: () => tempDirs.make('of-daemon-gemini-directory-') },
    { description: 'holds a parent segment', binaryPath: () => { const path = anExecutable({ mode: 0o755 }); const folder = join(path, '..'); mkdirSync(join(folder, 'inner'), { recursive: true }); return `${folder}/inner/../gemini`; } },
  ])('does not register gemini-cli, and says why, when the pinned binary $description', async ({ binaryPath }) => {
    const logLinesBefore = recentLogLines().length;

    const harnessIds = await bootWithConfig({ geminiCli: { reservedRepositories: RESERVED, binaryPath: binaryPath() } });

    expect(harnessIds).not.toContain('gemini-cli');
    expect(recentLogLines().slice(logLinesBefore).join('\n')).toContain('geminiCli.binaryPath');
  });
});
