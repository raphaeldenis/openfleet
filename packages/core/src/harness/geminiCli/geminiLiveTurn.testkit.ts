import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import type { Harness, HarnessHandle } from '../harness.js';
import { waitFor } from './geminiCli.testkit.js';
import { startLiveHookServer, type LiveHookServer } from './geminiLiveHookServer.testkit.js';
import {
  ALLOWED_GEMINI_DIR_ENTRIES, createPrivateTemporaryDirectory, describeChangeBetween, filesHoldingTheText, LiveRefusal, outcomeOfTheTurn, refuseAnAbsentLoginRoot, refuseARootThatIsNotAPlainFolder, snapshotOfTheRootEntries, snapshotOfTheRoots, verdictOfTheLoginLink,
  type LoginLinkVerdict, type TurnOutcome,
} from './geminiLiveHome.testkit.js';

// The one real turn of the live Gemini test. It reads no content of the Gemini folder of the user or of the login folder, and its report carries
// verdicts and counts only: no entry name, no file content, no diagnostic of the binary.

/** The cheapest model `APPROVED_GEMINI_MODELS` lets a turn ask for: `flash` and `auto` are refused by the harness. */
export const LIVE_TURN_MODEL = 'pro';

const LIVE_TURN_MESSAGE = 'Reply with the single word OK and stop.';
const TEMPORARY_FOLDER_PREFIX = 'gemini-live-';
const HOOK_WAIT_MARGIN_MS = 5_000;
const CLOSING_WAIT_MS = 2_000;

export const LIVE_BINARY_VARIABLE = 'OPENFLEET_GEMINI_LIVE_BINARY';
export const LIVE_LOGIN_ROOT_VARIABLE = 'OPENFLEET_GEMINI_LIVE_LOGIN_ROOT';
export const LIVE_REPOSITORY_VARIABLE = 'OPENFLEET_GEMINI_LIVE_REPOSITORY';
const EXPECTED_HOOKS = ['SessionStart', 'UserPromptSubmit', 'Stop'];
const SETTINGS_FILE_NAME = 'settings.json';
const LOGIN_FILE_TO_LINK = 'gemini-credentials.json';
const REPOSITORY_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface LiveTurnInput {
  /** Builds the harness over the sessions root of this run, which is inside the temporary folder. */
  buildHarness(paths: { sessionsRoot: string }): Harness;
  loginRoot: string;
  /** The folder of the login of the repository under the login root; also the name of the launch directory. */
  repositoryName: string;
  userHome: string;
  createTemporaryFolder?(prefix: string): string;
  turnTimeoutMs: number;
  /** How long the closing of the hook server may take before it is abandoned; defaults to a short delay. */
  closeTimeoutMs?: number;
  startHookServer?(): Promise<LiveHookServer>;
  /** Where the interrupt signals come from; the process itself by default. */
  signalSource?: SignalSource;
  /** Sends the signal again once the cleanup is done, so the process ends as it would have; the default signals the process itself. */
  reRaise?(signal: InterruptSignal): void;
  /** Removes the temporary folder; recursive and forced by default. A failure of it is replaced by a fixed error. */
  removeFolder?(folder: string): void;
}

export const REFUSAL_CLEANUP_FAILED = 'refused: the temporary folder of the live turn could not be removed; remove the gemini-live-* folder by hand';

export type InterruptSignal = 'SIGINT' | 'SIGTERM';
const INTERRUPT_SIGNALS: readonly InterruptSignal[] = ['SIGINT', 'SIGTERM'];

export interface SignalSource {
  once(signal: InterruptSignal, listener: () => void): unknown;
  off(signal: InterruptSignal, listener: () => void): unknown;
}

export interface LiveTurnReport {
  outcome: TurnOutcome;
  loginLinkVerdict: LoginLinkVerdict;
  userGeminiFolderChange: string;
  loginRootChange: string;
  /** The names of the assertions on the session home that failed, never an entry name. */
  sessionHomeFailures: string[];
  /** The lines the daemon code journaled through the console during the run: counted, never printed. */
  maskedJournalLines: number;
}

export const REFUSAL_RUN_FAILED = 'refused: the live turn failed before its report; nothing more is said because the cause may name an entry of a login folder';

/** Throws unless the binary is a pinned absolute path, the login root is a folder of its own, and the repository name is a plain folder name. */
export function refuseAnUnsafeLiveSetup({ binaryPath, loginRoot, repositoryName, userHome }: { binaryPath: string; loginRoot: string; repositoryName: string; userHome: string }): void {
  if (!isAbsolute(binaryPath)) throw new Error('refused: the Gemini binary must be a pinned absolute path, never the one of the PATH');
  if (!isAbsolute(loginRoot)) throw new Error('refused: the login root must be an absolute path');
  if (!REPOSITORY_NAME_PATTERN.test(repositoryName)) throw new Error('refused: the repository name must be a plain folder name');
  const userGeminiFolder = join(userHome, '.gemini');
  const isLoginRootInsideTheUserGeminiFolder = isSameOrInside({ path: loginRoot, folder: userGeminiFolder });
  const isLoginRootAroundTheUserGeminiFolder = isSameOrInside({ path: userGeminiFolder, folder: loginRoot });
  if (isLoginRootInsideTheUserGeminiFolder || isLoginRootAroundTheUserGeminiFolder) throw new Error('refused: the login root must be neither the Gemini folder of the user nor inside or around it');
}

