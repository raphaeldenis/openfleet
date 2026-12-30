import type { HarnessId, OpenFleetError, PermissionMode, PolicyEnforcement } from '@openfleet/shared';

export interface HarnessLaunch {
  sessionId: string;
  // The conversation a resume reattaches to, when the CLI left the launch conversation (a /clear).
  cliSessionId?: string;
  directory: string;
  /** Absolute paths the CLI may read besides `directory`; a resume carries the ones stored at creation that are still real directories. */
  readDirectories?: string[];
  model?: string;
  effort?: string;
  /** The account profile directory the CLI runs under; absent runs under the daemon's own environment. */
  configDir?: string;
  seededPrompt?: string;
  hookUrl: string;
  mcpUrl: string;
  mcpToken: string;
  displayName: string;
  permissionMode?: PermissionMode;
  resuming?: boolean;
}

/** What the harness knows about why its process ended, beyond the exit code. */
export interface HarnessExit {
  /** True when a resume ended because the CLI has no conversation under the id it was asked to resume. */
  wasConversationNotFound: boolean;
}

export interface TranscriptCursor {
  identity: string;
  offset: number;
}

export interface HarnessHandle {
  probeProcess?(): 'alive' | 'exited' | 'unknown';
  probeTranscriptProgress?(): TranscriptCursor | undefined;
  write(data: string): void;
  // Types a queued message's full body as one paste rather than raw keystrokes (see
  // claudeCli/bracketedPaste.ts): only sessionService.typeNextMessage calls this. Raw input — the
  // interrupt Escape, the terminal view's keystrokes, the submit '\r' — always goes through write().
  typeMessage(body: string): void;
  resize(cols: number, rows: number): void;
  kill(options?: { force?: boolean }): void;
  onData(listener: (data: string) => void): () => void;
  onExit(listener: (exitCode: number, exit: HarnessExit) => void): () => void;
}

// 'unknown' is a conversation the harness could not inspect (a permission or filesystem error): it is neither
// resumable for sure nor gone for sure.
export type ConversationPresence = 'present' | 'missing' | 'unknown';

/** What a harness is asked to judge before a session starts, starts again or is created: the directory the CLI would run for. */
export interface HarnessRefusalRequest {
  directory: string;
}

export interface Harness {
  readonly id: HarnessId;
  /** How the command policy reaches this harness; a harness that does not say is not covered. */
  readonly policyEnforcement?: PolicyEnforcement;
  /** How long a new session may wait for the harness's start signal (its SessionStart hook) before it fails; absent: the daemon's default. */
  readonly startSignalTimeoutMs?: number;
  // The reason this harness refuses to run a session for this directory, as the error the caller gets; asked before anything is written, and again before a session starts again. A harness that refuses nothing omits it.
  refusalOf?(request: HarnessRefusalRequest): OpenFleetError | undefined;
  start(launch: HarnessLaunch): HarnessHandle;
  // The executable `start` runs, when it is one file the daemon can probe with `--version`. A harness without one omits it.
  binaryPath?(): string | undefined;
  // Throws the refusal `start` gives for a CLI that is not installed, for callers that write to disk before they start. A harness that cannot tell omits it.
  assertInstalled?(): void;
  // Whether a resume of this conversation can succeed: the CLI refuses (exit 1) a conversation it has no file for.
  // A harness that cannot tell omits it and its conversations are assumed to exist.
  conversationExists?(conversation: { sessionId: string; cliSessionId: string; directory: string; configDir?: string }): ConversationPresence;
  // Read-only: a description of the project-level settings in `directory` that would loosen the harness's permission gate, if its
  // CLI would read them. A harness whose CLI reads no project settings omits it.
  findProjectSettingsWarning?(directory: string): string | undefined;
}
