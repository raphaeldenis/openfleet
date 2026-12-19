import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  EVERY_LIVE_TEST_FILE_BUT_GEMINI, GEMINI_LIVE_TEST_FILES, GEMINI_LIVE_VARIABLE, STDIN_IS_TERMINAL_VARIABLE, excludedLiveTestFiles, workerEnvironmentRecordingTheTerminal,
} from './liveTestExclusion.testkit.js';

const REPOSITORY_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const textOf = (relativePath: string): string => readFileSync(join(REPOSITORY_ROOT, relativePath), 'utf8');

describe('the live test files a vitest run collects', () => {
  it('collects no live file when no variable is set', () => {
    const excluded = excludedLiveTestFiles({});

    expect(excluded).toEqual(expect.arrayContaining([EVERY_LIVE_TEST_FILE_BUT_GEMINI, GEMINI_LIVE_TEST_FILES]));
  });

  it('keeps the Gemini live file out when only the Claude live variable is set', () => {
    const excluded = excludedLiveTestFiles({ OPENFLEET_LIVE: '1' });

    expect(excluded).toContain(GEMINI_LIVE_TEST_FILES);
    expect(excluded).not.toContain(EVERY_LIVE_TEST_FILE_BUT_GEMINI);
  });

  it('collects the Gemini live file, and only it, when its own variable is set to 1', () => {
    const excluded = excludedLiveTestFiles({ [GEMINI_LIVE_VARIABLE]: '1' });

    expect(excluded).not.toContain(GEMINI_LIVE_TEST_FILES);
    expect(excluded).toContain(EVERY_LIVE_TEST_FILE_BUT_GEMINI);
  });

  it.each(['', '0', 'true', 'yes'])('keeps the Gemini live file out when its variable is %j', (value) => {
    const excluded = excludedLiveTestFiles({ [GEMINI_LIVE_VARIABLE]: value });

    expect(excluded).toContain(GEMINI_LIVE_TEST_FILES);
  });

  it.each(['1', 'true'])('keeps the Gemini live file out when CI is %j, even if the explicit variable is inherited', (ci) => {
    const excluded = excludedLiveTestFiles({ [GEMINI_LIVE_VARIABLE]: '1', CI: ci });

    expect(excluded).toContain(GEMINI_LIVE_TEST_FILES);
  });

  it('still collects the Gemini live file when CI is empty, which is how a shell leaves it unset', () => {
    const excluded = excludedLiveTestFiles({ [GEMINI_LIVE_VARIABLE]: '1', CI: '' });

    expect(excluded).not.toContain(GEMINI_LIVE_TEST_FILES);
  });

  it('is what the core vitest configuration uses to exclude files', () => {
    const configuration = textOf('packages/core/vitest.config.ts');

    expect(configuration).toContain('excludedLiveTestFiles(process.env)');
  });

  it.each([[true, '1'], [false, '0']])('records for the workers, which have a piped stdin, whether the launching stdin is a terminal (%j -> %j)', (stdinIsTerminal, recorded) => {
    const environment = workerEnvironmentRecordingTheTerminal({ stdinIsTerminal });

    expect(environment).toEqual({ [STDIN_IS_TERMINAL_VARIABLE]: recorded });
  });

  it('has the core vitest configuration record the terminal of the launching process, overwriting any inherited value', () => {
    const configuration = textOf('packages/core/vitest.config.ts');

    expect(configuration).toContain('workerEnvironmentRecordingTheTerminal({ stdinIsTerminal: isatty(0) })');
  });

  it.each(['.github/workflows/ci.yml', 'scripts/pre-push.sh', 'package.json', 'packages/core/package.json'])('never sets the Gemini live variable in %s, so neither CI nor the pre-push runs it', (relativePath) => {
    expect(textOf(relativePath)).not.toContain(GEMINI_LIVE_VARIABLE);
  });
});
