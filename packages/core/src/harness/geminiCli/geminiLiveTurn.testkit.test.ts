import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { log } from '../../logger.js';
import type { Harness } from '../harness.js';
import { GeminiCliHarness } from './geminiCliHarness.js';
import { prepareGeminiHome } from './geminiHome.js';
import { createFakeGemini, createTestWorkspace, waitFor, type FakeGeminiTurn, type TestWorkspace } from './geminiCli.testkit.js';
import { startLiveHookServer, type LiveHookServer } from './geminiLiveHookServer.testkit.js';
import { REFUSAL_LOGIN_ABSENT, REFUSAL_ROOT_NOT_PLAIN, snapshotOfTheRootEntries } from './geminiLiveHome.testkit.js';
import { LIVE_TURN_MODEL, REFUSAL_CLEANUP_FAILED, REFUSAL_RUN_FAILED, formatLiveReport, refuseAnUnsafeLiveSetup, runTheLiveTurn, type LiveTurnReport } from './geminiLiveTurn.testkit.js';

const REPOSITORY_NAME = 'live-repository';
const LOGIN_CONTENT_CANARY = 'login-content-canary';
const USER_ENTRY_NAME_CANARY = 'user-entry-name-canary';
const LOGIN_ENTRY_NAME_CANARY = 'login-entry-name-canary';

function loginFileOf(workspace: TestWorkspace): string {
  return join(workspace.loginRoot, REPOSITORY_NAME, '.gemini', 'gemini-credentials.json');
}

function plantTheLogin(workspace: TestWorkspace, { withLoginFile = true }: { withLoginFile?: boolean } = {}): void {
  const loginDirectory = join(workspace.loginRoot, REPOSITORY_NAME, '.gemini');
  mkdirSync(loginDirectory, { recursive: true });
  if (withLoginFile) writeFileSync(loginFileOf(workspace), LOGIN_CONTENT_CANARY, { mode: 0o600 });
  writeFileSync(join(workspace.loginRoot, `${LOGIN_ENTRY_NAME_CANARY}.json`), 'x');
}

function plantTheUserGeminiFolder(workspace: TestWorkspace): void {
  mkdirSync(join(workspace.userHome, '.gemini'), { recursive: true });
  writeFileSync(join(workspace.userHome, '.gemini', `${USER_ENTRY_NAME_CANARY}.json`), 'x');
}

