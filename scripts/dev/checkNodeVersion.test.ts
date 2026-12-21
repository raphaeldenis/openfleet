import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const checkNodeVersionScript = join(import.meta.dirname, 'checkNodeVersion.mjs');
const temporaryDirectories: string[] = [];

function pinFileContaining(pinnedVersion: string): string {
  const directory = mkdtempSync(join(tmpdir(), 'node-pin-'));
  temporaryDirectories.push(directory);
  const pinFile = join(directory, 'release', 'node-version.txt');
  mkdirSync(join(directory, 'release'));
  writeFileSync(pinFile, `${pinnedVersion}\n`);
  return pinFile;
}

function missingPinFile(): string {
  const directory = mkdtempSync(join(tmpdir(), 'node-pin-'));
  temporaryDirectories.push(directory);
  return join(directory, 'node-version.txt');
}

function runCheck(args: { pinFile: string; foundVersion: string }) {
  return spawnSync(process.execPath, [checkNodeVersionScript, '--pin-file', args.pinFile, '--found', args.foundVersion], { encoding: 'utf8' });
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('checkNodeVersion', () => {
  it('names both versions and the fix on stderr, and still exits 0, when the found Node differs from the pin', () => {
    const result = runCheck({ pinFile: pinFileContaining('26.13.0'), foundVersion: '26.13.1' });

    expect(result.status).toBe(0);
    expect(result.stderr).toContain('26.13.0');
    expect(result.stderr).toContain('26.13.1');
    const pinnedNodeBinDirectory = join(homedir(), '.nvm', 'versions', 'node', 'v26.13.0', 'bin');
    expect(result.stderr).toContain(`env PATH=${pinnedNodeBinDirectory}:$PATH`);
    expect(result.stderr.trim().split('\n')).toHaveLength(1);
    expect(result.stdout).toBe('');
  });

  it('stays silent when the found Node equals the pin', () => {
    const result = runCheck({ pinFile: pinFileContaining('26.13.0'), foundVersion: '26.13.0' });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('');
  });

  it('stays silent when the pin file is absent', () => {
    const result = runCheck({ pinFile: missingPinFile(), foundVersion: '26.13.1' });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
  });
});
