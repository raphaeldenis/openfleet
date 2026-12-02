import { execFileSync, spawn, type ChildProcess } from 'node:child_process';

const QUOTA_PATTERN = /quota|RESOURCE_EXHAUSTED|rate.?limit|\b429\b/i;
const MAX_CAPTURED_CHARS = 8 * 1024 * 1024;
const MAX_ERROR_MESSAGE_CHARS = 300;
const GRACE_BEFORE_SIGKILL_MS = 3000;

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
  /** Delivers a signal to the process group led by the given id; defaults to `process.kill(-id, signal)`. Replaceable to inject a delivery failure. */
  signalProcessGroup?: (processGroupId: number, signal: NodeJS.Signals) => void;
}

export interface GeminiTurnRun {
  outcome: Promise<GeminiTurnOutcome>;
  interrupt(): void;
  kill(options: { force: boolean }): void;
}

const signalTheWholeGroup = (processGroupId: number, signal: NodeJS.Signals): void => { process.kill(-processGroupId, signal); };

/**
 * Spawns one Gemini turn without a shell (the argv array goes to the process as it is), writes the message to stdin,
 * reads the JSON of standard output and classifies how the turn ended. A turn is never retried, a quota error included.
 * Every failure, a signal that cannot be delivered included, ends in the outcome: nothing is thrown outside the promise.
 */
export function runGeminiTurn(input: GeminiTurnInput): GeminiTurnRun {
  const sendSignal = input.signalProcessGroup ?? signalTheWholeGroup;
  const graceBeforeSigkillMs = input.graceBeforeSigkillMs ?? GRACE_BEFORE_SIGKILL_MS;
  let stopReason: 'interrupted' | 'killed' | 'timed_out' | undefined;
  let child: ChildProcess | undefined;
  let escalationTimer: NodeJS.Timeout | undefined;
  let signalFailure: NodeJS.ErrnoException | undefined;
  const stdoutChunks = new BoundedText();
  const stderrChunks = new BoundedText();

  const outcome = new Promise<GeminiTurnOutcome>((resolveOutcome) => {
    let started: ChildProcess;
    try {
      started = spawn(input.binaryPath, input.args, { cwd: input.cwd, env: input.environment, stdio: ['pipe', 'pipe', 'pipe'], shell: false, detached: true });
    } catch (error) {
      resolveOutcome({ kind: 'not_started', message: `the gemini process could not be started: ${(error as Error).message}` });
      return;
    }
    child = started;
    started.stdout!.on('data', (chunk: Buffer) => stdoutChunks.add(chunk));
    started.stderr!.on('data', (chunk: Buffer) => stderrChunks.add(chunk));
    started.stdin!.on('error', () => undefined);
    started.stdin!.end(input.stdin);

    const timeout = setTimeout(() => { stopReason ??= 'timed_out'; terminate('SIGTERM'); }, input.timeoutMs);
    started.on('error', (error) => { clearTimeout(timeout); resolveOutcome({ kind: 'not_started', message: `the gemini process could not be started: ${error.message}` }); });
    started.on('close', (exitCode, signal) => {
      clearTimeout(timeout);
      clearTimeout(escalationTimer);
      signalGroup('SIGKILL');
      resolveOutcome(outcomeOfEndedProcess({ exitCode, signal, stopReason, signalFailure, stdout: stdoutChunks.text(), stderr: stderrChunks.text() }));
    });
  });

  // A process that never started has no group: `close` follows `error` for it, and must signal nothing.
  function signalGroup(signal: NodeJS.Signals): void {
    const processGroupId = child?.pid;
    if (!isRealProcessId(processGroupId)) return;
    try {
      sendSignal(processGroupId, signal);
    } catch (error) {
      if (hasNothingLeftToSignal(error as NodeJS.ErrnoException, processGroupId)) return;
      signalFailure ??= error as NodeJS.ErrnoException;
      stopTheLeaderDirectly(processGroupId);
    }
  }

  // One escalation per turn, however many soft stops were requested; `close` cancels it.
  function terminate(signal: NodeJS.Signals): void {
    signalGroup(signal);
    const isSoftStop = signal !== 'SIGKILL';
    const isEscalationArmed = escalationTimer !== undefined;
    if (isSoftStop && !isEscalationArmed) escalationTimer = setTimeout(() => signalGroup('SIGKILL'), graceBeforeSigkillMs).unref();
  }

  return {
    outcome,
    interrupt: () => { stopReason ??= 'interrupted'; terminate('SIGINT'); },
    kill: ({ force }) => { stopReason ??= 'killed'; terminate(force ? 'SIGKILL' : 'SIGTERM'); },
  };
}

function isRealProcessId(processId: number | undefined): processId is number {
  return Number.isInteger(processId) && processId! > 0;
}

// ESRCH: the group does not exist. EPERM: macOS answers it for a group whose members all ended, so it is
// ignored only when the process table shows no live member left in the group.
function hasNothingLeftToSignal(error: NodeJS.ErrnoException, processGroupId: number): boolean {
  if (error.code === 'ESRCH') return true;
  return error.code === 'EPERM' && isProcessGroupEmpty(processGroupId);
}

function isProcessGroupEmpty(processGroupId: number): boolean {
  try {
    const processTable = execFileSync('ps', ['-A', '-o', 'pgid=,stat='], { encoding: 'utf8' });
    const hasALiveMember = processTable.split('\n').some((line) => {
      const [groupId, state] = line.trim().split(/\s+/);
      return Number(groupId) === processGroupId && !state?.startsWith('Z');
    });
    return !hasALiveMember;
  } catch {
    return false;
  }
}

// Last resort when the group cannot be signalled: the leader is stopped on its own so the turn still ends.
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

  const failureText = `${stderr}\n${stdout}`;
  const isQuotaError = QUOTA_PATTERN.test(failureText);
  if (isQuotaError) return { kind: 'quota', message: `the Gemini quota is exhausted: ${firstErrorMessageIn(failureText)}` };

  const endedBySignal = signal !== null;
  if (endedBySignal) return { kind: 'failed', message: `the gemini process was ended by ${signal}` };
  if (exitCode !== 0) return { kind: 'failed', message: `the gemini process exited with code ${exitCode}: ${firstErrorMessageIn(failureText)}` };

  const answer = parseAnswer(stdout);
  if (answer === undefined) return { kind: 'unreadable_output', message: 'the gemini output is not the expected JSON answer' };
  return { kind: 'answered', response: answer };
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
