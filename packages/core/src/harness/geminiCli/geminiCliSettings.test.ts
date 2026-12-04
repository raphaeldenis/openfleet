import { writeFileSync } from 'node:fs';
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

  it('ignores a config file above 1 MiB with a warning, and reserves nothing', () => {
    const MEBIBYTE = 1024 * 1024;
    const configPath = configWith({ geminiCli: { reservedRepositories: ['acme/reserved-app.git'], binaryPath: '/opt/gemini/bin/gemini' }, padding: 'x'.repeat(MEBIBYTE) });
    const logLinesBefore = recentLogLines().length;

    const settings = loadGeminiCliSettings(configPath);

    expect(settings).toEqual({ reservedRepositories: [] });
    expect(recentLogLines().slice(logLinesBefore).join('\n')).toContain('above 1 MiB');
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
