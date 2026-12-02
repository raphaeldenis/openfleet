import { spawn, type ChildProcess } from 'node:child_process';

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
}

export interface GeminiTurnRun {
  outcome: Promise<GeminiTurnOutcome>;
  interrupt(): void;
  kill(options: { force: boolean }): void;
}

/**
 * Spawns one Gemini turn without a shell (the argv array goes to the process as it is), writes the message to stdin,
 * reads the JSON of standard output and classifies how the turn ended. A turn is never retried, a quota error included.
 */
export function runGeminiTurn(input: GeminiTurnInput): GeminiTurnRun {
  let stopReason: 'interrupted' | 'killed' | 'timed_out' | undefined;
  let child: ChildProcess | undefined;
  let graceTimer: NodeJS.Timeout | undefined;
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
      clearTimeout(graceTimer);
      signalProcessGroup(started.pid!, 'SIGKILL');
      resolveOutcome(outcomeOfEndedProcess({ exitCode, signal, stopReason, stdout: stdoutChunks.text(), stderr: stderrChunks.text() }));
    });
  });

  function terminate(signal: NodeJS.Signals): void {
    const processGroupId = child?.pid;
    if (processGroupId === undefined) return;
    signalProcessGroup(processGroupId, signal);
    if (signal !== 'SIGKILL') graceTimer = setTimeout(() => signalProcessGroup(processGroupId, 'SIGKILL'), GRACE_BEFORE_SIGKILL_MS).unref();
  }

  return {
    outcome,
    interrupt: () => { stopReason ??= 'interrupted'; terminate('SIGINT'); },
    kill: ({ force }) => { stopReason ??= 'killed'; terminate(force ? 'SIGKILL' : 'SIGTERM'); },
  };
}

// The child leads its own process group (`detached`), so one signal to the negative pid reaches its descendants too;
// the group of a turn that ended may still hold a child the binary left running, and is killed with the same call.
function signalProcessGroup(processGroupId: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-processGroupId, signal);
  } catch (error) {
    // macOS answers EPERM, not ESRCH, when the only members left of the group are processes that already ended.
    const isGroupWithNothingLeftToSignal = ['ESRCH', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '');
    if (!isGroupWithNothingLeftToSignal) throw error;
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

function outcomeOfEndedProcess({ exitCode, signal, stopReason, stdout, stderr }: { exitCode: number | null; signal: NodeJS.Signals | null; stopReason: 'interrupted' | 'killed' | 'timed_out' | undefined; stdout: string; stderr: string }): GeminiTurnOutcome {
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
