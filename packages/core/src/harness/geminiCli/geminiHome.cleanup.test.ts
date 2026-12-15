import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const failures = vi.hoisted(() => ({ writeOfTheSettingsFile: false, closeOfTheSettingsFile: false, removalOfTheSettingsFile: false, removalsOfTheSettingsFile: 0 }));

vi.mock('node:fs', async (importOriginal) => {
  const actualFs = await importOriginal<typeof import('node:fs')>();
  return {
    ...actualFs,
    writeFileSync: (...args: Parameters<typeof actualFs.writeFileSync>) => {
      actualFs.writeFileSync(...args);
      const isTheSettingsDescriptor = typeof args[0] === 'number';
      if (failures.writeOfTheSettingsFile && isTheSettingsDescriptor) throw new Error('disk failure after the settings file was written');
    },
    closeSync: (...args: Parameters<typeof actualFs.closeSync>) => {
      actualFs.closeSync(...args);
      if (failures.closeOfTheSettingsFile) throw new Error('close failure after the settings file was written');
    },
    rmSync: (...args: Parameters<typeof actualFs.rmSync>) => {
      const isSettingsFile = String(args[0]).endsWith('settings.json');
      if (isSettingsFile) failures.removalsOfTheSettingsFile += 1;
      const isTheRemovalAfterTheFailure = failures.removalsOfTheSettingsFile >= 2;
      if (failures.removalOfTheSettingsFile && isSettingsFile && isTheRemovalAfterTheFailure) throw new Error('removal failure of the settings file');
      return actualFs.rmSync(...args);
    },
  };
});

const { prepareGeminiHome, removeSettingsAfterTurn, SettingsFileNotRemovedError, sessionHomeFor, repositoryHomeFor } = await import('./geminiHome.js');

let sandbox: string;

const prepareInSandbox = () => {
  const sessionsRoot = join(sandbox, 'user-home', '.openfleet', 'sessions');
  const loginRoot = join(sandbox, 'user-home', '.openfleet', 'gemini-login');
  const sessionHome = sessionHomeFor({ sessionsRoot, repositoryName: 'repo', sessionId: 's1' });
  const prepare = () =>
    prepareGeminiHome({
      sessionHome,
      repositoryHome: repositoryHomeFor({ loginRoot, repositoryName: 'repo' }),
    sessionsRoot,
    loginRoot,
      userHome: join(sandbox, 'user-home'),
      repositoryDirectory: join(sandbox, 'repo'),
      mcpUrl: 'http://127.0.0.1:7331/mcp',
      mcpToken: 'tok-must-not-stay',
    });
  return { prepare, settingsPath: join(sessionHome, '.gemini', 'settings.json') };
};

const errorThrownBy = (action: () => unknown): unknown => {
  try {
    action();
  } catch (error) {
    return error;
  }
  throw new Error('the action did not throw');
};

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'gemini-home-cleanup-test-'));
  failures.writeOfTheSettingsFile = false;
  failures.closeOfTheSettingsFile = false;
  failures.removalOfTheSettingsFile = false;
  failures.removalsOfTheSettingsFile = 0;
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

describe('prepareGeminiHome — a failure after the settings file was written', () => {
  it('removes the settings file that holds the token', () => {
    const { prepare, settingsPath } = prepareInSandbox();
    failures.writeOfTheSettingsFile = true;

    expect(prepare).toThrow(/disk failure/);
    expect(existsSync(settingsPath)).toBe(false);
  });

  it('keeps both errors when the settings file cannot be removed either', () => {
    const { prepare } = prepareInSandbox();
    failures.writeOfTheSettingsFile = true;
    failures.removalOfTheSettingsFile = true;

    const error = errorThrownBy(prepare);

    expect(error).toBeInstanceOf(AggregateError);
    const messages = (error as AggregateError).errors.map((cause: Error) => cause.message);
    expect(messages).toEqual(['disk failure after the settings file was written', 'removal failure of the settings file']);
  });

  it('removes the settings file when closing the descriptor fails', () => {
    const { prepare, settingsPath } = prepareInSandbox();
    failures.closeOfTheSettingsFile = true;

    expect(prepare).toThrow(/close failure/);
    expect(existsSync(settingsPath)).toBe(false);
  });

  it('hands the file left on disk to the caller, so a later removal can retry it', () => {
    const { prepare, settingsPath } = prepareInSandbox();
    failures.closeOfTheSettingsFile = true;
    failures.removalOfTheSettingsFile = true;

    const error = errorThrownBy(prepare);

    expect(error).toBeInstanceOf(SettingsFileNotRemovedError);
    expect(existsSync(settingsPath)).toBe(true);
    const { remaining } = error as InstanceType<typeof SettingsFileNotRemovedError>;
    expect(remaining.settingsPath).toBe(settingsPath);
    failures.removalOfTheSettingsFile = false;
    removeSettingsAfterTurn(remaining);
    expect(existsSync(settingsPath)).toBe(false);
  });

  it('keeps the write, close and removal errors together when all three fail', () => {
    const { prepare } = prepareInSandbox();
    failures.writeOfTheSettingsFile = true;
    failures.closeOfTheSettingsFile = true;
    failures.removalOfTheSettingsFile = true;

    const error = errorThrownBy(prepare);

    expect(error).toBeInstanceOf(AggregateError);
    const messages = (error as AggregateError).errors.map((cause: Error) => cause.message);
    expect(messages).toEqual(['disk failure after the settings file was written', 'close failure after the settings file was written', 'removal failure of the settings file']);
  });
});