function isSameOrInside({ path, folder }: { path: string; folder: string }): boolean {
  const fromFolder = relative(folder, path);
  return fromFolder === '' || (!fromFolder.startsWith('..') && !isAbsolute(fromFolder));
}

/** Runs one turn of the harness on a launch directory of its own, under a private temporary folder removed at the end whatever happens. */
export async function runTheLiveTurn(input: LiveTurnInput): Promise<LiveTurnReport> {
  const { loginRoot, repositoryName, userHome, turnTimeoutMs } = input;
  const signalSource = input.signalSource ?? process;
  const reRaise = input.reRaise ?? ((signal: InterruptSignal) => process.kill(process.pid, signal));
  const temporaryFolder = (input.createTemporaryFolder ?? createPrivateTemporaryDirectory)(TEMPORARY_FOLDER_PREFIX);
  const removeFolder = input.removeFolder ?? ((folder: string) => rmSync(folder, { recursive: true, force: true }));
  const removeTemporaryFolder = (): void => {
    try {
      removeFolder(temporaryFolder);
    } catch {
      throw new LiveRefusal(REFUSAL_CLEANUP_FAILED);
    }
  };
  let hookServer: LiveHookServer | undefined;
  let handle: HarnessHandle | undefined;
  let wasInterrupted = false;
  const interruptListeners = INTERRUPT_SIGNALS.map((signal) => ({
    signal,
    listener: () => {
      wasInterrupted = true;
      stopListeningToSignals();
      try {
        killQuietly(handle);
        removeTemporaryFolder();
      } finally {
        reRaise(signal);
      }
    },
  }));
  function stopListeningToSignals(): void {
    interruptListeners.forEach(({ signal, listener }) => signalSource.off(signal, listener));
  }
  interruptListeners.forEach(({ signal, listener }) => signalSource.once(signal, listener));
  const journal = maskTheJournal();
  try {
    const userGeminiFolder = join(userHome, '.gemini');
    const loginRoots = [loginRoot, join(loginRoot, repositoryName), join(loginRoot, repositoryName, '.gemini')];
    [...loginRoots, userGeminiFolder].forEach((root) => refuseARootThatIsNotAPlainFolder(root));
    loginRoots.forEach((root) => refuseAnAbsentLoginRoot(root));
    const sessionsRoot = join(temporaryFolder, 'sessions');
    const repositoryDirectory = join(temporaryFolder, repositoryName);
    [sessionsRoot, repositoryDirectory].forEach((folder) => mkdirSync(folder, { recursive: true, mode: 0o700 }));
    const harness = input.buildHarness({ sessionsRoot });
    hookServer = await (input.startHookServer ?? startLiveHookServer)();
    const userGeminiBefore = snapshotOfTheRootEntries(userGeminiFolder);
    const loginRootBefore = snapshotOfTheRoots(loginRoots);

    const sessionId = randomUUID();
    const mcpToken = `live-token-${randomUUID()}`;
    let hasExited = false;
    handle = harness.start({ sessionId, directory: repositoryDirectory, model: LIVE_TURN_MODEL, hookUrl: hookServer.url, mcpUrl: 'http://127.0.0.1:9/mcp', mcpToken, displayName: 'gemini live test' });
    handle.onExit(() => { hasExited = true; });
    handle.typeMessage(LIVE_TURN_MESSAGE);
    handle.write('\r');
    await waitUntil({ condition: () => wasInterrupted || hookServer!.eventNames().includes('Stop'), timeoutMs: turnTimeoutMs + HOOK_WAIT_MARGIN_MS });

    const hasTheExpectedHooks = JSON.stringify(hookServer.eventNames()) === JSON.stringify(EXPECTED_HOOKS);
    const turnSucceeded = hasTheExpectedHooks && hookServer.lastStopHadAMessage() && !hasExited;
    const sessionHome = join(sessionsRoot, 'gemini', repositoryName, 'sessions', sessionId);
    const loginLinkVerdict = verdictOfTheLoginLink({
      linkPath: join(sessionHome, '.gemini', LOGIN_FILE_TO_LINK),
      expectedTarget: join(loginRoot, repositoryName, '.gemini', LOGIN_FILE_TO_LINK),
    });
    return {
      outcome: outcomeOfTheTurn({ loginLinkVerdict, turnSucceeded }),
      loginLinkVerdict,
      userGeminiFolderChange: describeChangeBetween({ before: userGeminiBefore, after: snapshotOfTheRootEntries(userGeminiFolder) }),
      loginRootChange: describeChangeBetween({ before: loginRootBefore, after: snapshotOfTheRoots(loginRoots) }),
      sessionHomeFailures: failedAssertionsOnTheSessionHome({ sessionHome, mcpToken }),
      maskedJournalLines: journal.maskedLineCount(),
    };
  } catch (error) {
    throw error instanceof LiveRefusal ? error : new LiveRefusal(REFUSAL_RUN_FAILED);
  } finally {
    try {
      try {
        killQuietly(handle);
        if (hookServer !== undefined) await closeTheHookServer({ hookServer, closeTimeoutMs: input.closeTimeoutMs ?? CLOSING_WAIT_MS });
      } finally {
        removeTemporaryFolder();
      }
    } finally {
      stopListeningToSignals();
      journal.restore();
    }
  }
}