describe('the live turn, driven through a fake gemini binary', () => {
  async function runWith({ turns, withLogin = true }: { turns: FakeGeminiTurn[]; withLogin?: boolean }) {
    const workspace = createTestWorkspace();
    plantTheLogin(workspace, { withLoginFile: withLogin });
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

    await expect(failure).rejects.toThrow(REFUSAL_RUN_FAILED);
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
    expect((failure as Error).message).toBe(REFUSAL_ROOT_NOT_PLAIN);
    expect((failure as Error).cause).toBeUndefined();
    expect(existsSync(temporaryFolder)).toBe(false);
  });

  it('removes its temporary folder when the hook server fails to close', async () => {
    const { temporaryFolder, baseInput } = setUp([{ mode: 'success' }]);
    const startHookServerThatFailsToClose = async (): Promise<LiveHookServer> => {
      const server = await startLiveHookServer();
      return { ...server, close: async () => { await server.close(); throw new Error('close failed'); } };
    };

    await runTheLiveTurn({ ...baseInput, startHookServer: startHookServerThatFailsToClose });

    expect(existsSync(temporaryFolder)).toBe(false);
  });

  // Limit: a closing that never ends is abandoned, and the local listener of the hook server then stays until the process ends (the testkit server only offers `close`).
  it('removes its temporary folder when the hook server never finishes closing, and the only thing left is that local listener', async () => {
    const { temporaryFolder, baseInput } = setUp([{ mode: 'success' }]);
    let realServer: LiveHookServer | undefined;
    const startHookServerThatNeverCloses = async (): Promise<LiveHookServer> => {
      realServer = await startLiveHookServer();
      return { ...realServer, close: () => new Promise<void>(() => {}) };
    };

    await runTheLiveTurn({ ...baseInput, startHookServer: startHookServerThatNeverCloses, closeTimeoutMs: 50 });

    expect(existsSync(temporaryFolder)).toBe(false);
    const answer = await fetch(realServer!.url, { method: 'POST', body: '{}' });
    expect(answer.status).toBe(200);
    await realServer!.close();
  });

  it('leaves no listener behind after a normal turn: the port of the hook server refuses connections', async () => {
    const { baseInput } = setUp([{ mode: 'success' }]);
    let server: LiveHookServer | undefined;
    const rememberTheServer = async (): Promise<LiveHookServer> => { server = await startLiveHookServer(); return server; };

    await runTheLiveTurn({ ...baseInput, startHookServer: rememberTheServer });

    await expect(fetch(server!.url, { method: 'POST', body: '{}' })).rejects.toThrow();
  });

  it('gets a signal that arrives while the hook server is closing: the folder is removed, the signal sent again, the handlers gone', async () => {
    const { fakeGemini, temporaryFolder, baseInput } = setUp([{ mode: 'success' }]);
    const signals = new EventEmitter();
    const reRaised: string[] = [];
    let realServer: LiveHookServer | undefined;
    const startHookServerThatReceivesTheSignalWhileClosing = async (): Promise<LiveHookServer> => {
      realServer = await startLiveHookServer();
      return { ...realServer, close: () => { signals.emit('SIGTERM'); return new Promise<void>(() => {}); } };
    };

    await runTheLiveTurn({ ...baseInput, startHookServer: startHookServerThatReceivesTheSignalWhileClosing, signalSource: signals, reRaise: (received) => reRaised.push(received), closeTimeoutMs: 50 });

    expect(reRaised).toEqual(['SIGTERM']);
    expect(existsSync(temporaryFolder)).toBe(false);
    expect(fakeGemini.calls()).toHaveLength(1);
    expect(signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM')).toBe(0);
    await realServer!.close();
  });

  it('keeps its signal handlers until the folder is removed: a signal during the wait for the SessionEnd finds them', async () => {
    const { temporaryFolder, baseInput } = setUp([{ mode: 'success' }]);
    const signals = new EventEmitter();
    let listenersWhenTheFolderIsStillThere = -1;
    const startHookServerThatInspectsTheHandlers = async (): Promise<LiveHookServer> => {
      const server = await startLiveHookServer();
      return { ...server, close: async () => { listenersWhenTheFolderIsStillThere = existsSync(temporaryFolder) ? signals.listenerCount('SIGINT') : -2; await server.close(); } };
    };

    await runTheLiveTurn({ ...baseInput, startHookServer: startHookServerThatInspectsTheHandlers, signalSource: signals });

    expect(listenersWhenTheFolderIsStillThere).toBe(1);
  });

  it.each([
    ['the login root', (workspace: TestWorkspace) => workspace.loginRoot],
    ['the repository folder of the login', (workspace: TestWorkspace) => join(workspace.loginRoot, REPOSITORY_NAME)],
    ['the .gemini folder of the repository login', (workspace: TestWorkspace) => join(workspace.loginRoot, REPOSITORY_NAME, '.gemini')],
  ])('refuses, before any process, with a fixed message, when %s is a symbolic link to an existing folder', async (_label, rootOf) => {
    const { workspace, fakeGemini, temporaryFolder, baseInput } = setUp([{ mode: 'success' }]);
    const root = rootOf(workspace);
    const realFolder = `${root}-real-folder-canary`;
    renameSync(root, realFolder);
    symlinkSync(realFolder, root);
    const servers: LiveHookServer[] = [];
    const rememberTheServers = async (): Promise<LiveHookServer> => { const server = await startLiveHookServer(); servers.push(server); return server; };

    const failure = await runTheLiveTurn({ ...baseInput, startHookServer: rememberTheServers }).catch((error: Error) => error);

    expect((failure as Error).message).toBe(REFUSAL_ROOT_NOT_PLAIN);
    expect((failure as Error).cause).toBeUndefined();
    expect(fakeGemini.calls()).toHaveLength(0);
    expect(existsSync(temporaryFolder)).toBe(false);
    expect(JSON.stringify(servers.map((server) => server.eventNames()))).not.toContain('canary');
  });

  it.each([
    ['the login root', (workspace: TestWorkspace) => workspace.loginRoot],
    ['the repository folder of the login', (workspace: TestWorkspace) => join(workspace.loginRoot, REPOSITORY_NAME)],
    ['the .gemini folder of the repository login', (workspace: TestWorkspace) => join(workspace.loginRoot, REPOSITORY_NAME, '.gemini')],
  ])('refuses, before any process and with a fixed message, when %s is absent, so no real request is spent to learn it', async (_label, rootOf) => {
    const { workspace, fakeGemini, temporaryFolder, baseInput } = setUp([{ mode: 'success' }]);
    rmSync(rootOf(workspace), { recursive: true });

    const failure = await runTheLiveTurn(baseInput).catch((error: Error) => error);

    expect((failure as Error).message).toBe(REFUSAL_LOGIN_ABSENT);
    expect(fakeGemini.calls()).toHaveLength(0);
    expect(existsSync(temporaryFolder)).toBe(false);
  });

  it('accepts an absent Gemini folder of the user, whose snapshot is then empty', async () => {
    const { workspace, baseInput } = setUp([{ mode: 'success' }]);
    rmSync(join(workspace.userHome, '.gemini'), { recursive: true });

    const report = await runTheLiveTurn(baseInput);

    expect(report.outcome).toBe('tour réussi');
    expect(report.userGeminiFolderChange).toBe('inchangé');
  });

  describe('what leaves the process of the test when the production code carries a name or a path', () => {
    const STDERR_CANARY = 'binary-stderr-canary';

    async function runAndCollectEverythingThatLeaves({ baseInput, extraInput = {}, forbidden }: { baseInput: ReturnType<typeof setUp>['baseInput']; extraInput?: Record<string, unknown>; forbidden: string[] }) {
      const consoleCalls: unknown[][] = [];
      const spies = (['log', 'warn', 'error', 'info'] as const).map((method) => vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { consoleCalls.push(args); }));
      const servers: LiveHookServer[] = [];
      const rememberTheServer = async (): Promise<LiveHookServer> => { const server = await startLiveHookServer(); servers.push(server); return server; };
      const outcome = await runTheLiveTurn({ ...baseInput, ...extraInput, startHookServer: rememberTheServer }).then((report) => ({ report }), (error: Error) => ({ error }));
      spies.forEach((spy) => spy.mockRestore());
      const whatTheServerKept = servers.map((server) => ({ names: server.eventNames(), stop: server.lastStopHadAMessage() }));
      const everything = JSON.stringify({
        consoleCalls, whatTheServerKept,
        report: 'report' in outcome ? formatLiveReport(outcome.report) : undefined,
        error: 'error' in outcome ? { message: outcome.error.message, cause: String(outcome.error.cause) } : undefined,
      });
      forbidden.forEach((text) => expect(everything).not.toContain(text));
      return outcome;
    }

    it('keeps the stderr of the binary, which names a login path, out of the server, the report, the console and the error', async () => {
      const { baseInput } = setUp([{ mode: 'crash', stderr: `Error: cannot read /home/someone/${STDERR_CANARY}/gemini-credentials.json` }]);

      const outcome = await runAndCollectEverythingThatLeaves({ baseInput, forbidden: [STDERR_CANARY] });

      expect('report' in outcome && outcome.report.outcome).toBe('lien présent et tour refusé');
    });

    it('keeps the refused lstat of a login source, whose message names the login path, out of the server, the report, the console and the error', async () => {
      const { workspace, fakeGemini, baseInput } = setUp([{ mode: 'success' }]);
      const loginGeminiFolder = join(workspace.loginRoot, REPOSITORY_NAME, '.gemini');
      const buildHarness = ({ sessionsRoot }: { sessionsRoot: string }) => new GeminiCliHarness({
        binaryPath: fakeGemini.binaryPath, sessionsRoot, loginRoot: workspace.loginRoot, userHome: workspace.userHome, systemPoliciesDirectory: workspace.absentSystemPoliciesDirectory,
        prepareHome: (input) => {
          chmodSync(loginGeminiFolder, 0o000);
          try { return prepareGeminiHome(input); } finally { chmodSync(loginGeminiFolder, 0o700); }
        },
      });

      const outcome = await runAndCollectEverythingThatLeaves({ baseInput, extraInput: { buildHarness }, forbidden: [workspace.loginRoot, 'gemini-credentials.json', 'EACCES'] });

      expect(fakeGemini.calls()).toHaveLength(0);
      expect('report' in outcome ? outcome.report.outcome : 'refused').not.toBe('tour réussi');
    });
  });

  describe('the cleanup when the handle cannot be killed', () => {
    const KILL_CANARY = 'kill-failure-canary';

    function harnessWhoseKillThrows({ baseInput }: { baseInput: ReturnType<typeof setUp>['baseInput'] }) {
      return ({ sessionsRoot }: { sessionsRoot: string }): Harness => {
        const inner = baseInput.buildHarness({ sessionsRoot });
        return {
          id: inner.id, policyEnforcement: inner.policyEnforcement,
          start: (launch) => {
            const handle = inner.start(launch);
            return new Proxy(handle, {
              get: (target, property) => {
                if (property === 'kill') return () => { target.kill({ force: true }); throw new Error(`${KILL_CANARY} /login/path`); };
                const value = Reflect.get(target, property) as unknown;
                return typeof value === 'function' ? value.bind(target) : value;
              },
            });
          },
        } as Harness;
      };
    }

    it('removes the folder and lets no text of the failure out when the kill of the final cleanup throws', async () => {
      const { baseInput, temporaryFolder } = setUp([{ mode: 'success' }]);
      const consoleCalls: unknown[][] = [];
      const spies = (['log', 'warn', 'error', 'info'] as const).map((method) => vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { consoleCalls.push(args); }));

      const outcome = await runTheLiveTurn({ ...baseInput, buildHarness: harnessWhoseKillThrows({ baseInput }) }).then((report) => ({ report }), (error: Error) => ({ error }));

      spies.forEach((spy) => spy.mockRestore());
      expect(existsSync(temporaryFolder)).toBe(false);
      expect(JSON.stringify({ consoleCalls, outcome: 'error' in outcome ? { message: outcome.error.message, cause: String(outcome.error.cause) } : formatLiveReport(outcome.report) })).not.toContain(KILL_CANARY);
    });

    it('removes the folder and sends the signal again when the kill done by the signal handler throws', async () => {
      const { baseInput, temporaryFolder } = setUp([{ mode: 'success' }]);
      const signals = new EventEmitter();
      const reRaised: string[] = [];
      const removals: string[] = [];
      let removalsWhenTheSignalReturned = -1;
      let errorOutOfTheSignal: unknown;
      const startHookServerThatReceivesTheSignalWhileClosing = async (): Promise<LiveHookServer> => {
        const server = await startLiveHookServer();
        return {
          ...server,
          close: async () => {
            try { signals.emit('SIGTERM'); } catch (error) { errorOutOfTheSignal = error; }
            removalsWhenTheSignalReturned = removals.length;
            await server.close();
          },
        };
      };
      const removeFolder = (folder: string): void => { removals.push(folder); rmSync(folder, { recursive: true, force: true }); };

      await runTheLiveTurn({ ...baseInput, buildHarness: harnessWhoseKillThrows({ baseInput }), removeFolder, startHookServer: startHookServerThatReceivesTheSignalWhileClosing, signalSource: signals, reRaise: (received) => reRaised.push(received) });

      expect(errorOutOfTheSignal).toBeUndefined();
      expect(removalsWhenTheSignalReturned).toBeGreaterThanOrEqual(1);
      expect(reRaised).toEqual(['SIGTERM']);
      expect(existsSync(temporaryFolder)).toBe(false);
    });
  });

  describe('the cleanup when the temporary folder cannot be removed', () => {
    const REMOVAL_CANARY = 'removal-path-canary';
    const removalThatFails = (): void => { throw new Error(`EBUSY: resource busy, rmdir '/tmp/${REMOVAL_CANARY}'`); };

    it('raises a fixed error naming no path, and still restores the console and removes the signal handlers', async () => {
      const { baseInput } = setUp([{ mode: 'success' }]);
      const signals = new EventEmitter();
      const consoleBefore = [console.log, console.warn, console.error];

      const failure = await runTheLiveTurn({ ...baseInput, removeFolder: removalThatFails, signalSource: signals }).catch((error: Error) => error);

      expect((failure as Error).message).toBe(REFUSAL_CLEANUP_FAILED);
      expect((failure as Error).message).not.toContain(REMOVAL_CANARY);
      expect((failure as Error).cause).toBeUndefined();
      expect([console.log, console.warn, console.error]).toEqual(consoleBefore);
      expect(signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM')).toBe(0);
    });

    it('sends the signal again even when the removal done by the signal handler fails', async () => {
      const { baseInput } = setUp([{ mode: 'success' }]);
      const signals = new EventEmitter();
      const reRaised: string[] = [];
      const startHookServerThatReceivesTheSignalWhileClosing = async (): Promise<LiveHookServer> => {
        const server = await startLiveHookServer();
        return { ...server, close: async () => { try { signals.emit('SIGTERM'); } catch { /* the handler's own failure */ } await server.close(); } };
      };

      const failure = await runTheLiveTurn({ ...baseInput, removeFolder: removalThatFails, startHookServer: startHookServerThatReceivesTheSignalWhileClosing, signalSource: signals, reRaise: (received) => reRaised.push(received) }).catch((error: Error) => error);

      expect(reRaised).toEqual(['SIGTERM']);
      expect((failure as Error).message).toBe(REFUSAL_CLEANUP_FAILED);
      expect(signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM')).toBe(0);
    });
  });

  describe('the journal of the daemon code the harness runs', () => {
    const NAME_CANARY = 'journal-name-canary';

    function harnessThatJournalsAndFails({ baseInput }: { baseInput: ReturnType<typeof setUp>['baseInput'] }) {
      return ({ sessionsRoot }: { sessionsRoot: string }): Harness => {
        const inner = baseInput.buildHarness({ sessionsRoot });
        return { ...inner, id: inner.id, policyEnforcement: inner.policyEnforcement, start: (launch) => {
          log('warn', `entry ${NAME_CANARY} could not be read`, new Error(`${NAME_CANARY} failed`));
          console.error(`direct ${NAME_CANARY}`);
          return inner.start(launch);
        } } as Harness;
      };
    }

    it('keeps every console method of the journal out of the terminal during the run, counts what it masked, and restores the console after', async () => {
      const { baseInput } = setUp([{ mode: 'success' }]);
      const printed: unknown[][] = [];
      const spies = (['log', 'warn', 'error'] as const).map((method) => vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { printed.push(args); }));

      const report = await runTheLiveTurn({ ...baseInput, buildHarness: harnessThatJournalsAndFails({ baseInput }) });

      const consoleIsTheSpyAgain = (['log', 'warn', 'error'] as const).every((method, index) => console[method] === spies[index]);
      spies.forEach((spy) => spy.mockRestore());
      expect(JSON.stringify(printed)).not.toContain(NAME_CANARY);
      expect(report.maskedJournalLines).toBeGreaterThanOrEqual(2);
      expect(formatLiveReport(report)).toContain(`lignes de journal masquées : ${report.maskedJournalLines}`);
      expect(formatLiveReport(report)).not.toContain(NAME_CANARY);
      expect(consoleIsTheSpyAgain).toBe(true);
    });

    it('restores the console and raises a fixed error, naming nothing, when the harness itself fails with a name in its message', async () => {
      const { baseInput, temporaryFolder } = setUp([{ mode: 'success' }]);
      const spies = (['log', 'warn', 'error'] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
      const harnessThatThrows = (): Harness => ({ id: 'gemini-cli', policyEnforcement: 'native', start: () => { throw new Error(`/login/${NAME_CANARY}/gemini-credentials.json is not readable`); } }) as unknown as Harness;

      const failure = await runTheLiveTurn({ ...baseInput, buildHarness: harnessThatThrows }).catch((error: Error) => error);

      const consoleIsTheSpyAgain = (['log', 'warn', 'error'] as const).every((method, index) => console[method] === spies[index]);
      spies.forEach((spy) => spy.mockRestore());
      expect((failure as Error).message).toBe(REFUSAL_RUN_FAILED);
      expect((failure as Error).message).not.toContain(NAME_CANARY);
      expect((failure as Error).cause).toBeUndefined();
      expect(existsSync(temporaryFolder)).toBe(false);
      expect(consoleIsTheSpyAgain).toBe(true);
    });
  });

  it('refuses, before any process, when the Gemini folder of the user is a symbolic link', async () => {
    const { workspace, fakeGemini, temporaryFolder, baseInput } = setUp([{ mode: 'success' }]);
    const geminiFolder = join(workspace.userHome, '.gemini');
    renameSync(geminiFolder, `${geminiFolder}-real-folder-canary`);
    symlinkSync(`${geminiFolder}-real-folder-canary`, geminiFolder);

    const failure = await runTheLiveTurn(baseInput).catch((error: Error) => error);

    expect((failure as Error).message).toBe(REFUSAL_ROOT_NOT_PLAIN);
    expect(fakeGemini.calls()).toHaveLength(0);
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
    outcome: 'tour réussi', loginLinkVerdict: 'lien présent', userGeminiFolderChange: 'inchangé', loginRootChange: 'inchangé', sessionHomeFailures: [], maskedJournalLines: 0,
  };

  it('prints six lines, the first starting with "issue: ", and the docs name each of them with the same label', () => {
    const lines = formatLiveReport(baseReport).split('\n');
    const labels = lines.map((line) => line.slice(0, line.indexOf(':') + 1));
    const docs = readFileSync(new URL('../../../../../docs/gemini-live-test.md', import.meta.url), 'utf8');

    expect(lines).toHaveLength(6);
    expect(lines[0]).toMatch(/^issue: /);
    labels.forEach((label) => expect(docs).toContain(`\`${label}`));
  });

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
