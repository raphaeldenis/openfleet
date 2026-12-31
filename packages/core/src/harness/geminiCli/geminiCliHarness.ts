import { readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { OpenFleetError } from '@openfleet/shared';
import type { ConversationPresence, Harness, HarnessHandle, HarnessLaunch, HarnessRefusalRequest } from '../harness.js';
import { log } from '../../logger.js';
import { buildGeminiEnvironment } from './geminiEnvironment.js';
import { assertSettingsFileIsInPlace, forgetSettingsFileLeftOnDisk, prepareGeminiHome, removeSettingsAfterTurn, repositoryHomeFor, SettingsFileNotRemovedError, sessionHomeFor, type PreparedGeminiHome, type SettingsFileToRemove } from './geminiHome.js';
import { createGeminiHookReporter, type GeminiHookReporter } from './geminiHookReporter.js';
import { buildGeminiLaunchConfig, refuseAnUnsafeGeminiLaunch } from './geminiLaunchConfig.js';
import { prepareLaunchDirectory } from './geminiLaunchDirectory.js';
import { refuseAnAdminPolicyThatDoesNotDenyShell, refuseASystemPolicyFolderThatOverridesTheAdminPolicy } from './geminiPolicyCheck.js';
import { isReservedOrigin } from './geminiReservation.js';
import { readOriginUrl } from './gitOriginReader.js';
import { acquireSessionGate } from './geminiSessionGate.js';
import { CLOSE_WAIT_AFTER_LEADER_EXIT_MS, GRACE_BEFORE_SIGKILL_MS, runGeminiTurn, type GeminiTurnOutcome, type GeminiTurnRun } from './geminiTurnRunner.js';

const SUBMIT_KEY = '\r';
const INTERRUPT_KEYS: ReadonlySet<string> = new Set(['\u001b', '\u0003']);
const EXIT_CODE_AFTER_SIGTERM = 143;
const EXIT_CODE_AFTER_SIGKILL = 137;
const DEFAULT_TURN_TIMEOUT_MS = 10 * 60 * 1000;
const OPENFLEET_NOTICE_PREFIX = '[openfleet]';
const CONVERSATIONS_FOLDER_PARTS = ['.gemini', 'tmp'];
const GATE_WAIT_MARGIN_MS = 2000;
const SESSION_TURN_STILL_RUNNING_MESSAGE = 'session_turn_still_running: another turn of this session is still running or being cleaned up, so this turn was not started; send it again.';
/** A handle only waits for the end of a replaced handle: its soft stop, the SIGKILL escalation and the wait for the output to close, plus a margin. */
const DEFAULT_SESSION_GATE_MAX_WAIT_MS = GRACE_BEFORE_SIGKILL_MS + CLOSE_WAIT_AFTER_LEADER_EXIT_MS + GATE_WAIT_MARGIN_MS;

export interface GeminiCliHarnessOptions {
  /** The pinned Gemini executable: never the `gemini` of the PATH of the user. */
  binaryPath: string;
  sessionsRoot: string;
  /** Holds the login of each repository; no default, and never inside the sessions root the daemon sweeps at boot. */
  loginRoot: string;
  userHome: string;
  /** The folder the CLI reads system policies from; `defaultSystemPoliciesDirectory()` in production, a folder of its own in a test. */
  systemPoliciesDirectory: string;
  googleCloudProject?: string;
  /** The `organisation/name.git` entries of the repositories reserved for Gemini (`acme/example-app.git`); absent or empty reserves none. */
  reservedRepositories?: string[];
  turnTimeoutMs?: number;
  /** How long a turn waits for the turn of another handle on the same session home before it is refused; defaults to the closing time of a handle plus a margin. */
  sessionGateMaxWaitMs?: number;
  /** Writes the home of a turn; the default is `prepareGeminiHome`. */
  prepareHome?: typeof prepareGeminiHome;
}

/**
 * Runs Gemini one short process per message and keeps one handle alive for the whole session: the hooks the daemon
 * expects (SessionStart, UserPromptSubmit, Stop, SessionEnd) are posted by this adapter, and the end of a turn is never an exit.
 *
 * Known limits:
 * - The MCP token is the one of the session (`launch.mcpToken`, renewed by the daemon at each resume). It is written to the
 *   `settings.json` of the session home at the start of every turn and removed on every outcome, but there is no token per turn
 *   and nothing revokes it on the daemon side: a process of the same account can read the file while a turn runs.
 * - The `.env` of the repository and of its parents stay out of reach because the process starts in a launcher folder that is
 *   empty and private, and because a turn is refused when an ancestor of that folder holds `.env` or `.gemini/.env` (see
 *   `prepareLaunchDirectory`). That the real CLI reads no `.env` of an included directory is not verified: only the folder
 *   the fake binary was started in is observed.
 * - A diagnostic of the CLI is external data: its size is cut, but a secret it might quote is not masked.
 * - After a process that started and failed early (before the CLI stored a conversation), the next turn asks to resume a
 *   conversation that may not exist; to confirm against the real CLI in the live lot.
 * - Threat assumption of `geminiHome.ts` (no process of the same account replaces a managed folder during a turn) is kept as it is:
 *   the turns of a session run one after the other, and no further check is made at the start of a turn.
 * - The turns of the handles of one session home never overlap inside this process (`geminiSessionGate.ts`); a turn that waits longer
 *   than `sessionGateMaxWaitMs` is refused. Not covered: a gemini orphaned by a killed daemon, and two daemon processes.
 * - The gate is held until the runner settles the turn. The runner settles, 8 s after the stop request (3 s grace + 5 s close wait), a turn
 *   whose process cannot be terminated while that process may still live: the next turn of the same session, of the same handle or
 *   of another one, may then start in the same home.
 * - Not covered here, left to lot 5 (daemon): a semantic check of the TOML policy (the admin policy check reads the file text and the system
 *   policy folder check looks for a `.toml` file), and a link or a folder swapped by a process of the same account during a turn.
 * - The launch folder must be empty and private at the start of every turn, and no ancestor may hold `.env` or `.gemini/.env`:
 *   a real CLI that writes into its working folder would make the next turn refuse. Not verified against the real CLI.
 * - A quota error, like any other failure, ends the turn with a Notification and a Stop that carry the cause; it is never retried.
 */
export class GeminiCliHarness implements Harness {
  readonly id = 'gemini-cli' as const;
  readonly policyEnforcement = 'native' as const;

  constructor(private readonly options: GeminiCliHarnessOptions) {}

  binaryPath(): string {
    return this.options.binaryPath;
  }

  refusalOf({ directory }: HarnessRefusalRequest): OpenFleetError | undefined {
    const originUrl = readOriginUrl(directory);
    const reservedRepositories = this.options.reservedRepositories ?? [];
    const isReserved = originUrl !== undefined && isReservedOrigin({ originUrl, reservedRepositories });
    if (isReserved) return undefined;
    return new OpenFleetError('gemini_repo_not_reserved', 'this repository is not reserved for Gemini CLI.', { hint: 'Add the organisation/name.git of the repository to geminiCli.reservedRepositories in config.json.' });
  }

  // Only a conversations folder that is gone or empty proves the conversation lost (the boot sweep removes the whole session home); its content is never read.
  conversationExists({ sessionId, directory }: { sessionId: string; directory: string }): ConversationPresence {
    const repositoryName = sanitizedFolderName(basename(directory));
    const sessionHome = sessionHomeFor({ sessionsRoot: this.options.sessionsRoot, repositoryName, sessionId });
    try {
      const hasConversations = readdirSync(join(sessionHome, ...CONVERSATIONS_FOLDER_PARTS)).length > 0;
      return hasConversations ? 'present' : 'missing';
    } catch (error) {
      const isFolderGone = (error as NodeJS.ErrnoException).code === 'ENOENT';
      return isFolderGone ? 'missing' : 'unknown';
    }
  }

  start(launch: HarnessLaunch): HarnessHandle {
    refuseAnUnsafeGeminiLaunch({ model: launch.model, permissionMode: launch.permissionMode });
    return new GeminiCliHandle({ launch, options: this.options });
  }
}

type TurnReport = { stopMessage: string; notification?: string } | 'closed';

class GeminiCliHandle implements HarnessHandle {
  private readonly reporter: GeminiHookReporter;
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(exitCode: number, exit: { wasConversationNotFound: boolean }) => void>();
  private readonly pendingBodies: string[] = [];
  private composer = '';
  private reporting: Promise<void> = Promise.resolve();
  private draining: Promise<void> | undefined;
  private currentRun: GeminiTurnRun | undefined;
  private turnsStarted = 0;
  private closed = false;
  private readonly closing = new AbortController();
  /** The turn whose settings file (it holds the MCP token) is still on disk; no turn runs until it is removed. */
  private unremovedSettings: SettingsFileToRemove | undefined;
  /** What went wrong while the handle was closing: posted as Notifications before the SessionEnd. */
  private readonly closingDiagnostics: string[] = [];

  constructor(private readonly context: { launch: HarnessLaunch; options: GeminiCliHarnessOptions }) {
    const { launch } = context;
    this.reporter = createGeminiHookReporter({ hookUrl: launch.hookUrl, sessionId: launch.sessionId });
    this.report(() => this.reporter.sessionStart(launch.resuming ? 'resume' : 'startup'));
  }

  probeProcess(): 'alive' | 'exited' {
    return this.closed ? 'exited' : 'alive';
  }

  typeMessage(body: string): void {
    this.composer += body;
  }

  write(data: string): void {
    if (this.closed) return;
    if (data === SUBMIT_KEY) this.submitComposer();
    if (INTERRUPT_KEYS.has(data)) this.currentRun?.interrupt();
  }

  resize(): void {}

  kill(options?: { force?: boolean }): void {
    const force = options?.force === true;
    if (this.closed) {
      if (force) this.currentRun?.kill({ force });
      return;
    }
    this.closed = true;
    this.closing.abort();
    this.pendingBodies.length = 0;
    this.composer = '';
    this.currentRun?.kill({ force });
    void this.finishClosing(force ? EXIT_CODE_AFTER_SIGKILL : EXIT_CODE_AFTER_SIGTERM);
  }

  onData(listener: (data: string) => void): () => void {
    this.dataListeners.add(listener);
    return () => { this.dataListeners.delete(listener); };
  }

  onExit(listener: (exitCode: number, exit: { wasConversationNotFound: boolean }) => void): () => void {
    this.exitListeners.add(listener);
    return () => { this.exitListeners.delete(listener); };
  }

  private submitComposer(): void {
    const body = this.composer;
    this.composer = '';
    const isEmpty = body === '';
    if (isEmpty) return;
    this.pendingBodies.push(body);
    this.drainPendingBodies();
  }

  private drainPendingBodies(): void {
    if (this.draining !== undefined) return;
    this.draining = this.drainLoop().finally(() => { this.draining = undefined; });
  }

  private async drainLoop(): Promise<void> {
    while (!this.closed && this.pendingBodies.length > 0) {
      await this.completeTurn(this.pendingBodies.shift()!);
    }
  }

  private async completeTurn(body: string): Promise<void> {
    await this.report(() => this.reporter.userPromptSubmit(body));
    const turnReport = await this.runOneTurn(body);
    if (turnReport === 'closed') return;
    this.emitData(turnReport.stopMessage);
    if (turnReport.notification !== undefined) await this.report(() => this.reporter.notification(turnReport.notification!));
    await this.report(() => this.reporter.stop(turnReport.stopMessage));
  }

  private async runOneTurn(body: string): Promise<TurnReport> {
    if (this.closed) return 'closed';
    const { launch, options } = this.context;
    let sessionHome: string;
    try {
      sessionHome = sessionHomeFor({ sessionsRoot: options.sessionsRoot, repositoryName: sanitizedFolderName(basename(launch.directory)), sessionId: launch.sessionId });
    } catch (error) {
      return failureReportOf(error);
    }
    const gate = await acquireSessionGate({ key: sessionHome, maxWaitMs: options.sessionGateMaxWaitMs ?? DEFAULT_SESSION_GATE_MAX_WAIT_MS, abandonSignal: this.closing.signal });
    if (gate.kind === 'timed_out') return failureReportOf(SESSION_TURN_STILL_RUNNING_MESSAGE);
    if (gate.kind === 'abandoned') return 'closed';
    try {
      return this.closed ? 'closed' : await this.runOneTurnHoldingTheSessionHome({ body, sessionHome });
    } finally {
      gate.release();
    }
  }

  private async runOneTurnHoldingTheSessionHome({ body, sessionHome }: { body: string; sessionHome: string }): Promise<TurnReport> {
    const refusal = this.refusalWhileTheSettingsFileRemains();
    if (refusal !== undefined) return refusal;
    const { launch, options } = this.context;
    const isFirstTurn = launch.resuming !== true && this.turnsStarted === 0;
    let prepared: PreparedGeminiHome | undefined;
    let settingsToRemove: SettingsFileToRemove | undefined;
    let report: TurnReport;
    try {
      const repositoryName = sanitizedFolderName(basename(launch.directory));
      const repositoryHome = repositoryHomeFor({ loginRoot: options.loginRoot, repositoryName });
      const prepareHome = options.prepareHome ?? prepareGeminiHome;
      prepared = prepareHome({ sessionHome, repositoryHome, loginRoot: options.loginRoot, sessionsRoot: options.sessionsRoot, userHome: options.userHome, repositoryDirectory: launch.directory, mcpUrl: launch.mcpUrl, mcpToken: launch.mcpToken });
      settingsToRemove = prepared;
      const launchDirectory = prepareLaunchDirectory({ sessionHome, repositoryDirectory: launch.directory });
      refuseAnAdminPolicyThatDoesNotDenyShell(prepared.adminPolicyPath);
      refuseASystemPolicyFolderThatOverridesTheAdminPolicy(options.systemPoliciesDirectory);
      const config = buildGeminiLaunchConfig({
        includeDirectories: [launch.directory, ...(launch.readDirectories ?? [])],
        conversationId: launch.cliSessionId ?? launch.sessionId, isFirstTurn, model: launch.model,
        adminPolicyPath: prepared.adminPolicyPath, permissionMode: launch.permissionMode,
      });
      assertSettingsFileIsInPlace(prepared);
      const run = runGeminiTurn({
        binaryPath: options.binaryPath, args: config.args, environment: buildGeminiEnvironment({ sessionHome, googleCloudProject: options.googleCloudProject }),
        cwd: launchDirectory, stdin: body, timeoutMs: options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS,
      });
      this.currentRun = run;
      const outcome = await run.outcome;
      const processWasSpawned = outcome.kind !== 'not_started';
      if (processWasSpawned) this.turnsStarted += 1;
      if (this.closed && outcome.kind === 'failed') this.closingDiagnostics.push(outcome.message);
      report = this.closed ? 'closed' : reportOf(outcome);
    } catch (error) {
      if (error instanceof SettingsFileNotRemovedError) settingsToRemove = error.remaining;
      report = failureReportOf(error);
    }
    this.currentRun = undefined;
    const removalFailure = settingsToRemove === undefined ? undefined : removeSettingsOf(settingsToRemove);
    if (removalFailure === undefined) return report;
    this.unremovedSettings = settingsToRemove;
    const message = settingsNotRemovedMessage(removalFailure);
    if (report === 'closed') {
      this.closingDiagnostics.push(message);
      return report;
    }
    return { stopMessage: `${OPENFLEET_NOTICE_PREFIX} ${message}`, notification: message };
  }

  // The turn after a failed removal runs only if the file can be removed now; otherwise it is refused, named, without a spawn.
  private refusalWhileTheSettingsFileRemains(): TurnReport | undefined {
    const remaining = this.unremovedSettings;
    if (remaining === undefined) return undefined;
    const removalFailure = removeSettingsOf(remaining);
    if (removalFailure === undefined) {
      this.unremovedSettings = undefined;
      return undefined;
    }
    const message = settingsNotRemovedMessage(removalFailure);
    return { stopMessage: `${OPENFLEET_NOTICE_PREFIX} ${message}`, notification: message };
  }

  private async finishClosing(exitCode: number): Promise<void> {
    await this.draining;
    this.removeSettingsLeftByTheTurns();
    for (const diagnostic of this.closingDiagnostics) await this.report(() => this.reporter.notification(diagnostic));
    await this.report(() => this.reporter.sessionEnd('other'));
    this.exitListeners.forEach((listener) => listener(exitCode, { wasConversationNotFound: false }));
  }

  // The last retry of this handle: a file that still cannot be removed is named, then no longer tracked.
  private removeSettingsLeftByTheTurns(): void {
    const remaining = this.unremovedSettings;
    if (remaining === undefined) return;
    const removalFailure = removeSettingsOf(remaining);
    if (removalFailure === undefined) return;
    forgetSettingsFileLeftOnDisk(remaining);
    const message = settingsNotRemovedMessage(removalFailure);
    const isAlreadyReported = this.closingDiagnostics.includes(message);
    if (!isAlreadyReported) this.closingDiagnostics.push(message);
  }

  private emitData(text: string): void {
    const terminalText = `${text.replace(/\r?\n/g, '\r\n')}\r\n`;
    this.dataListeners.forEach((listener) => listener(terminalText));
  }

  // Hooks are posted one after the other, so the daemon sees them in the order the turn lived them.
  private report(post: () => Promise<void>): Promise<void> {
    this.reporting = this.reporting.then(post);
    return this.reporting;
  }
}

function failureReportOf(error: unknown): TurnReport {
  const message = error instanceof Error ? error.message : String(error);
  return { stopMessage: `${OPENFLEET_NOTICE_PREFIX} ${message}`, notification: message };
}

function reportOf(outcome: GeminiTurnOutcome): TurnReport {
  if (outcome.kind === 'answered') return { stopMessage: outcome.response };
  if (outcome.kind === 'killed') return 'closed';
  if (outcome.kind === 'interrupted') return { stopMessage: `${OPENFLEET_NOTICE_PREFIX} turn interrupted` };
  return { stopMessage: `${OPENFLEET_NOTICE_PREFIX} ${outcome.message}`, notification: outcome.message };
}

/** Removes the settings file of the turn; returns the failure, logged here, for the outcome of the turn to carry. */
function removeSettingsOf(settings: SettingsFileToRemove): Error | undefined {
  try {
    removeSettingsAfterTurn(settings);
    return undefined;
  } catch (error) {
    log('error', 'gemini settings file could not be removed after a turn', error, { code: 'gemini_settings_not_removed' });
    return error instanceof Error ? error : new Error(String(error));
  }
}

function settingsNotRemovedMessage(removalFailure: Error): string {
  return `settings_not_removed: the settings file that holds the MCP token could not be removed: ${removalFailure.message}`;
}

function sanitizedFolderName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[^A-Za-z0-9]+/, '');
  return cleaned === '' ? 'repository' : cleaned;
}
