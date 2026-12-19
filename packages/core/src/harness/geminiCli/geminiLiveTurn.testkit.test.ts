import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Harness } from '../harness.js';
import { GeminiCliHarness } from './geminiCliHarness.js';
import { createFakeGemini, createTestWorkspace, startHookServer, waitFor, type FakeGeminiTurn, type HookServer, type TestWorkspace } from './geminiCli.testkit.js';
import { REFUSAL_FOLDER_NOT_INSPECTABLE, snapshotOfTheRootEntries } from './geminiLiveHome.testkit.js';
import { LIVE_TURN_MODEL, formatLiveReport, refuseAnUnsafeLiveSetup, runTheLiveTurn, type LiveTurnReport } from './geminiLiveTurn.testkit.js';

const REPOSITORY_NAME = 'live-repository';
const LOGIN_CONTENT_CANARY = 'login-content-canary';
const USER_ENTRY_NAME_CANARY = 'user-entry-name-canary';
const LOGIN_ENTRY_NAME_CANARY = 'login-entry-name-canary';

function loginFileOf(workspace: TestWorkspace): string {
  return join(workspace.loginRoot, REPOSITORY_NAME, '.gemini', 'gemini-credentials.json');
}

function plantTheLogin(workspace: TestWorkspace): void {
  const loginDirectory = join(workspace.loginRoot, REPOSITORY_NAME, '.gemini');
  mkdirSync(loginDirectory, { recursive: true });
  writeFileSync(loginFileOf(workspace), LOGIN_CONTENT_CANARY, { mode: 0o600 });
  writeFileSync(join(workspace.loginRoot, `${LOGIN_ENTRY_NAME_CANARY}.json`), 'x');
}

function plantTheUserGeminiFolder(workspace: TestWorkspace): void {
  mkdirSync(join(workspace.userHome, '.gemini'), { recursive: true });
  writeFileSync(join(workspace.userHome, '.gemini', `${USER_ENTRY_NAME_CANARY}.json`), 'x');
}

describe('the live turn, driven through a fake gemini binary', () => {
  async function runWith({ turns, withLogin = true }: { turns: FakeGeminiTurn[]; withLogin?: boolean }) {
    const workspace = createTestWorkspace();
    if (withLogin) plantTheLogin(workspace);
    plantTheUserGeminiFolder(workspace);
    const fakeGemini = createFakeGemini({ root: workspace.root, turns });
    const createdFolders: string[] = [];
    const report = await runTheLiveTurn({
      buildHarness: ({ sessionsRoot }) => new GeminiCliHarness({ binaryPath: fakeGemini.binaryPath, sessionsRoot, loginRoot: workspace.loginRoot, userHome: workspace.userHome, systemPoliciesDirectory: workspace.absentSystemPoliciesDirectory }),
      loginRoot: workspace.loginRoot,
      repositoryName: REPOSITORY_NAME,
      userHome: workspace.userHome,
      createTemporaryFolder: (prefix) => { const folder = mkdtempFolder(workspace, prefix); createdFolders.push(folder); return folder; },
      turnTimeoutMs: 10_000,
    });
    return { report, workspace, fakeGemini, createdFolders };
  }

  function mkdtempFolder(workspace: TestWorkspace, prefix: string): string {
    const folder = join(workspace.root, `${prefix}${createdCounter++}`);
    mkdirSync(folder, { mode: 0o700 });
    return folder;
  }
  let createdCounter = 0;

  it('reports a turn that worked when the login link exists and the binary answers', async () => {
    const { report } = await runWith({ turns: [{ mode: 'success', response: 'OK' }] });

    expect(report.outcome).toBe('tour réussi');
    expect(report.loginLinkVerdict).toBe('lien présent');
    expect(report.sessionHomeFailures).toEqual([]);
  });

  it('reports an absent link, not a refused turn, when the login of the repository is missing', async () => {
    const { report } = await runWith({ turns: [{ mode: 'success', response: 'OK' }], withLogin: false });

    expect(report.outcome).toBe('lien absent');
    expect(report.loginLinkVerdict).toBe('lien absent');
  });

  it.each<FakeGeminiTurn['mode']>(['quota', 'crash'])('reports a link and a refused turn when the binary fails with %s', async (mode) => {
    const { report } = await runWith({ turns: [{ mode }] });

    expect(report.outcome).toBe('lien présent et tour refusé');
  });

  it('asks the cheapest model the harness accepts, which is pro', async () => {
    const { fakeGemini } = await runWith({ turns: [{ mode: 'success', response: 'OK' }] });

    const argv = fakeGemini.calls()[0]!.argv;
    expect(argv.slice(argv.indexOf('-m'), argv.indexOf('-m') + 2)).toEqual(['-m', LIVE_TURN_MODEL]);
    expect(LIVE_TURN_MODEL).toBe('pro');
  });

  it('says unchanged for the user Gemini folder and the login folder, and leaves the login file as it was', async () => {
    const { report, workspace } = await runWith({ turns: [{ mode: 'success', response: 'OK' }] });

    expect(report.userGeminiFolderChange).toBe('inchangé');
    expect(report.loginRootChange).toBe('inchangé');
    expect(readFileSync(loginFileOf(workspace), 'utf8')).toBe(LOGIN_CONTENT_CANARY);
  });

  it('removes its temporary folder, created private, once the turn is over', async () => {
    const { createdFolders } = await runWith({ turns: [{ mode: 'success', response: 'OK' }] });

    expect(createdFolders).toHaveLength(1);
    expect(existsSync(createdFolders[0]!)).toBe(false);
  });

  it('removes its temporary folder and leaves the login folder alone when the harness cannot be built', async () => {
    const workspace = createTestWorkspace();
    plantTheLogin(workspace);
    const loginBefore = snapshotOfTheRootEntries(workspace.loginRoot);
    const createdFolders: string[] = [];

    const failure = runTheLiveTurn({
      buildHarness: () => { throw new Error('harness construction failed'); },
      loginRoot: workspace.loginRoot, repositoryName: REPOSITORY_NAME, userHome: workspace.userHome, turnTimeoutMs: 1_000,
      createTemporaryFolder: (prefix) => { const folder = join(workspace.root, `${prefix}x`); mkdirSync(folder, { mode: 0o700 }); createdFolders.push(folder); return folder; },
    });

    await expect(failure).rejects.toThrow('harness construction failed');
    expect(existsSync(createdFolders[0]!)).toBe(false);
    expect(snapshotOfTheRootEntries(workspace.loginRoot)).toEqual(loginBefore);
    expect(statSync(workspace.loginRoot).isDirectory()).toBe(true);
  });

  it('writes a report that carries no entry name, no file content and no diagnostic of the binary', async () => {
    const { report } = await runWith({ turns: [{ mode: 'crash', stderr: 'stderr-canary' }] });

    const text = formatLiveReport(report);

    expect(text).toContain('lien présent et tour refusé');
    [USER_ENTRY_NAME_CANARY, LOGIN_ENTRY_NAME_CANARY, LOGIN_CONTENT_CANARY, 'stderr-canary', 'OK'].forEach((forbidden) => expect(text).not.toContain(forbidden));
  });
});

