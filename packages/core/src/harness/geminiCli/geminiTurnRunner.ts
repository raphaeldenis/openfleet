import { spawn, type ChildProcess } from 'node:child_process';
import { observeProcessGroup, type ProcessGroupObservation } from './geminiProcessGroupProbe.js';

const QUOTA_PATTERN = /quota|RESOURCE_EXHAUSTED|rate.?limit|\b429\b/i;
const MAX_CAPTURED_CHARS = 8 * 1024 * 1024;
const MAX_ERROR_MESSAGE_CHARS = 300;
const MAX_SCANNED_STREAM_CHARS = 200_000;
const GRACE_BEFORE_SIGKILL_MS = 3000;
const CLOSE_WAIT_AFTER_LEADER_EXIT_MS = 5000;

export type GeminiTurnOutcome =
  | { kind: 'answered'; response: string }
  | { kind: 'interrupted' }
  | { kind: 'killed' }
  | { kind: 'quota' | 'unreadable_output' | 'failed' | 'timed_out' | 'not_started'; message: string };

export interface GeminiTurnInput {
  binaryPath: string;
  args: string[];
  environment: Record<string, string>;
  /** A folder the launcher controls: never the repository nor one of its parents. */
  cwd: string;
  /** The message body: it reaches the child on standard input only. */
  stdin: string;
  timeoutMs: number;
  /** How long a soft stop may last before the single SIGKILL escalation; defaults to 3 seconds. */
  graceBeforeSigkillMs?: number;
  /** How long the turn waits, after the leader exited, for the output to close before it settles as failed; defaults to 5 seconds. */
  closeWaitAfterLeaderExitMs?: number;
  /** Delivers a signal to the process group led by the given id; defaults to `process.kill(-id, signal)`. Replaceable to inject a delivery failure. */
  signalProcessGroup?: (processGroupId: number, signal: NodeJS.Signals) => void;
  /** Tells whether a process group still holds a live member; defaults to a bounded look at `/bin/ps`. Replaceable to inject an observation. */
  observeProcessGroup?: (processGroupId: number) => ProcessGroupObservation;
}

export interface GeminiTurnRun {
  outcome: Promise<GeminiTurnOutcome>;
  /** Without effect once the turn has settled. */
  interrupt(): void;
  /** Without effect once the turn has settled. */
  kill(options: { force: boolean }): void;
}

const signalTheWholeGroup = (processGroupId: number, signal: NodeJS.Signals): void => { process.kill(-processGroupId, signal); };

/**
 * Spawns one Gemini turn without a shell (the argv array goes to the process as it is), writes the message to stdin,
 * reads the JSON of standard output and classifies how the turn ended. A turn is never retried, a quota error included.
 * Every failure, a signal that cannot be delivered included, ends in the outcome: nothing is thrown outside the promise.
 *
 * The turn settles once: on `close`, or, when the leader exited and a descendant keeps the output open, after
 * `closeWaitAfterLeaderExitMs` as a failure that names the descendant, with the streams destroyed.
 */