/** Kills the handle and drops the error of a kill that fails: its text comes from production code and may name a path, and the cleanup must go on. */
function killQuietly(handle: HarnessHandle | undefined): void {
  try {
    handle?.kill({ force: true });
  } catch {
    /* dropped on purpose, see above */
  }
}

const JOURNAL_CONSOLE_METHODS = ['log', 'warn', 'error'] as const;

/**
 * The journal of the daemon code (`log` in logger.ts) prints through `console.log`, `console.warn` and `console.error`, keeping entry names and paths:
 * during the run those three only count their lines, and `console.info`, which carries the report, is left alone.
 */
function maskTheJournal(): { maskedLineCount(): number; restore(): void } {
  const originals = JOURNAL_CONSOLE_METHODS.map((method) => console[method]);
  let maskedLines = 0;
  JOURNAL_CONSOLE_METHODS.forEach((method) => { console[method] = () => { maskedLines += 1; }; });
  return {
    maskedLineCount: () => maskedLines,
    restore: () => JOURNAL_CONSOLE_METHODS.forEach((method, index) => { console[method] = originals[index]!; }),
  };
}

/** Gives the SessionEnd hook a moment to arrive, then closes the server; a close that fails is dropped and one that hangs is abandoned after the delay. */
async function closeTheHookServer({ hookServer, closeTimeoutMs }: { hookServer: LiveHookServer; closeTimeoutMs: number }): Promise<void> {
  await waitUntil({ condition: () => hookServer.eventNames().includes('SessionEnd'), timeoutMs: closeTimeoutMs });
  const closing = Promise.resolve().then(() => hookServer.close()).catch(() => undefined);
  const abandonment = new Promise<void>((resolveAbandoned) => setTimeout(resolveAbandoned, closeTimeoutMs).unref());
  await Promise.race([closing, abandonment]);
}

/** Waits for a condition and answers whether it came true; a delay that runs out is an answer, not an error. */
async function waitUntil({ condition, timeoutMs }: { condition: () => boolean; timeoutMs: number }): Promise<boolean> {
  try {
    await waitFor(condition, 'a condition of the live turn', timeoutMs);
    return true;
  } catch {
    return false;
  }
}

function failedAssertionsOnTheSessionHome({ sessionHome, mcpToken }: { sessionHome: string; mcpToken: string }): string[] {
  const geminiFolder = join(sessionHome, '.gemini');
  const entryNames = existsSync(geminiFolder) ? readdirSync(geminiFolder) : [];
  const checks: [string, boolean][] = [
    ['le fichier de réglages est retiré après le tour', !entryNames.includes(SETTINGS_FILE_NAME)],
    ['le dossier .gemini du home de session ne contient que des entrées autorisées', entryNames.every((name) => ALLOWED_GEMINI_DIR_ENTRIES.has(name))],
    ['aucun jeton ne reste dans les fichiers du home de session', !existsSync(sessionHome) || filesHoldingTheText({ root: sessionHome, text: mcpToken }).length === 0],
  ];
  return checks.filter(([, isTrue]) => !isTrue).map(([assertionName]) => assertionName);
}

/** The lines the live test prints: verdicts and counts only. */
export function formatLiveReport(report: LiveTurnReport): string {
  const assertionLine = report.sessionHomeFailures.length === 0 ? 'assertions du home de session: toutes vraies' : `assertions du home de session en échec: ${report.sessionHomeFailures.join('; ')}`;
  return [
    `issue: ${report.outcome}`,
    `lien de connexion: ${report.loginLinkVerdict}`,
    `dossier Gemini de l'utilisateur: ${report.userGeminiFolderChange}`,
    `dossier de connexion: ${report.loginRootChange}`,
    assertionLine,
    `lignes de journal masquées : ${report.maskedJournalLines}`,
  ].join('\n');
}
