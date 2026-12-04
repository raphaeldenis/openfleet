import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { recentLogLines } from '../../logger.js';
import { createTempDirTracker } from '../../tempDirTracker.js';
import { loadGeminiCliSettings } from './geminiCliSettings.js';

const tempDirs = createTempDirTracker();
afterEach(() => tempDirs.removeAll());

function configWith(content: unknown): string {
  const configPath = join(tempDirs.make('of-gemini-settings-'), 'config.json');
  writeFileSync(configPath, JSON.stringify(content));
  return configPath;
}

describe('the geminiCli section of config.json', () => {
  it('reads the reserved repositories and the pinned binary path', () => {
    const configPath = configWith({ geminiCli: { reservedRepositories: ['acme/reserved-app.git'], binaryPath: '/opt/gemini/bin/gemini' } });

    const settings = loadGeminiCliSettings(configPath);

    expect(settings).toEqual({ reservedRepositories: ['acme/reserved-app.git'], binaryPath: '/opt/gemini/bin/gemini' });
  });

  it('reserves nothing and pins no binary when the file or the section is absent', () => {
    const missingFile = join(tempDirs.make('of-gemini-settings-'), 'config.json');
    const fileWithoutSection = configWith({ artifacts: {} });

    expect(loadGeminiCliSettings(missingFile)).toEqual({ reservedRepositories: [] });
    expect(loadGeminiCliSettings(fileWithoutSection)).toEqual({ reservedRepositories: [] });
  });

  it('ignores an invalid field with a warning and keeps the valid one', () => {
    const configPath = configWith({ geminiCli: { reservedRepositories: 'reserved-app.git', binaryPath: '/opt/gemini/bin/gemini' } });
    const logLinesBefore = recentLogLines().length;

    const settings = loadGeminiCliSettings(configPath);

    expect(settings).toEqual({ reservedRepositories: [], binaryPath: '/opt/gemini/bin/gemini' });
    expect(recentLogLines().slice(logLinesBefore).join('\n')).toContain('geminiCli.reservedRepositories');
  });

  it.each([
    { description: 'a relative path', binaryPath: 'bin/gemini' },
    { description: 'an empty path', binaryPath: '' },
    { description: 'a number', binaryPath: 7 },
  ])('ignores $description as the binary path', ({ binaryPath }) => {
    const configPath = configWith({ geminiCli: { reservedRepositories: ['acme/reserved-app.git'], binaryPath } });

    const settings = loadGeminiCliSettings(configPath);

    expect(settings).toEqual({ reservedRepositories: ['acme/reserved-app.git'] });
  });

  it('ignores a config file of 1 MiB or more with a warning, and reserves nothing', () => {
    const MEBIBYTE = 1024 * 1024;
    const configPath = configWith({ geminiCli: { reservedRepositories: ['acme/reserved-app.git'], binaryPath: '/opt/gemini/bin/gemini' }, padding: 'x'.repeat(MEBIBYTE) });
    const logLinesBefore = recentLogLines().length;

    const settings = loadGeminiCliSettings(configPath);

    expect(settings).toEqual({ reservedRepositories: [] });
    expect(recentLogLines().slice(logLinesBefore).join('\n')).toContain('1 MiB or more');
  });

  it('ignores a config file of exactly 1 MiB, the cap included', () => {
    const configPath = join(tempDirs.make('of-gemini-settings-'), 'config.json');
    writeFileSync(configPath, ' '.repeat(1024 * 1024));
    const logLinesBefore = recentLogLines().length;

    const settings = loadGeminiCliSettings(configPath);

    expect(settings).toEqual({ reservedRepositories: [] });
    expect(recentLogLines().slice(logLinesBefore).join('\n')).toContain('1 MiB or more');
  });

  it.each([
    { description: 'invalid JSON', prepare: (configPath: string) => writeFileSync(configPath, '{ not json') },
    { description: 'a directory', prepare: (configPath: string) => mkdirSync(configPath) },
    { description: 'a file nobody can read', prepare: (configPath: string) => { writeFileSync(configPath, '{}'); chmodSync(configPath, 0o000); } },
  ])('writes no line about a config.json that is $description, the main config check refuses the boot with its own single line', ({ prepare }) => {
    const configPath = join(tempDirs.make('of-gemini-settings-'), 'config.json');
    prepare(configPath);
    const logLinesBefore = recentLogLines().length;

    const settings = loadGeminiCliSettings(configPath);

    expect(settings).toEqual({ reservedRepositories: [] });
    expect(recentLogLines().slice(logLinesBefore)).toEqual([]);
  });

  it('does not wait for a writer on a config.json that is a named pipe, and reserves nothing', () => {
    const configPath = join(tempDirs.make('of-gemini-settings-'), 'config.json');
    execFileSync('mkfifo', [configPath], { timeout: 10_000 });
    const writerThatOpensTheFifoLate = spawn('/bin/sh', ['-c', 'sleep 2; exec 3> "$0"; sleep 2', configPath], { stdio: 'ignore' });
    const startedAt = Date.now();

    const settings = loadGeminiCliSettings(configPath);
    const waitedMs = Date.now() - startedAt;
    writerThatOpensTheFifoLate.kill();

    expect(settings).toEqual({ reservedRepositories: [] });
    expect(waitedMs).toBeLessThan(1_000);
  });

  it.each([
    { description: 'a name alone', entry: 'secret-name-only.git' },
    { description: 'an empty entry', entry: '' },
    { description: 'three segments', entry: 'group/acme/secret-three.git' },
    { description: 'no .git suffix', entry: 'acme/secret-no-suffix' },
    { description: 'a colon', entry: 'git@host:acme/secret-colon.git' },
    { description: 'a parent segment', entry: '../secret-parent.git' },
    { description: 'a trailing slash', entry: 'acme/secret-trailing.git/' },
    { description: 'a number', entry: 7 },
  ])('ignores an entry with $description and says it must be organisation/name.git, without quoting it', ({ entry }) => {
    const configPath = configWith({ geminiCli: { reservedRepositories: [entry, 'acme/reserved-app.git'] } });
    const logLinesBefore = recentLogLines().length;

    const settings = loadGeminiCliSettings(configPath);

    const warnings = recentLogLines().slice(logLinesBefore).join('\n');
    expect(settings.reservedRepositories).toEqual(['acme/reserved-app.git']);
    expect(warnings).toContain('must be organisation/name.git');
    expect(warnings).not.toContain('secret-');
  });
});