export function runGeminiTurn(input: GeminiTurnInput): GeminiTurnRun {
  const sendSignal = input.signalProcessGroup ?? signalTheWholeGroup;
  const observe = input.observeProcessGroup ?? ((processGroupId: number) => observeProcessGroup({ processGroupId }));
  const graceBeforeSigkillMs = input.graceBeforeSigkillMs ?? GRACE_BEFORE_SIGKILL_MS;
  const closeWaitAfterLeaderExitMs = input.closeWaitAfterLeaderExitMs ?? CLOSE_WAIT_AFTER_LEADER_EXIT_MS;
  const stdoutChunks = new BoundedText();
  const stderrChunks = new BoundedText();
  let stopReason: 'interrupted' | 'killed' | 'timed_out' | undefined;
  let signalFailure: NodeJS.ErrnoException | undefined;
  let leaderExited = false;
  let settled = false;
  let resolveOutcome: (outcome: GeminiTurnOutcome) => void = () => undefined;
  const outcome = new Promise<GeminiTurnOutcome>((resolve) => { resolveOutcome = resolve; });
  const timers: { timeout?: NodeJS.Timeout; escalation?: NodeJS.Timeout; closeWait?: NodeJS.Timeout } = {};

  function settle(result: GeminiTurnOutcome): void {
    if (settled) return;
    settled = true;
    clearTimeout(timers.timeout);
    clearTimeout(timers.escalation);
    clearTimeout(timers.closeWait);
    resolveOutcome(result);
  }

  const child = startChild();
  if (child === undefined) return { outcome, interrupt: () => undefined, kill: () => undefined };

  function startChild(): ChildProcess | undefined {
    let started: ChildProcess;
    try {
      started = spawn(input.binaryPath, input.args, { cwd: input.cwd, env: input.environment, stdio: ['pipe', 'pipe', 'pipe'], shell: false, detached: true });
    } catch (error) {
      settle({ kind: 'not_started', message: `the gemini process could not be started: ${(error as Error).message}` });
      return undefined;
    }
    started.stdout!.on('data', (chunk: Buffer) => stdoutChunks.add(chunk));
    started.stderr!.on('data', (chunk: Buffer) => stderrChunks.add(chunk));
    started.stdin!.on('error', () => undefined);
    started.stdin!.end(input.stdin);
    timers.timeout = setTimeout(stopBecauseOfTheTimeLimit, input.timeoutMs);
    started.on('error', (error) => settle({ kind: 'not_started', message: `the gemini process could not be started: ${error.message}` }));
    started.on('exit', onLeaderExit);
    started.on('close', (exitCode, signal) => settle(outcomeOfEndedProcess({ exitCode, signal, stopReason, signalFailure, stdout: stdoutChunks.text(), stderr: stderrChunks.text() })));
    return started;
  }

  function stopBecauseOfTheTimeLimit(): void {
    stopReason ??= 'timed_out';
    terminate('SIGTERM');
  }

  // The leader is gone: the group is swept at once so no descendant keeps the output open, and the wait for `close` is bounded.
  function onLeaderExit(): void {
    leaderExited = true;
    clearTimeout(timers.timeout);
    clearTimeout(timers.escalation);
    signalGroup('SIGKILL');
    timers.closeWait = setTimeout(settleBecauseADescendantKeepsTheOutputOpen, closeWaitAfterLeaderExitMs).unref();
  }

  function settleBecauseADescendantKeepsTheOutputOpen(): void {
    child!.stdout?.destroy();
    child!.stderr?.destroy();
    const signalNote = signalFailure === undefined ? '' : ` and its process group could not be signalled (${signalFailure.code ?? signalFailure.message})`;
    settle({ kind: 'failed', message: `the gemini process exited but a descendant kept its output open${signalNote}` });
  }

  // A process that never started has no group: nothing is signalled for it.
  function signalGroup(signal: NodeJS.Signals): void {
    const processGroupId = child!.pid;
    if (!isRealProcessId(processGroupId)) return;
    try {
      sendSignal(processGroupId, signal);
    } catch (error) {
      if (hasNothingLeftToSignal(error as NodeJS.ErrnoException, processGroupId)) return;
      signalFailure ??= error as NodeJS.ErrnoException;
      if (!leaderExited) stopTheLeaderDirectly(processGroupId);
    }
  }

  // ESRCH: the group does not exist. EPERM: macOS answers it for a group whose members all ended, so it is
  // ignored only when the process table proves the group empty; an observation that cannot be made is not a proof.
  function hasNothingLeftToSignal(error: NodeJS.ErrnoException, processGroupId: number): boolean {
    if (error.code === 'ESRCH') return true;
    return error.code === 'EPERM' && observe(processGroupId) === 'empty';
  }

  // One escalation per turn, however many soft stops were requested; the leader exiting or the turn settling cancels it.
  function terminate(signal: NodeJS.Signals): void {
    signalGroup(signal);
    const isSoftStop = signal !== 'SIGKILL';
    const isEscalationArmed = timers.escalation !== undefined;
    if (isSoftStop && !isEscalationArmed) timers.escalation = setTimeout(() => signalGroup('SIGKILL'), graceBeforeSigkillMs).unref();
  }

  return {
    outcome,
    interrupt: () => {
      if (settled) return;
      stopReason ??= 'interrupted';
      terminate('SIGINT');
    },
    kill: ({ force }) => {
      if (settled) return;
      stopReason ??= 'killed';
      terminate(force ? 'SIGKILL' : 'SIGTERM');
    },
  };
}

function isRealProcessId(processId: number | undefined): processId is number {
  return Number.isInteger(processId) && processId! > 0;
}

// Last resort when the group cannot be signalled while the leader still runs: the leader is stopped on its own so the turn still ends.
function stopTheLeaderDirectly(leaderId: number): void {
  try {
    process.kill(leaderId, 'SIGKILL');
  } catch {
    // The leader is already gone; the failure stays in the outcome.
  }
}

class BoundedText {
  private text_ = '';
  add(chunk: Buffer): void {
    if (this.text_.length < MAX_CAPTURED_CHARS) this.text_ += chunk.toString('utf8');
  }
  text(): string {
    return this.text_;
  }
}

