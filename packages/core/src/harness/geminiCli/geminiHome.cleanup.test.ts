import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const failures = vi.hoisted(() => ({ statOfSettingsFile: false }));

vi.mock('node:fs', async (importOriginal) => {
  const actualFs = await importOriginal<typeof import('node:fs')>();
  return {
    ...actualFs,
    statSync: (path: Parameters<typeof actualFs.statSync>[0], ...rest: unknown[]) => {
      const isSettingsFile = String(path).endsWith('settings.json');
      if (failures.statOfSettingsFile && isSettingsFile) throw new Error('disk failure after the settings file was written');
      return (actualFs.statSync as (...args: unknown[]) => unknown)(path, ...rest);
    },
  };
});

const { prepareGeminiHome, sessionHomeFor, repositoryHomeFor } = await import('./geminiHome.js');

let sandbox: string;

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'gemini-home-cleanup-test-'));
  failures.statOfSettingsFile = false;
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

describe('prepareGeminiHome — a failure after the settings file was written', () => {
  it('removes the settings file that holds the token', () => {
    const sessionsRoot = join(sandbox, 'user-home', '.openfleet', 'sessions');
    const sessionHome = sessionHomeFor({ sessionsRoot, repositoryName: 'repo', sessionId: 's1' });
    failures.statOfSettingsFile = true;

    const prepare = () =>
      prepareGeminiHome({
        sessionHome,
        repositoryHome: repositoryHomeFor({ sessionsRoot, repositoryName: 'repo' }),
        userHome: join(sandbox, 'user-home'),
        repositoryDirectory: join(sandbox, 'repo'),
        mcpUrl: 'http://127.0.0.1:7331/mcp',
        mcpToken: 'tok-must-not-stay',
      });

    expect(prepare).toThrow(/disk failure/);
    expect(existsSync(join(sessionHome, '.gemini', 'settings.json'))).toBe(false);
  });
});
