import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prepareGeminiHome, removeSettingsAfterTurn, repositoryHomeFor, sessionHomeFor, type GeminiHomeInput } from './geminiHome.js';

// Filesystem double: a file created at a settings path gets the inode the previous file of that path had
// (what ext4 does with a freed inode), so two successive files share one (dev, ino).
const inodeReuse = vi.hoisted(() => ({ pathOfDescriptor: new Map<number, string>(), reusedInode: 424242 }));

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const isSettingsPath = (path: unknown) => typeof path === 'string' && path.endsWith('settings.json');
  const withReusedInode = <T extends { ino: number }>(stats: T): T => Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { ino: inodeReuse.reusedInode });
  return {
    ...real,
    openSync: ((path: string, ...rest: unknown[]) => {
      const descriptor = (real.openSync as (...args: unknown[]) => number)(path, ...rest);
      if (isSettingsPath(path)) inodeReuse.pathOfDescriptor.set(descriptor, path);
      return descriptor;
    }) as typeof real.openSync,
    fstatSync: ((descriptor: number, ...rest: unknown[]) => {
      const stats = (real.fstatSync as (...args: unknown[]) => import('node:fs').Stats)(descriptor, ...rest);
      return inodeReuse.pathOfDescriptor.has(descriptor) ? withReusedInode(stats) : stats;
    }) as typeof real.fstatSync,
    lstatSync: ((path: string, ...rest: unknown[]) => {
      const stats = (real.lstatSync as (...args: unknown[]) => import('node:fs').Stats | undefined)(path, ...rest);
      return stats !== undefined && isSettingsPath(path) ? withReusedInode(stats) : stats;
    }) as typeof real.lstatSync,
  };
});

const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const REPOSITORY_NAME = 'some-repository';

let sandbox: string;
let sessionsRoot: string;
let loginRoot: string;

function inputFor(overrides: Partial<GeminiHomeInput> = {}): GeminiHomeInput {
  return {
    sessionHome: sessionHomeFor({ sessionsRoot, repositoryName: REPOSITORY_NAME, sessionId: SESSION_ID }),
    repositoryHome: repositoryHomeFor({ loginRoot, repositoryName: REPOSITORY_NAME }),
    sessionsRoot,
    loginRoot,
    userHome: join(sandbox, 'user-home'),
    repositoryDirectory: join(sandbox, 'repository'),
    mcpUrl: 'http://127.0.0.1:7331/mcp',
    mcpToken: 'token',
    ...overrides,
  };
}

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'gemini-inode-reuse-'));
  sessionsRoot = join(sandbox, 'sessions');
  loginRoot = join(sandbox, 'gemini-login');
  mkdirSync(join(sandbox, 'repository'), { recursive: true });
  mkdirSync(join(sandbox, 'user-home'), { recursive: true });
});

afterEach(() => {
  inodeReuse.pathOfDescriptor.clear();
  rmSync(sandbox, { recursive: true, force: true });
});

describe('removeSettingsAfterTurn — a freed inode handed to the next settings file', () => {
  it('keeps the settings of turn B when turn B got the same (dev, ino) as turn A', () => {
    const turnA = prepareGeminiHome(inputFor({ mcpToken: 'token-of-turn-a' }));
    const turnB = prepareGeminiHome(inputFor({ mcpToken: 'token-of-turn-b' }));
    expect(turnB.settingsIdentity).toEqual(turnA.settingsIdentity);

    removeSettingsAfterTurn(turnA);

    expect(readFileSync(turnB.settingsPath, 'utf8')).toContain('token-of-turn-b');
  });

  it('keeps the settings of turn B when both turns wrote the very same content', () => {
    const turnA = prepareGeminiHome(inputFor());
    const turnB = prepareGeminiHome(inputFor());

    removeSettingsAfterTurn(turnA);

    expect(existsSync(turnB.settingsPath)).toBe(true);
  });

  it('keeps a file of someone else that took the inode of the settings file', () => {
    const turn = prepareGeminiHome(inputFor());
    rmSync(turn.settingsPath);
    writeFileSync(turn.settingsPath, 'someone else');

    removeSettingsAfterTurn(turn);

    expect(readFileSync(turn.settingsPath, 'utf8')).toBe('someone else');
  });

  it('still deletes the file carrying the token once its turn is over and no other turn replaced it', () => {
    const turn = prepareGeminiHome(inputFor({ mcpToken: 'token-of-the-finished-turn' }));

    removeSettingsAfterTurn(turn);

    expect(existsSync(turn.settingsPath)).toBe(false);
  });

  // A path the module never prepared (a fresh module instance) has no later turn to protect: (dev, ino) and the content decide.
  // It describes the module, not a daemon path: a restarted daemon sweeps the sessions root before any turn (daemon.wiring.test.ts).
  it('deletes the file of a turn that a fresh module instance never prepared, when its (dev, ino) and content match', async () => {
    const turnOfAnotherInstance = prepareGeminiHome(inputFor({ mcpToken: 'token-of-another-instance' }));
    vi.resetModules();
    const { removeSettingsAfterTurn: removeInAFreshInstance } = await import('./geminiHome.js');

    removeInAFreshInstance(turnOfAnotherInstance);

    expect(existsSync(turnOfAnotherInstance.settingsPath)).toBe(false);
  });
});