describe('the live turn under failure, interruption and mutation', () => {
  const PATH_CANARY = 'unreadable-folder-canary';

  function setUp(turns: FakeGeminiTurn[]) {
    const workspace = createTestWorkspace();
    plantTheLogin(workspace);
    plantTheUserGeminiFolder(workspace);
    const fakeGemini = createFakeGemini({ root: workspace.root, turns });
    const temporaryFolder = join(workspace.root, 'live-temporary-folder');
    const buildHarness = ({ sessionsRoot }: { sessionsRoot: string }) =>
      new GeminiCliHarness({ binaryPath: fakeGemini.binaryPath, sessionsRoot, loginRoot: workspace.loginRoot, userHome: workspace.userHome, systemPoliciesDirectory: workspace.absentSystemPoliciesDirectory });
    const baseInput = {
      buildHarness, loginRoot: workspace.loginRoot, repositoryName: REPOSITORY_NAME, userHome: workspace.userHome, turnTimeoutMs: 1_000,
      createTemporaryFolder: () => { mkdirSync(temporaryFolder, { mode: 0o700 }); return temporaryFolder; },
    };
    return { workspace, fakeGemini, temporaryFolder, baseInput };
  }

  it('rejects with a fixed error naming no path and no entry when a root cannot be inspected, and still removes its temporary folder', async () => {
    const { workspace, temporaryFolder, baseInput } = setUp([{ mode: 'success' }]);
    const regularFileInPlaceOfTheLoginRoot = join(workspace.root, `${PATH_CANARY}.json`);
    writeFileSync(regularFileInPlaceOfTheLoginRoot, 'x');

    const failure = await runTheLiveTurn({ ...baseInput, loginRoot: regularFileInPlaceOfTheLoginRoot }).catch((error: Error) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe(REFUSAL_FOLDER_NOT_INSPECTABLE);
    expect((failure as Error).cause).toBeUndefined();
    expect(existsSync(temporaryFolder)).toBe(false);
  });

  it('removes its temporary folder when the hook server fails to close', async () => {
    const { temporaryFolder, baseInput } = setUp([{ mode: 'success' }]);
    const startHookServerThatFailsToClose = async (): Promise<HookServer> => {
      const server = await startHookServer();
      return { ...server, close: async () => { await server.close(); throw new Error('close failed'); } };
    };

    await runTheLiveTurn({ ...baseInput, startHookServer: startHookServerThatFailsToClose });

    expect(existsSync(temporaryFolder)).toBe(false);
  });

  it('removes its temporary folder when the hook server never finishes closing, after the delay it gives the closing', async () => {
    const { temporaryFolder, baseInput } = setUp([{ mode: 'success' }]);
    const startHookServerThatNeverCloses = async (): Promise<HookServer> => {
      const server = await startHookServer();
      void server.close();
      return { ...server, close: () => new Promise<void>(() => {}) };
    };

    await runTheLiveTurn({ ...baseInput, startHookServer: startHookServerThatNeverCloses, closeTimeoutMs: 50 });

    expect(existsSync(temporaryFolder)).toBe(false);
  });

  it.each(['SIGINT', 'SIGTERM'] as const)('on %s kills the binary, removes the only temporary folder, re-raises the signal and then lets go of its handlers', async (signal) => {
    const { workspace, fakeGemini, temporaryFolder, baseInput } = setUp([{ mode: 'hang' }]);
    const signals = new EventEmitter();
    const reRaised: string[] = [];
    const running = runTheLiveTurn({ ...baseInput, signalSource: signals, reRaise: (received) => reRaised.push(received) });
    await waitFor(() => fakeGemini.calls().length === 1, 'the fake binary to start');
    expect(signals.listenerCount(signal)).toBe(1);

    signals.emit(signal);

    expect(existsSync(temporaryFolder)).toBe(false);
    expect(reRaised).toEqual([signal]);
    expect(existsSync(workspace.loginRoot)).toBe(true);
    await running;
    expect(signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM')).toBe(0);
  });

  it('lets go of its signal handlers after a normal turn', async () => {
    const { baseInput } = setUp([{ mode: 'success' }]);
    const signals = new EventEmitter();

    await runTheLiveTurn({ ...baseInput, signalSource: signals });

    expect(signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM')).toBe(0);
  });

  it('says the login folder changed when the login file is rewritten in place during the turn, without naming it', async () => {
    const { workspace, baseInput } = setUp([{ mode: 'success' }]);
    const harnessThatRewritesTheLoginFile = ({ sessionsRoot }: { sessionsRoot: string }): Harness => {
      const inner = baseInput.buildHarness({ sessionsRoot });
      return { ...inner, id: inner.id, policyEnforcement: inner.policyEnforcement, start: (launch) => { writeFileSync(loginFileOf(workspace), `${LOGIN_CONTENT_CANARY} rewritten in place`); return inner.start(launch); } } as Harness;
    };

    const report = await runTheLiveTurn({ ...baseInput, buildHarness: harnessThatRewritesTheLoginFile });

    expect(report.loginRootChange).toBe('changé: 0 ajoutées, 0 retirées, 1 modifiées');
    expect(formatLiveReport(report)).not.toContain('gemini-credentials');
  });

  it('says the login folder changed when the login file is renamed during the turn', async () => {
    const { workspace, baseInput } = setUp([{ mode: 'success' }]);
    const harnessThatRenamesTheLoginFile = ({ sessionsRoot }: { sessionsRoot: string }): Harness => {
      const inner = baseInput.buildHarness({ sessionsRoot });
      return { ...inner, id: inner.id, policyEnforcement: inner.policyEnforcement, start: (launch) => { renameSync(loginFileOf(workspace), `${loginFileOf(workspace)}.renamed`); return inner.start(launch); } } as Harness;
    };

    const report = await runTheLiveTurn({ ...baseInput, buildHarness: harnessThatRenamesTheLoginFile });

    expect(report.loginRootChange).toBe('changé: 1 ajoutées, 1 retirées, 1 modifiées');
  });
});

describe('the report of a live turn', () => {
  const baseReport: LiveTurnReport = {
    outcome: 'tour réussi', loginLinkVerdict: 'lien présent', userGeminiFolderChange: 'inchangé', loginRootChange: 'inchangé', sessionHomeFailures: [],
  };

  it('names the failed assertions of the session home, and nothing else about them', () => {
    const text = formatLiveReport({ ...baseReport, sessionHomeFailures: ['le fichier de réglages est retiré'] });

    expect(text).toContain('le fichier de réglages est retiré');
  });

  it('says the link was replaced by a file when it was', () => {
    const text = formatLiveReport({ ...baseReport, loginLinkVerdict: 'lien remplacé par un fichier' });

    expect(text).toContain('lien remplacé par un fichier');
  });
});

describe('the setup a live run refuses', () => {
  const userHome = '/Users/someone';
  const valid = { binaryPath: '/opt/pinned/gemini', loginRoot: '/Users/someone/gemini-login', repositoryName: 'live-repository', userHome };

  it('accepts a pinned binary, a login root of its own and a plain repository name', () => {
    expect(() => refuseAnUnsafeLiveSetup(valid)).not.toThrow();
  });

  it.each([
    ['a binary found through the PATH', { binaryPath: 'gemini' }],
    ['a relative login root', { loginRoot: 'gemini-login' }],
    ['a login root that is the Gemini folder of the user', { loginRoot: '/Users/someone/.gemini' }],
    ['a login root inside the Gemini folder of the user', { loginRoot: '/Users/someone/.gemini/login' }],
    ['a login root that holds the Gemini folder of the user', { loginRoot: '/Users/someone' }],
    ['a repository name that is a path', { repositoryName: '../escape' }],
    ['an empty repository name', { repositoryName: '' }],
  ])('refuses %s', (_label, override) => {
    expect(() => refuseAnUnsafeLiveSetup({ ...valid, ...override })).toThrow(/^refused:/);
  });
});
