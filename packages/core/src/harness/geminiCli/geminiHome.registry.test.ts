import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The disk fails when the descriptor of the settings file is closed; the unlink of the file works.
const disk = vi.hoisted(() => ({ closeFails: false }));

vi.mock('node:fs', async (importOriginal) => {
  const actualFs = await importOriginal<typeof import('node:fs')>();
  return {
    ...actualFs,
    closeSync: (...args: Parameters<typeof actualFs.closeSync>) => {
      actualFs.closeSync(...args);
      if (disk.closeFails) throw new Error('close failure after the settings file was written');
    },
  };
});

const { countTrackedSettingsPaths, prepareGeminiHome, removeSettingsAfterTurn, repositoryHomeFor, sessionHomeFor } = await import('./geminiHome.js');

const REPOSITORY_NAME = 'some-repository';

let sandbox: string;

function inputForSession(sessionId: string) {
  const sessionsRoot = join(sandbox, 'sessions');
  const loginRoot = join(sandbox, 'gemini-login');
  return {
    sessionHome: sessionHomeFor({ sessionsRoot, repositoryName: REPOSITORY_NAME, sessionId }),
    repositoryHome: repositoryHomeFor({ loginRoot, repositoryName: REPOSITORY_NAME }),
    sessionsRoot,
    loginRoot,
    userHome: join(sandbox, 'user-home'),
    repositoryDirectory: join(sandbox, 'repository'),
    mcpUrl: 'http://127.0.0.1:7331/mcp',
    mcpToken: 'token',
  };
}

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'gemini-registry-'));
  mkdirSync(join(sandbox, 'repository'), { recursive: true });
  mkdirSync(join(sandbox, 'user-home'), { recursive: true });
});

afterEach(() => {
  disk.closeFails = false;
  rmSync(sandbox, { recursive: true, force: true });
});

describe('the settings paths a process tracks', () => {
  it('tracks none after many preparations that failed and removed their own file', () => {
    disk.closeFails = true;
    const trackedBefore = countTrackedSettingsPaths();

    for (let session = 0; session < 5; session += 1) {
      expect(() => prepareGeminiHome(inputForSession(`session-${session}`))).toThrow();
    }

    expect(countTrackedSettingsPaths()).toBe(trackedBefore);
  });

  it('tracks none once the turn cleaned up, even when the file of the turn was already gone', () => {
    const trackedBefore = countTrackedSettingsPaths();
    const turn = prepareGeminiHome(inputForSession('session-gone'));
    rmSync(turn.settingsPath);

    removeSettingsAfterTurn(turn);

    expect(countTrackedSettingsPaths()).toBe(trackedBefore);
  });
});