function outcomeOfEndedProcess({ exitCode, signal, stopReason, signalFailure, stdout, stderr }: { exitCode: number | null; signal: NodeJS.Signals | null; stopReason: 'interrupted' | 'killed' | 'timed_out' | undefined; signalFailure: NodeJS.ErrnoException | undefined; stdout: string; stderr: string }): GeminiTurnOutcome {
  if (signalFailure !== undefined) return { kind: 'failed', message: `the gemini process group could not be signalled (${signalFailure.code ?? signalFailure.message})` };
  if (stopReason === 'timed_out') return { kind: 'timed_out', message: 'the gemini turn exceeded its time limit and was stopped' };
  if (stopReason !== undefined) return { kind: stopReason };

  const endedBySignal = signal !== null;
  if (endedBySignal) return { kind: 'failed', message: `the gemini process was ended by ${signal}` };

  const cliErrors = [...errorDocumentsIn(stderr), ...errorDocumentsIn(stdout)];
  const quotaError = cliErrors.find(isQuotaErrorOfTheCli);
  const isQuotaError = quotaError !== undefined;
  const reportedError = quotaError ?? cliErrors[0];
  const failureText = reportedError === undefined ? firstErrorMessageIn(`${stderr}\n${stdout}`) : readable(reportedError.message);
  if (exitCode !== 0) {
    if (isQuotaError) return { kind: 'quota', message: `the Gemini quota is exhausted: ${failureText}` };
    return { kind: 'failed', message: `the gemini process exited with code ${exitCode}: ${failureText}` };
  }

  const answer = parseAnswer(stdout);
  if (answer !== undefined) return { kind: 'answered', response: answer };
  if (isQuotaError) return { kind: 'quota', message: `the Gemini quota is exhausted: ${failureText}` };
  return { kind: 'unreadable_output', message: 'the gemini output is not the expected JSON answer' };
}

interface CliError {
  code?: unknown;
  status?: unknown;
  type?: unknown;
  message: string;
}

// Only the `error` objects of the JSON documents the CLI printed count: the words of an answer or of plain text prove nothing.
// A stream is read whole first; when diagnostic lines surround the document, every balanced `{...}` object of the stream is tried.
function errorDocumentsIn(stream: string): CliError[] {
  const wholeStreamError = errorOfDocument(stream.trim());
  if (wholeStreamError !== undefined) return [wholeStreamError];
  return balancedObjectsIn(stream.slice(0, MAX_SCANNED_STREAM_CHARS)).flatMap((objectText) => errorOfDocument(objectText) ?? []);
}

function errorOfDocument(documentText: string): CliError | undefined {
  try {
    const error = (JSON.parse(documentText) as { error?: Record<string, unknown> | null } | null)?.error;
    if (typeof error !== 'object' || error === null) return undefined;
    const message = typeof error['message'] === 'string' ? error['message'] : '';
    return { code: error['code'], status: error['status'], type: error['type'], message };
  } catch {
    return undefined;
  }
}

/** The outermost `{...}` substrings that parse as JSON, braces inside strings ignored; an unparsable candidate is skipped one character on. */
function balancedObjectsIn(text: string): string[] {
  const objects: string[] = [];
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const start = text.indexOf('{', searchFrom);
    if (start === -1) break;
    const end = endOfBalancedObject(text, start);
    const candidate = end === undefined ? undefined : text.slice(start, end + 1);
    const isJsonObject = candidate !== undefined && isParsableJson(candidate);
    objects.push(...(isJsonObject ? [candidate] : []));
    searchFrom = isJsonObject ? end! + 1 : start + 1;
  }
  return objects;
}

function endOfBalancedObject(text: string, start: number): number | undefined {
  let depth = 0;
  let insideString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (insideString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') insideString = false;
      continue;
    }
    if (character === '"') insideString = true;
    if (character === '{') depth += 1;
    if (character === '}') depth -= 1;
    if (depth === 0) return index;
  }
  return undefined;
}

function isParsableJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function readable(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, MAX_ERROR_MESSAGE_CHARS);
}

function isQuotaErrorOfTheCli({ code, status, type, message }: CliError): boolean {
  const isTooManyRequestsCode = code === 429 || code === '429';
  const namesAQuotaStatus = [status, type].some((field) => typeof field === 'string' && QUOTA_PATTERN.test(field));
  return isTooManyRequestsCode || namesAQuotaStatus || QUOTA_PATTERN.test(message);
}

function parseAnswer(stdout: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(stdout);
    const response = (parsed as { response?: unknown } | null)?.response;
    return typeof response === 'string' ? response : undefined;
  } catch {
    return undefined;
  }
}

// The error text of the CLI, cut: it can quote the model and must never grow a log line or a hook.
function firstErrorMessageIn(text: string): string {
  const jsonMessage = /"message"\s*:\s*"([^"]*)"/.exec(text)?.[1];
  const readable = (jsonMessage ?? text).replace(/\s+/g, ' ').trim();
  return readable.slice(0, MAX_ERROR_MESSAGE_CHARS);
}
