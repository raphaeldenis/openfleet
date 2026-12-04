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
    const configPath = configWith({ geminiCli: { reservedRepositories: ['reserved-app.git'], binaryPath: '/opt/gemini/bin/gemini' } });

    const settings = loadGeminiCliSettings(configPath);

    expect(settings).toEqual({ reservedRepositories: ['reserved-app.git'], binaryPath: '/opt/gemini/bin/gemini' });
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
    const configPath = configWith({ geminiCli: { reservedRepositories: ['reserved-app.git'], binaryPath } });

    const settings = loadGeminiCliSettings(configPath);

    expect(settings).toEqual({ reservedRepositories: ['reserved-app.git'] });
  });

  it('ignores a reserved repository entry that is empty or holds a slash, since it matches a whole name', () => {
    const configPath = configWith({ geminiCli: { reservedRepositories: ['', 'acme/reserved-app.git', 'reserved-app.git'] } });

    const settings = loadGeminiCliSettings(configPath);

    expect(settings.reservedRepositories).toEqual(['reserved-app.git']);
  });
});
