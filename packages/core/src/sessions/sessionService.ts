import { accessSync, closeSync, constants, existsSync, lstatSync, openSync, readSync, realpathSync, statSync, type Stats } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { ARBITER_ROLE, countsAgainstChildrenCap, MANAGER_ROLE, MAX_MISSION_BYTES, OpenFleetError, type HeldMessage, type NotificationTrigger, type ReopenMode, type ErrorCode, type ErrorEnvelope, type PermissionMode, type RuntimeAttention, type Session, type SessionCloseReason, type SessionSpec, type WorktreeWarning } from '@openfleet/shared';
import { carryLoggedRef, rememberLoggedRef } from '../errors/loggedRef.js';
import { EventBus } from '../events/eventBus.js';
import { createWorktreeWithHook, overlayOf, postCreateHookOf } from '../git/worktreeCreation.js';
import { isLinkedWorktreeRoot } from '../git/linkedWorktree.js';
import type { Harness, HarnessHandle } from '../harness/harness.js';
import { DiskGuard, type RefusalContext } from '../diskGuard/diskGuard.js';
import type { PtyUsageWarning } from '../process/ptyUsageWarning.js';
import type { LeftoverProcessesWatch } from '../process/leftoverProcesses/leftoverProcessesWatch.js';
import type { WorktreeGrowthGuard, WorktreeGrowthWarning } from '../worktrees/worktreeGrowthGuard.js';
import { BinaryHealthCheck, brokenBinaryError, type BinaryHealth } from '../harness/binaryHealth.js';
import { claudeProjectsDir } from '../harness/claudeProjectsDir.js';
import { textOfPastedContent } from '../harness/textOfPastedContent.js';
import { newId, newToken } from '../ids.js';
import { log } from '../logger.js';
import { maskedSecrets } from '../redact.js';
import { ProjectNotFoundError } from '../projects/projectErrors.js';
import { ProjectRepository } from '../projects/projectRepository.js';
import { WorktreeGcStateRepository } from '../worktrees/worktreeGcStateRepository.js';
import { HandoffSeed } from '../notes/handoffSeed.js';
import { NoteRepository } from '../notes/noteRepository.js';
import { nodeHandoffFileReader } from '../notes/nodeHandoffFileReader.js';
import { HumanDraft } from './humanDraft.js';
import { SessionInsertRefusedError } from './sessionInsertRefusedError.js';
import { inTransaction } from '../db/transaction.js';
import { GLOBAL_CHILDREN_CAP } from '../managers/managerView.js';
import { MessageQueue, type ChildExchange } from './messageQueue.js';
import { fixedText, idField, notice, sessionNameField, type Notice } from './daemonNotice.js';
import { DeliveryReconciler, promptDigestsInTranscript } from './deliveryReconciler.js';
import { SessionRuntime, type RuntimeProgress } from './sessionRuntime.js';
import { findLatestContextTokens, findResolvedModel, readTranscriptTail } from './resolvedModel.js';
import { wrapAgentMessage } from './messageEnvelope.js';
import { stillReadableDirectories } from './readDirectories.js';
import { normalizePermissionMode, SessionRepository } from './sessionRepository.js';
import { agentFinishedBy, notificationTriggerOf } from './notificationTriggers.js';
import { ToolCompletionLedger } from './toolCompletionLedger.js';
import { canDeliverNow, isClear, nextState, provesTurnEnded, startsClearedConversation, type SessionInput } from './stateMachine.js';

export interface CreateSessionOptions {
  branch?: string;
  /** Runs synchronously right before the row is inserted; anything but undefined makes the creation throw SessionInsertRefusedError. */
  assertCanInsert?: () => unknown;
}

interface ReopenOptions { mode?: ReopenMode; assertStillWanted?: () => void }

// Injected, not imported: describeError imports this module's error classes, so importing it here would make a cycle.
// Absent, the service still closes sessions with their reason but broadcasts no error events.
export type DescribeError = (error: unknown, scope: { sessionId?: string; where?: string }) => ErrorEnvelope;

export interface SessionServiceDeps { db: DatabaseSync; bus: EventBus; harnesses: Harness[]; baseUrl: string; worktreesRoot: string; resumeTimeoutMs?: number; firstStartTimeoutMs?: number; forceKillGraceMs?: number; submitKeystrokeDelayMs?: number; turnStartTimeoutMs?: number;
  /** Probes `<bin> --version` before each spawn; defaults to a real check with a 60 s cache. */
  binaryHealth?: BinaryHealthCheck;
  /** How long a launch may show neither a PTY byte nor transcript progress before its readiness is failed; absent: launches are not watched. */
  launchOutputTimeoutMs?: number; clearInFlightTimeoutMs?: number; clearFlushGraceMs?: number; sessionEndExitGraceMs?: number; now?: () => number; describeError?: DescribeError; env?: NodeJS.ProcessEnv;
  /** The mission of a manager session (none for another session): handed over as the first prompt of a conversation the manager starts from nothing. */
  missionOf?: (sessionId: string) => string | undefined;
  /** True while nothing automated may be typed to the session (a disabled manager): its queue keeps the messages. Absent, delivery is never held. */
  isDeliveryHeld?: (sessionId: string) => boolean;
  /** A queued message the session no longer owes is dropped instead of typed. */
  isMessageObsolete?: (message: { sessionId: string; messageId: string }) => boolean;
  /** The bounded recall of the expertise and pulse actions a manager wrote; empty when it wrote none. Placed before the mission in the first prompt. */
  profileRecallOf?: (sessionId: string) => string;
  /** False when the command policy neither judges commands nor converts permission dialogs: the sessions then report no enforcement at all. */
  isCommandPolicyActive?: () => boolean;
  /** Refuses a spawn, a worktree creation and a resume while the disk is under the free-space threshold; absent, nothing is refused. */
  diskGuard?: DiskGuard;
  /** Warns, before a session is created, when the machine's ptys run low; absent, nothing is warned. */
  ptyUsageWarning?: PtyUsageWarning;
  /** Judges a new worktree against the number of removable ones in its repository; absent, nothing is judged. */
  worktreeGrowth?: Pick<WorktreeGrowthGuard, 'check'>;
  /** Told of each session that has just closed, to look for the processes it left in its worktree; absent, nothing is looked for. */
  leftoverProcesses?: Pick<LeftoverProcessesWatch, 'onSessionClosed'> }

// `failure`: the typed error that made a launch fail; announced in place of the generic launch_failed when it is not internal.
interface SessionClosure { exitCode?: number; reason?: SessionCloseReason; failure?: unknown }

// Who made a close happen when the API/MCP/relaunch did not: the daemon shutting down, or the CLI ending itself (SessionEnd).
// Absent, the close was asked for by a user, a parent or a relaunch.
type CloseCause = 'shutdown' | 'session_end';

// A close the human must hear about without a request of their own. A user close and a clean exit are not failures.
const FAILURE_CODE_BY_CLOSE_REASON: Partial<Record<SessionCloseReason, ErrorCode>> = {
  launch_failed: 'launch_failed', resume_timeout: 'resume_timeout', harness_exit: 'harness_exited',
};

// A launch that fails on a known, caller-safe cause (no claude CLI on the PATH, no pty left) names it; any other throw stays launch_failed.
const NAMED_LAUNCH_FAILURE_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>(['claude_not_found', 'pty_exhausted']);
const isNamedLaunchFailure = (error: unknown): error is OpenFleetError => error instanceof OpenFleetError && NAMED_LAUNCH_FAILURE_CODES.has(error.code);
// After SessionEnd the CLI exits within a fraction of a second on its own; the daemon waits this long before it kills a hung one.
export const SESSION_END_EXIT_GRACE_MS = 2000;
// A process that dies this soon after its spawn most likely never started (e.g. the CLI is not on the PATH).
export const EARLY_EXIT_WINDOW_MS = 3000;
export const DEFAULT_LAUNCH_OUTPUT_TIMEOUT_MS = 30_000;
// A launch that shows no sign of life is relaunched on its own this many times; the next stall stays failed.
const MAX_AUTOMATIC_LAUNCH_RETRIES = 1;
export interface LastProcessExit {
  /** Milliseconds between the launch and the exit of the process. */
  lifetimeMs: number;
  /** Bytes the pty sent before the process ended. */
  outputBytes: number;
}
const SIGNAL_EXIT_CODE_BASE = 128;
const CLI_NOT_FOUND_HINT = 'Check that the claude CLI is installed and on the PATH the daemon runs with.';
const REOPEN_HINT = 'reopen the session to resume, with prior context if the conversation still exists.';

export class SessionClosedError extends Error {
  constructor(sessionId: string) {
    super(`session ${sessionId} is closed`);
  }
}

// message_id is caller-chosen and never namespaced by sender, so two unrelated callers (or one caller
// resending a corrected body) can collide on the same id. Idempotent replay is only safe when the replay
// is provably the same send (same sender, same target, same resulting body); any other collision must
// fail loudly rather than silently return another send's status or drop the new one.
export class MessageIdAlreadyUsedError extends Error {
  constructor(messageId: string) {
    super(`message_id already used: ${messageId}`);
  }
}

export class TooManyPendingMessagesError extends Error {
  constructor(targetId: string) {
    super(`too many pending messages to ${targetId}: ${MAX_PENDING_AGENT_MESSAGES_PER_SENDER} already queued, wait for delivery`);
  }
}

export class SessionReopenError extends Error {
  constructor(public readonly code: 'not_closed' | 'directory_missing' | 'directory_changed' | 'directory_unreadable' | 'launch_failed' | 'mission_missing' | 'mission_too_large', message: string) {
    super(message);
  }
}

export class UnknownHarnessError extends Error {
  override readonly name = 'UnknownHarnessError';
  constructor(harnessId: string) {
    super(`unknown harness: ${harnessId}`);
  }
}

export class DaemonShuttingDownError extends Error {
  constructor() {
    super('daemon is shutting down');
  }
}

const OUTPUT_BUFFER_LIMIT = 200 * 1024;
export const DEFAULT_CLOSE_ESCALATE_MS = 5000;
// Once the daemon shutdown has begun, a process gets this long after SIGTERM, then this long after SIGKILL.
export const SHUTDOWN_CLOSE_ESCALATE_MS = 3000;
export const SHUTDOWN_FORCE_KILL_GRACE_MS = 1500;

interface ClearHold { timer: ReturnType<typeof setTimeout>; isFlushGrace: boolean; ended: Promise<void>; end: () => void }
const RECORDING_RETRY_DELAY_MS = 500;
const DEFAULT_RESUME_TIMEOUT_MS = 15_000;
// A /clear reports SessionEnd then SessionStart a few ms apart; a relaunch in between would resume the
// conversation being left. The hold ends when the SessionStart arrives (after the flush grace) or, if it
// never does, after this timeout.
const DEFAULT_CLEAR_IN_FLIGHT_TIMEOUT_MS = 3000;
// The new conversation's transcript is a 96 B stub until the CLI flushes it (0.32 s measured): a relaunch
// killing the process inside that window would leave a conversation `--resume` refuses.
export const DEFAULT_CLEAR_FLUSH_GRACE_MS = 500;
export const NEW_CONVERSATION_NOTICE = '\r\n[OpenFleet] The previous conversation could not be found: started a new one.\r\n';
const FRESH_START_NOTICE = '\r\n[OpenFleet] Started a new conversation. The previous one was not resumed.\r\n';
const FRESH_START_WITHOUT_PROMPT_NOTICE = '\r\n[OpenFleet] Started a new conversation with no starting prompt: none is stored for this session.\r\n';
const FRESH_START_PROMPT_TOO_LARGE_NOTICE = '\r\n[OpenFleet] Started a new conversation with no starting prompt: the stored one is above the size a first prompt may have.\r\n';
// A cold real CLI can sit waiting on an auth or trust prompt far longer than a resume ever should, so a
// first launch gets its own, more generous ceiling instead of sharing resumeTimeoutMs (AUD-06).
const DEFAULT_FIRST_START_TIMEOUT_MS = 60_000;
const START_FAILURE_DETAIL_LIMIT = 2048;
// How long a process may outlive the force kill before its session is closed without its exit.
const DEFAULT_FORCE_KILL_GRACE_MS = 10_000;
// ponytail: fixed delay giving Claude Code's composer time to settle after typeMessage's bracketed-paste
// write before the separate '\r' submits it; upgrade path is confirming the composer holds the full body
// from the pty output instead of trusting a fixed delay.
export const SUBMIT_KEYSTROKE_DELAY_MS = 150;
// Claude Code strips invisible characters (zero-width, bidi controls, BOM...) from a paste; the Enter that would
// submit such a composer prints this notice and waits for a second Enter instead of sending. The text the model
// receives is the CLI's own stripped text, so confirming is the faithful answer.
// Measured live (2.1.284): the notice follows the Enter by ~3 ms and the CLI ignores every Enter for the next
// ~100-150 ms, accepting one from 150 ms on; an accepted Enter starts the turn ~55 ms later.
// ponytail: matches the CLI's notice wording (2.1.284); a reworded notice only brings back the unsubmitted paste.
// The pty output is read with its escape sequences removed and its words allowed to be separated by anything (a wrap, a
// cursor move, a style change), so a notice wrapped by a narrow terminal still matches.
// A narrow terminal truncates the notice with an ellipsis instead of wrapping it ("… review and press Enter …" at 60
// columns, "… press Enter to s…" at 64), so its stable start "Removed <N> invisible character(s)" is the main anchor.
const INVISIBLE_CHARACTERS_REVIEW_NOTICE_SOURCE = String.raw`Removed\s*\d+\s*invisible\s*characters?|review\s*and\s*press\s*Enter\s*to\s*send|press\s*Enter\s*(?:to\s*s?)?\s*…`;
const INVISIBLE_CHARACTERS_REVIEW_NOTICE = new RegExp(INVISIBLE_CHARACTERS_REVIEW_NOTICE_SOURCE, 'g');
const GENERATING_MARKER = /esc\s*to\s*interrupt/g;
const TERMINAL_ESCAPE_SEQUENCES = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g;
const REVIEW_NOTICE_SPLIT_ACROSS_CHUNKS_MARGIN = 256;
export const REVIEW_SETTLE_MS = 300;
export const REVIEW_CONFIRMATION_PATIENCE_MS = 700;
export const MAX_REVIEW_CONFIRMATIONS = 3;
export const REVIEW_NOTICE_WINDOW_MS = 500;
export const COMPOSER_CLEAR_GAP_MS = 300;
// ponytail: a review the CLI neither accepted (no turn-start hook) nor showed still holding the paste keeps the queue
// gated this long, then is released without pressing any key: nothing proves the composer holds the paste, and an
// Escape into a CLI that took it would interrupt its turn. Ceiling: a CLI that really holds the paste for good gets the
// next message typed on top of it after this delay; upgrade path is reading the composer back from the pty output.
export const REVIEW_UNCONFIRMED_RELEASE_MS = 60_000;
const ESCAPE_KEY = '\u001b';
const INTERRUPT_KEYS = ['\u001b', '\u0003'];
// A superset of what the CLI strips from a paste (format, separator and control characters): a body holding one of
// them waits for the review window before it counts as delivered; the CLI's own notice stays the only proof.
const MAY_BE_STRIPPED_BY_THE_CLI = /[\p{Cf}\p{Zl}\p{Zp}\p{Cc}]/u;
// Bounds how many not-yet-delivered messages one agent can stack on a single peer, so a looping agent
// cannot flood a target's queue (8 KB each) faster than the target can read.
export const MAX_PENDING_AGENT_MESSAGES_PER_SENDER = 20;
// ponytail: fallback for a hook that never confirms the turn started (a dropped webhook, or a CLI that
// silently discards the keystroke); the common path ends the wait on the next real state transition.
// Ceiling: a UserPromptSubmit hook later than this leaves the DB saying idle while the CLI generates, so
// the next body is typed mid-turn (Claude Code buffers it in the composer). Upgrade path: confirm the turn
// from the pty output instead of trusting the DB state.
export const TURN_START_TIMEOUT_MS = 5000;
// A draft the human left untouched this long is announced as abandoned (message.held). The queue keeps holding: typing into a
// prompt that may still hold text would submit the human's draft together with the message. The human empties the prompt
// (Enter, Ctrl-C) or discards / releases the held message through the API.
export const DRAFT_IDLE_EXPIRY_MS = 10 * 60_000;
// After the human's keys emptied the prompt (an Enter that submits, Ctrl-C, Ctrl-U), the queue waits this long before
// it types, so a turn the Enter started is seen first. Same bound as a late turn-start hook.
const DRAFT_CLEARED_SETTLE_MS = TURN_START_TIMEOUT_MS;
export type HeldFor = 'human_draft';

export interface AgentMessageSent {
  fromSessionId: string;
  toSessionId: string;
}
interface HumanDraftWatch { handle: HarnessHandle; draft: HumanDraft; timer?: ReturnType<typeof setTimeout> }
// ponytail: fixed retry for a throwing delivery step, then a slow parked retry so a wedged-not-exited pty
// (which may never produce a state transition) is still retried without a tight loop; add exponential
// backoff if pty writes fail transiently often enough to matter.
export const DELIVERY_RETRY_MS = 5000;
export const MAX_DELIVERY_RETRIES = 3;
export const PARKED_RETRY_MS = 60_000;
// ponytail: fixed-interval poll on the transcript file's size instead of fs.watch — fs.watch coalesces or
// drops events on some platforms (notably network/tmpfs mounts) and this only ever needs to catch one
// appended line within the timeout below; upgrade to fs.watch (or tailing over the hook channel) if the
// poll interval's latency ever matters.
export const TRANSCRIPT_INTERRUPT_POLL_MS = 200;
export const TRANSCRIPT_INTERRUPT_TIMEOUT_MS = 30_000;
export const TRANSCRIPT_INTERRUPT_MAX_READ_BYTES = 1024 * 1024;
const TRANSCRIPT_INTERRUPT_MAX_CARRIED_LINE_BYTES = 1024 * 1024;
const NEWLINE_BYTE = 0x0a;
const INTERRUPTED_TRANSCRIPT_MARKER = '[Request interrupted by user]';

// ponytail: a watch keeps the transcriptPath it armed with for its whole life — a mid-turn transcript_path
// change (a later hook naming a different file) is not followed, and a file that is emptied and regrown past
// the armed offset between two polls, without changing inode, looks like plain appending.
// Upgrade path: re-read the current transcriptPaths value each poll and re-arm on a mismatch.
interface InterruptWatch {
  transcriptPath: string;
  offset: number;
  // dev:ino of the file the offset belongs to; null while the file does not exist yet.
  fileIdentity: string | null;
  // Raw bytes of a line still waiting for its newline (the CLI's write straddling a poll boundary), kept
  // undecoded so a multibyte character cut by the boundary is decoded whole once its line completes.
  pendingLineBytes: Buffer;
  timer: ReturnType<typeof setInterval>;
  timeout: ReturnType<typeof setTimeout>;
}

function readBytesFrom(path: string, start: number, byteCount: number): Buffer {
  const buffer = Buffer.alloc(byteCount);
  const fileDescriptor = openSync(path, 'r');
  try {
    const bytesRead = readSync(fileDescriptor, buffer, 0, buffer.length, start);
    return buffer.subarray(0, bytesRead);
  } finally {
    closeSync(fileDescriptor);
  }
}

function splitCompleteLines(pendingLineBytes: Buffer, appended: Buffer): { lines: string[]; remainder: Buffer } {
  const combined = Buffer.concat([pendingLineBytes, appended]);
  const lastNewline = combined.lastIndexOf(NEWLINE_BYTE);
  if (lastNewline === -1) return { lines: [], remainder: combined };
  const lines = combined.subarray(0, lastNewline).toString('utf8').split('\n');
  return { lines, remainder: combined.subarray(lastNewline + 1) };
}

function fileIdentityOf(stats: { dev: number; ino: number }): string {
  return `${stats.dev}:${stats.ino}`;
}

// Claude Code fires no Stop hook when Escape cancels a turn, but it does append this line to the
// session's own transcript JSONL (confirmed in T06h's real-CLI QA evidence) — the one place the daemon
// can see the turn actually ended.
// ponytail: matches the marker's exact literal text, so a real user turn typed through raw passthrough
// while a watch happens to be armed and containing this exact sentence would false-positive as an
// interrupt. Upgrade path: only trust a marker appended within a short window right after the ESC that
// armed the watch, or corroborate with a harness-native turn-end signal if one ever exists.
//
// Runs inside a setInterval callback with nothing above it to catch a throw, on a line the session's own
// (or a compromised) CLI process fully controls — it must return false for any shape it doesn't recognize,
// never throw, no matter how the JSON parses.
function isInterruptedTranscriptLine(line: string): boolean {
  const trimmedLine = line.trim();
  if (!trimmedLine) return false;
  let entry: unknown;
  try {
    entry = JSON.parse(trimmedLine);
  } catch {
    return false;
  }
  if (typeof entry !== 'object' || entry === null) return false;
  const record = entry as { type?: unknown; message?: unknown };
  if (record.type !== 'user') return false;
  const message = record.message;
  if (typeof message !== 'object' || message === null) return false;
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return false;
  return content.some((block) => {
    if (typeof block !== 'object' || block === null) return false;
    const textBlock = block as { type?: unknown; text?: unknown };
    return textBlock.type === 'text' && textBlock.text === INTERRUPTED_TRANSCRIPT_MARKER;
  });
}

// Walks up from `path` to the nearest ancestor that already exists on disk, returning that ancestor
// alongside the path segments below it that don't exist yet (outermost first). The first session ever run
// in a new directory reports a transcript_path whose whole per-directory project subfolder is still
// unborn — not just the file — so realpath-ing the immediate parent (which doesn't exist) would throw.
function nearestExistingAncestor(path: string): { existingAncestor: string; unbornSegments: string[] } {
  const unbornSegments: string[] = [];
  let current = path;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break; // reached the filesystem root; it always exists, so this never actually returns
    unbornSegments.unshift(basename(current));
    current = parent;
  }
  return { existingAncestor: current, unbornSegments };
}

// A session's own hook payload names its own transcript_path — a prompt-injected or hostile CLI could
// report any file there (e.g. /etc/hosts) and have the daemon start tailing it. Trust only a path that
// ends in .jsonl, is an absolute path with no ".."/"."/doubled-separator segments, and whose directory
// resolves, symlinks included, under the Claude projects directory the daemon's own environment implies.
// Neither the transcript file nor its per-directory project subfolder need exist yet: the CLI's own
// UserPromptSubmit hook can report transcript_path before it has created either, and realpath-ing a
// dirname that doesn't exist yet would reject a legitimate path just because it's early — so this walks up
// to the nearest existing ancestor and resolves the still-unborn segments against that ancestor's realpath
// instead. Never throws: a missing file, missing directory, or missing projects directory is just
// "untrusted".
const CLI_SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// JSON.stringify escapes ASCII controls but passes C1 controls (U+0080-U+009F, incl. the CSI U+009B) and the U+2028/U+2029 line separators through.
const LINE_BREAKING_CHARACTERS_JSON_LEAVES_RAW = /[\u0080-\u009f\u2028\u2029]/g;

function isTrustedTranscriptPath(path: string): boolean {
  if (!path.endsWith('.jsonl')) return false;
  if (!isAbsolute(path) || normalize(path) !== path) return false;
  try {
    const resolvedProjectsDir = realpathSync(claudeProjectsDir());
    const isUnderProjectsDir = (resolved: string) => resolved === resolvedProjectsDir || resolved.startsWith(resolvedProjectsDir + sep);
    // The leaf itself can already exist as a symlink (planted by a hostile CLI) pointing outside the
    // projects tree even though its containing directory resolves cleanly inside it — realpath-ing only
    // the directory would miss that. Once the leaf exists (lstat succeeds, even for a symlink whose
    // target is missing), resolve and trust the full path itself instead of just its directory.
    const leafExists = (() => {
      try {
        lstatSync(path);
        return true;
      } catch {
        return false;
      }
    })();
    if (leafExists) return isUnderProjectsDir(realpathSync(path));
    const { existingAncestor, unbornSegments } = nearestExistingAncestor(dirname(path));
    const resolvedAncestor = realpathSync(existingAncestor);
    const resolvedDir = unbornSegments.length === 0 ? resolvedAncestor : join(resolvedAncestor, ...unbornSegments);
    return isUnderProjectsDir(resolvedDir);
  } catch {
    return false;
  }
}

// ponytail: main.ts constructs exactly one SessionService per real daemon process — this module-level
// map (rather than an instance field) is what lets a freshly resumed handle outrank a stale pre-restart
// process's onExit even when a test briefly runs two instances over the same db to simulate the restart
// boundary (Review Focus #2). A multi-daemon future would need a durable, cross-process marker instead.
const activeHandleBySessionId = new Map<string, HarnessHandle>();

// One delivery at a time per session: ready -> typing -> typed -> submitted -> ready, or closing until exit.
// deferredRaw holds raw input (writeRaw) that arrived while the composer already held this message's body,
// so it can never land ahead of the Enter that submits it. It rides on the phase object itself: closing or
// relaunching replaces the phase wholesale, so a dead or replaced pty never receives it.
interface TypedPhase { name: 'typed'; messageId: string; handle: HarnessHandle; deferredRaw: string[] }
// The CLI may answer the submit Enter with its invisible-characters notice instead of sending. Nothing else is typed
// while the session is here, and the message is reported delivered only once the CLI accepted it (its turn started).
// 'watching': a body that may draw the notice was submitted, the notice has not shown yet.
// 'confirming': the notice showed; Enter is pressed after a settle delay, then again after each patience delay.
// 'clearing': the confirmations ran out with proof the composer still holds the paste; the first Escape of the pair
// that empties it was pressed.
// 'exhausted': the confirmations ran out without that proof; nothing is pressed, the queue stays gated until a turn
// starts or REVIEW_UNCONFIRMED_RELEASE_MS passes.
// The three flags are updated in place by the pty output (and raw input) read while the phase lasts.
interface ReviewingPhase {
  name: 'reviewing';
  messageId: string;
  handle: HarnessHandle;
  stage: 'watching' | 'confirming' | 'clearing' | 'exhausted';
  confirmations: number;
  isDeliveryRecorded: boolean;
  // Raw input typed meanwhile waits here, so it is never submitted together with the held message.
  deferredRaw: string[];
  // The notice was drawn again since the last confirmation Enter: the composer still holds the paste.
  isNoticeRedrawn: boolean;
  // The CLI drew its generating marker: it took the message.
  isGeneratingSeen: boolean;
  // A human Escape or Ctrl-C reached the pty: the composer is no longer the one the review knows.
  isHumanInterruptPassedThrough: boolean;
}
type DeliveryPhase =
  | { name: 'ready' }
  | { name: 'typing'; messageId: string; handle: HarnessHandle; deferredRaw: string[] }
  // ponytail: typed trusts the composer still holds the body and only ever adds the '\r' — if something
  // wiped the composer first, the empty submit is a no-op in the CLI and the message is counted delivered
  // but lost. Retyping would risk a doubled body, and Ctrl+U clears only one line of a multi-line body;
  // upgrade path is reading the composer back from the pty output before submitting.
  | TypedPhase
  | { name: 'submitted'; messageId: string }
  | ReviewingPhase
  | { name: 'closing' }
  | { name: 'relaunching' };

interface Delivery { phase: DeliveryPhase; timer?: ReturnType<typeof setTimeout>; failedAttempts: number }

const READY: DeliveryPhase = { name: 'ready' };

function waitForExit(handle: HarnessHandle): { exited: Promise<void>; stopWaiting: () => void } {
  let stopWaiting!: () => void;
  const exited = new Promise<void>((resolve) => {
    const unsubscribe = handle.onExit(() => { unsubscribe(); resolve(); });
    stopWaiting = unsubscribe;
  });
  return { exited, stopWaiting };
}

function heldForReviewError(): OpenFleetError {
  return new OpenFleetError('message_held_for_review', 'the message was not sent: the CLI held it for review because it contains invisible characters and never confirmed it.', { hint: 'resend the message without invisible characters (zero-width spaces, direction marks, byte order marks).' });
}

// What the pty drew, without its escape sequences.
const textDrawnBy = (rawOutput: string) => rawOutput.replace(TERMINAL_ESCAPE_SEQUENCES, '');
const countMatches = (pattern: RegExp, rawOutput: string) => textDrawnBy(rawOutput).match(pattern)?.length ?? 0;

const LOW_SURROGATE_RANGE = { min: 0xdc00, max: 0xdfff };

// Reads the code and message of any thrown value (null, a primitive, an object with throwing getters) without ever throwing.
function readThrownDetail(thrown: unknown): string {
  try {
    const { code, message } = Object(thrown) as { code?: unknown; message?: unknown };
    return `${code ?? ''} ${message ?? ''}`.trim();
  } catch {
    return 'unreadable error';
  }
}

function trimToTail(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  const start = text.length - maxLength;
  const startsMidSurrogatePair = text.charCodeAt(start) >= LOW_SURROGATE_RANGE.min && text.charCodeAt(start) <= LOW_SURROGATE_RANGE.max;
  return text.slice(startsMidSurrogatePair ? start + 1 : start);
}

const comparableName = (name: string): string => name.trim().toLowerCase();

/** Only a manager without a parent can be attended: a child, whatever it asks for, never is. */
function isCreatedAttended({ attended, role, parentId }: SessionSpec): boolean {
  const isParentlessManager = role === MANAGER_ROLE && parentId === undefined;
  return attended === true && isParentlessManager;
}

export class SessionService {
  private readonly runtime: SessionRuntime;
  private readonly repo: SessionRepository;
  private readonly projects: ProjectRepository;
  private readonly worktreeGcState: WorktreeGcStateRepository;
  private readonly handoffSeed: HandoffSeed;
  private readonly queue: MessageQueue;
  private readonly deliveryReconciler: DeliveryReconciler;
  private readonly handles = new Map<string, HarnessHandle>();
  private readonly outputBuffers = new Map<string, string>();
  private readonly resumeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly launchWatchdogs = new Map<string, ReturnType<typeof setTimeout>>();
  // Sessions whose start signal timed out and whose process is still being stopped: nothing they report brings them back.
  private readonly sessionsFailedToStart = new Set<string>();
  // The masked output tail of a session that never signalled its start; in memory only, so a daemon restart forgets it.
  private readonly startFailureDetails = new Map<string, string>();
  private readonly sessionsWithOutput = new Set<string>();
  private readonly binaryHealth: BinaryHealthCheck;
  private readonly deliveries = new Map<string, Delivery>();
  // What the human typed into the terminal prompt and has not sent, per live process: nothing is typed on top of it.
  private readonly humanDrafts = new Map<string, HumanDraftWatch>();
  // Message ids whose '\r' reached the pty but whose markDelivered has not succeeded yet.
  private readonly unrecordedDeliveries = new Map<string, string>();
  // Messages the CLI held for review and the daemon gave up on: a replay of the same message_id must not report them delivered.
  // ponytail: in memory only, so a daemon restart forgets them and a replay then reads the stored status. Ceiling: a sender
  // that replays across a restart is told "delivered"; upgrade path is a 'failed' status in message_queue.
  private readonly abandonedMessageIds = new Set<string>();
  // Sessions whose updateModel() could not relaunch immediately (a turn, a permission prompt, or an
  // in-flight delivery was in the way); advance() consumes this the next time the session is deliverable.
  private readonly pendingRelaunches = new Set<string>();
  // ponytail: sessions whose last submitted turn was never seen ending. Only a hook from the idle CLI clears
  // it, never TURN_START_TIMEOUT_MS, so a relaunch cannot kill a CLI that may be generating. Ceiling: with
  // every hook lost, a pending relaunch (and the queue behind it) waits for the next Stop.
  private readonly unfinishedTurns = new Set<string>();
  private readonly toolCompletions = new ToolCompletionLedger();
  private readonly relaunches = new Map<string, Promise<void>>();
  // Last transcript_path any hook reported for this session — the only way an ESC-armed watch below
  // knows which file to tail.
  private readonly transcriptPaths = new Map<string, string>();
  // Sessions between a /clear's SessionEnd and the end of its flush grace: a relaunch waits for the timer.
  private readonly clearsInFlight = new Map<string, ClearHold>();
  // When a SessionStart(clear) arrived with no hold running: its SessionEnd(clear) may still follow.
  private readonly clearStartedAt = new Map<string, number>();
  private readonly interruptWatches = new Map<string, InterruptWatch>();
  // Presence means "this launch has no recorded resolved model yet"; the value is the launch's start time
  // and whether its recording failure and its transcript name mismatch were already logged.
  private readonly pendingRecordings = new Map<string, { launchedAt: string; requestedModel: string | null; failureLogged: boolean; nameMismatchLogged: boolean; retryTimer?: ReturnType<typeof setTimeout> }>();
  // Sessions whose model was switched and whose relaunch has not happened yet: the resolved model the old
  // launch recorded stays visible until the relaunch really replaces the process.
  private readonly modelSwitchesAwaitingRelaunch = new Set<string>();
  // The relaunch clear wipes resolved_model even when the same alias is re-applied; this keeps that launch's id
  // for the drift comparison of the next recording. Absent when the switch changes the requested model.
  // ponytail: lost on a daemon restart between the relaunch and the recording; persist the last resolved id (a column) only if that gap matters.
  private readonly resolvedModelBeforeSameAliasRelaunch = new Map<string, { requestedModel: string | null; resolvedModel: string }>();
  // Set once closeAll() starts; refuses any new launch (create, reopen, resumeOne, a relaunch) so it can
  // never spawn a process outside closeAll's own snapshot and survive daemon shutdown.
  private shuttingDown = false;
  // Called when closeAll() starts, so every kill wait armed before it is then bounded by the shutdown budget; a wait unsubscribes when it ends.
  private readonly shutdownBeginListeners = new Set<() => void>();
  private readonly idsClosingForDaemonShutdown = new Set<string>();
  private readonly idsClosingOnRequest = new Set<string>(); // a user or a parent called close()
  private readonly reopensMeasuring = new Map<string, { count: number; deferredCloses: Array<() => void> }>(); // by session id
  // The one place a close records why it is not a plain user close; markClosed forgets it. The reason is read from here when the exit is known.
  private readonly closeCauses = new Map<string, CloseCause>();
  // Cancels the wait a SessionEnd close gives the CLI to exit on its own (shutdown, a user close, the exit itself).
  private readonly cancelSessionEndGraces = new Map<string, () => void>();
  private readonly launchedAtBySessionId = new Map<string, number>();
  private readonly lastExitBySessionId = new Map<string, LastProcessExit>();
  // Children their own parent asked to close, until the close lands: the parent already knows they ended.
  private readonly idsClosingByParent = new Set<string>();
  private readonly closeRequestListeners = new Set<(sessionId: string) => void>();
  private readonly agentMessageListeners = new Set<(message: AgentMessageSent) => void>();
  private readonly transcriptReleaseListeners = new Set<(sessionId: string) => void>();
  // The prompt the daemon handed each session at launch (a brief or a mission), for the process lifetime: a resume never replays it.
  private readonly seededPromptBySessionId = new Map<string, string>();

  constructor(private readonly deps: SessionServiceDeps) {
    this.runtime = new SessionRuntime(deps.bus);
    this.repo = new SessionRepository(deps.db);
    this.binaryHealth = deps.binaryHealth ?? new BinaryHealthCheck();
    this.projects = new ProjectRepository(deps.db);
    this.worktreeGcState = new WorktreeGcStateRepository(deps.db);
    this.handoffSeed = new HandoffSeed({ notes: new NoteRepository(deps.db), projects: this.projects, files: nodeHandoffFileReader });
    this.queue = new MessageQueue(deps.db);
    this.deliveryReconciler = new DeliveryReconciler(deps.db);
  }

  private assertBriefFitsFirstPrompt(brief: string | undefined): void {
    const isAboveMaximum = brief !== undefined && Buffer.byteLength(brief.trim(), 'utf8') > MAX_MISSION_BYTES;
    if (isAboveMaximum) throw new OpenFleetError('invalid_body', `the brief is above ${MAX_MISSION_BYTES} bytes, shorten it`);
  }

  private seededPromptWithHandoff({ projectId, handoffFile, seededPrompt }: SessionSpec): string | undefined {
    const isStartedFromHandoff = handoffFile !== undefined && projectId !== undefined;
    if (!isStartedFromHandoff) return seededPrompt;
    return this.handoffSeed.build({ projectId, file: handoffFile, seededPrompt });
  }

  /** Throws `disk_space_low` while the disk is under the free-space threshold; removing a worktree never asks. */
  async assertEnoughDiskSpace(context?: RefusalContext): Promise<void> {
    await this.deps.diskGuard?.assertEnoughDiskSpace(context);
  }

  async create(spec: SessionSpec, options?: CreateSessionOptions): Promise<Session> {
    this.assertNotShuttingDown();
    await this.assertEnoughDiskSpace();
    this.deps.ptyUsageWarning?.checkBeforeSpawn();
    const harness = this.harnessFor(spec.harness);
    const startDirectory = this.realDirectoryOf(spec.directory);
    const judgedDirectory = this.judgedDirectoryOf({ directory: startDirectory, role: spec.role, readDirectories: spec.readDirectories });
    this.throwIfRefused({ harness, directory: judgedDirectory });
    const binaryProbe = this.preflightBinary(harness);
    if (binaryProbe) await binaryProbe;
    // Synchronous from here to harness.start: the shutdown, the harness refusal, the caller's assertCanInsert and the insert all judge the same state.
    this.assertNotShuttingDown();
    this.throwIfRefused({ harness, directory: judgedDirectory });
    this.assertProjectExists(spec.projectId);
    this.assertBriefFitsFirstPrompt(spec.seededPrompt);
    const seededPrompt = this.seededPromptWithHandoff(spec);
    const id = newId();
    const hookToken = newToken();
    const mcpToken = newToken();
    const now = new Date().toISOString();
    const worktree = isLinkedWorktreeRoot(startDirectory) ? spec.directory : null;
    this.throwIfInsertRefused(options?.assertCanInsert);
    inTransaction(this.deps.db, 'insert_session', () => {
      this.assertWithinGlobalChildrenCap(spec);
      this.assertNameFree(spec);
      this.repo.insert({ id, name: spec.name, emoji: spec.emoji, directory: spec.directory, worktree, model: spec.model ?? null,
        parent_id: spec.parentId ?? null, role: spec.role ?? null, harness: spec.harness, state: 'starting', state_since: now, hook_token: hookToken, mcp_token: mcpToken,
        permission_mode: spec.permissionMode ?? null, branch: options?.branch ?? null, project_id: spec.projectId ?? null, effort: spec.effort ?? null, config_dir: spec.configDir ?? null, attended: isCreatedAttended(spec), read_directories: spec.readDirectories, created_at: now });
    });
    // Captured now so a later reopen can tell a directory that still resolves the same way apart from an
    // in-between symlink swap from one whose path never resolved to a real directory at all.
    if (existsSync(spec.directory)) this.repo.setDirectoryRealpath(id, startDirectory === spec.directory ? realpathSync.native(spec.directory) : startDirectory);
    this.warnIfPermissiveSettings(harness, spec.directory);
    if (seededPrompt?.trim()) this.seededPromptBySessionId.set(id, seededPrompt.trim());
    // The brief as typed, without the handoff block: a fresh reopen replays it verbatim. A manager's mission has its own table.
    const isManager = spec.role === MANAGER_ROLE;
    if (spec.seededPrompt?.trim() && !isManager) this.repo.setSeededPrompt(id, spec.seededPrompt.trim());
    this.startPendingRecording(id, spec.model);
    if (this.isLaunchWatched()) this.repo.setReadiness(id, { readiness: 'pending' });
    let handle: HarnessHandle;
    try {
      handle = harness.start({
        sessionId: id, directory: startDirectory, readDirectories: spec.readDirectories, model: spec.model, seededPrompt,
        hookUrl: `${this.deps.baseUrl}/hooks/${hookToken}`, mcpUrl: `${this.deps.baseUrl}/mcp`, mcpToken, displayName: `${spec.emoji} ${spec.name}`,
        permissionMode: spec.permissionMode, effort: spec.effort, configDir: spec.configDir,
      });
    } catch (err) {
      // The row above already exists: left alone, it would be a ghost forever — starting, no handle,
      // unclosable and unreopenable. Same treatment as resumeOne's own launch failure.
      this.logLaunchFailure(`create: session ${id} failed to launch`, err);
      this.markClosed(id, { reason: 'launch_failed', failure: err });
      throw err;
    }
    this.handles.set(id, handle);
    activeHandleBySessionId.set(id, handle);
    handle.onData((data) => {
      if (activeHandleBySessionId.get(id) !== handle) return;
      this.noteOutputReceived(id);
      this.appendOutput(id, data);
      this.deps.bus.emit({ type: 'session.output', sessionId: id, data });
    });
    this.watchProcessExit(id, handle);
    // Same safety net resumeOne arms: a harness that starts but never reports a single real hook (SessionStart
    // included) leaves this session starting forever otherwise. A first launch gets its own, longer timeout
    // (firstStartTimeoutMs) since a cold real CLI can sit waiting on an auth or trust prompt (AUD-06).
    this.armFirstStartTimeout(id, handle);
    this.armLaunchWatchdog(id, handle);
    const session = this.repo.get(id)!;
    this.deps.bus.emit({ type: 'session.created', session });
    return session;
  }

  /** The session carries `warnings` (never stored) when the project's post-create hook failed: the worktree and the session exist regardless. */
  async createInWorktree(spec: SessionSpec & { repoPath: string; branchName: string }): Promise<Session & { warnings?: WorktreeWarning[]; growthWarning?: WorktreeGrowthWarning }> {
    await this.assertEnoughDiskSpace();
    const repoPath = this.realDirectoryOf(spec.repoPath);
    this.assertHarnessAccepts({ harness: spec.harness, directory: repoPath });
    this.assertProjectExists(spec.projectId);
    await this.assertHarnessCanRunBeforeWorktree(spec.harness);
    const growthWarning = await this.judgeWorktreeGrowth({ projectId: spec.projectId, directory: repoPath });
    const project = spec.projectId === undefined ? undefined : this.projects.get(spec.projectId);
    const hook = postCreateHookOf(project);
    const overlay = overlayOf(project, this.deps.worktreesRoot);
    // Asked before the worktree exists, and again at the insert: creating the worktree awaits.
    this.assertNotShuttingDown();
    this.assertWithinGlobalChildrenCap(spec);
    this.assertNameFree(spec);
    const worktree = await createWorktreeWithHook({ repoPath, branchName: spec.branchName, worktreesRoot: this.deps.worktreesRoot, projectId: project?.id, env: this.deps.env, hook, overlay });
    this.worktreeGcState.forget(worktree.path);
    const session = await this.create({ ...spec, directory: worktree.path }, { branch: worktree.branch });
    return { ...session, ...(worktree.warnings && { warnings: worktree.warnings }), ...(growthWarning && { growthWarning }) };
  }

  // A CLI that cannot run is refused before the worktree and branch exist: the same request stays retryable.
  private async assertHarnessCanRunBeforeWorktree(harness: string): Promise<void> {
    try {
      this.harnessFor(harness).assertInstalled?.();
      await this.assertHarnessHealthy(harness);
    } catch (error) {
      if (error instanceof OpenFleetError) log('warn', 'worktree creation refused: the harness cannot run', undefined, { code: error.code, harness });
      throw error;
    }
  }

  /** Throws `worktree_growth_limit` for a project whose removal is on and whose repository keeps too many removable worktrees; returns the warning for any other project at the limit. */
  judgeWorktreeGrowth({ projectId, directory }: { projectId?: string; directory: string }): Promise<WorktreeGrowthWarning | undefined> {
    return this.deps.worktreeGrowth?.check({ projectId, directory }) ?? Promise.resolve(undefined);
  }

  /** Throws the refusal of the harness for a session judged on `directory`; asked before anything is written, probed or run. */
  assertHarnessAccepts({ harness: harnessId, directory }: { harness: string; directory: string }): void {
    this.throwIfRefused({ harness: this.harnessFor(harnessId), directory: this.realDirectoryOf(directory) });
  }

  private throwIfRefused({ harness, directory }: { harness: Harness; directory: string }): void {
    const refusal = harness.refusalOf?.({ directory });
    if (refusal) throw refusal;
  }

  /** The real path of a directory, or the path itself when it does not resolve. */
  private realDirectoryOf(directory: string): string {
    return existsSync(directory) ? realpathSync.native(directory) : directory;
  }

  /** The directory the harness judges: the repository an arbiter reads (it runs in a temporary workspace), otherwise the one the session runs in. */
  private judgedDirectoryOf({ directory, role, readDirectories }: { directory: string; role?: string; readDirectories?: readonly string[] }): string {
    const repositoryRead = role === ARBITER_ROLE ? readDirectories?.[0] : undefined;
    return repositoryRead === undefined ? directory : this.realDirectoryOf(repositoryRead);
  }

  /** The refusal of the harness for starting this stored session again, judged on the real path the launch uses, or undefined. */
  private refusalOfRestart({ session, launchDirectory }: { session: Session; launchDirectory: string }): OpenFleetError | undefined {
    const harness = this.findHarness(session.harness);
    if (harness === undefined) return undefined;
    const directory = this.judgedDirectoryOf({ directory: launchDirectory, role: session.role, readDirectories: this.repo.readDirectoriesOf(session.id) });
    return harness.refusalOf?.({ directory });
  }

  /** The stored read directories a launch of this session still carries: the ones that are still real directories, reached without a link. */
  private readDirectoriesToResumeOf(sessionId: string): { readDirectories?: string[] } {
    const stillReadable = stillReadableDirectories(this.repo.readDirectoriesOf(sessionId));
    return stillReadable.length > 0 ? { readDirectories: stillReadable } : {};
  }

  private findHarness(harnessId: string): Harness | undefined {
    try {
      return this.harnessFor(harnessId);
    } catch (error) {
      if (error instanceof UnknownHarnessError) return undefined;
      throw error;
    }
  }

  /** Refuses on any verdict other than undefined; a promise is a refusal, since nothing is awaited before the insert. */
  private throwIfInsertRefused(assertCanInsert: CreateSessionOptions['assertCanInsert']): void {
    const verdict = assertCanInsert?.();
    if (verdict === undefined) return;
    // A rejecting async guard must not surface as an unhandled rejection.
    void Promise.resolve(verdict).catch(() => {});
    throw new SessionInsertRefusedError();
  }

  /** Throws `children_cap` for a counted child (it has a parent and is not the arbiter) while GLOBAL_CHILDREN_CAP children count, whoever their parents are. */
  private assertWithinGlobalChildrenCap({ parentId, role }: Pick<SessionSpec, 'parentId' | 'role'>): void {
    const isCountedChild = parentId !== undefined && countsAgainstChildrenCap({ role, state: 'starting' });
    if (!isCountedChild) return;
    const countedChildren = this.list().filter((session) => session.parentId !== undefined && countsAgainstChildrenCap(session)).length;
    if (countedChildren < GLOBAL_CHILDREN_CAP) return;
    throw new OpenFleetError('children_cap', `global children cap reached (${countedChildren}/${GLOBAL_CHILDREN_CAP})`);
  }

  /** Throws `session_name_taken` when another open session of the same project (or of none) has the name; the arbiter neither takes nor is refused a name. */
  private assertNameFree({ name, projectId, role, renamedSessionId }: { name: string; projectId?: string; role?: string; renamedSessionId?: string }): void {
    if (role === ARBITER_ROLE) return;
    const wantedName = comparableName(name);
    const holder = this.repo.list().find((session) => {
      const isAnotherOpenSession = session.id !== renamedSessionId && session.state !== 'closed' && session.role !== ARBITER_ROLE;
      return isAnotherOpenSession && session.projectId === projectId && comparableName(session.name) === wantedName;
    });
    if (holder) throw new OpenFleetError('session_name_taken', `the name is taken by the open session ${holder.id}`);
  }

  private assertProjectExists(projectId: string | undefined): void {
    const isLinkedToProject = projectId !== undefined;
    if (isLinkedToProject && !this.projects.get(projectId)) throw new ProjectNotFoundError(projectId);
  }

  hasQueuedMessage(sessionId: string, body: string): boolean {
    return this.queue.hasQueued(sessionId, body);
  }

  // Rewrites a queued message that no delivery has touched yet; false once it is typed, submitted or gone.
  replaceQueuedMessageBody(input: { sessionId: string; messageId: string; body: string }): boolean {
    if (this.isMessageReachingSession(input)) return false;
    return this.queue.replaceQueuedBody(input.messageId, input.body);
  }

  // Removes a queued message that no delivery has touched yet; false once it is typed, submitted or gone.
  discardQueuedMessage(input: { sessionId: string; messageId: string }): boolean {
    if (this.isMessageReachingSession(input)) return false;
    return this.queue.discardQueued(input);
  }

  private isMessageReachingSession(input: { sessionId: string; messageId: string }): boolean {
    const { phase } = this.deliveryOf(input.sessionId);
    const isBeingDelivered = (phase.name === 'typing' || phase.name === 'typed' || phase.name === 'submitted' || phase.name === 'reviewing') && phase.messageId === input.messageId;
    const isSubmittedAwaitingRecord = this.unrecordedDeliveries.get(input.sessionId) === input.messageId;
    return isBeingDelivered || isSubmittedAwaitingRecord;
  }

  queuedMessageCount(sessionId: string): number {
    return this.queue.countPending(sessionId);
  }

  deliveredMessageCountSince(sessionId: string, since: string): number {
    return this.queue.countDeliveredSince(sessionId, since);
  }

  /** Types the messages that waited while delivery to the session was held. */
  resumeHeldDelivery(sessionId: string): void {
    this.guarded(sessionId, () => this.advance(sessionId));
  }

  // A messageId lets the caller retry a delivery attempt idempotently: resending the same id to the same
  // target returns the already-enqueued message's current status instead of enqueuing a second copy.
  // requireOpen runs first: a closed target is refused outright, before any envelope wrapping, idempotency
  // lookup, or enqueue — a dead session must never end up with something queued behind it (Task 12).
  sendMessage(input: { sessionId: string; body: string; fromSessionId?: string; messageId?: string }): { status: 'delivered' | 'queued'; messageId: string; heldFor?: HeldFor } {
    const session = this.requireOpen(input.sessionId);
    const messageId = input.messageId ?? newId();
    // Agent-to-agent messages (message_parent, send_session_message) always carry fromSessionId; a human
    // REST call and a manager's pulse never do, so its presence alone tells apart what needs the untrusted
    // envelope from what keeps its own shape (Task 6f).
    const body = input.fromSessionId
      ? wrapAgentMessage({ fromSessionId: input.fromSessionId, fromBranch: this.senderBranchOf(input.fromSessionId), messageId, body: input.body })
      : input.body;
    if (input.messageId) {
      const existing = this.queue.getById(input.messageId);
      if (existing) {
        // message_id carries no namespace of its own: it is only a safe idempotency key for a replay of
        // this exact send (same sender, same target, same resulting body). Anything else reusing it is a
        // collision, not a retry, and must fail loudly — never return a stranger's status, never drop the
        // new send on the floor.
        const isSameSend = existing.sessionId === session.id && existing.fromSessionId === input.fromSessionId && existing.body === body;
        if (isSameSend && this.abandonedMessageIds.has(existing.id)) throw heldForReviewError();
        if (isSameSend) return { status: existing.status, messageId: existing.id, ...this.heldForOf(session.id, existing.status) };
        throw new MessageIdAlreadyUsedError(input.messageId);
      }
    }
    const { fromSessionId } = input;
    const isSenderAtPendingLimit = fromSessionId !== undefined
      && this.queue.countPendingFromSender({ sessionId: session.id, fromSessionId }) >= MAX_PENDING_AGENT_MESSAGES_PER_SENDER;
    if (isSenderAtPendingLimit) throw new TooManyPendingMessagesError(session.id);
    const message = this.queue.enqueue({ id: messageId, sessionId: session.id, fromSessionId: input.fromSessionId, body });
    if (fromSessionId !== undefined) this.notifyAgentMessageSent({ fromSessionId, toSessionId: session.id });
    this.guarded(session.id, () => this.advance(session.id));
    const { phase } = this.deliveryOf(session.id);
    const isHandedToTerminal = phase.name === 'typing' && phase.messageId === message.id;
    if (isHandedToTerminal) return { status: 'delivered', messageId: message.id };
    this.deps.bus.emit({ type: 'message.queued', sessionId: session.id, messageId: message.id });
    return { status: 'queued', messageId: message.id, ...this.heldForOf(session.id, 'queued') };
  }

  /** Queues a daemon notice for the session: the notice is typed as written, with no agent message envelope, because the daemon is its author and every free text in it is a field. */
  sendNotice(input: { sessionId: string; notice: Notice; messageId?: string }): ReturnType<SessionService['sendMessage']> {
    return this.sendMessage({ sessionId: input.sessionId, body: input.notice, messageId: input.messageId });
  }

  /** Calls the listener for each new agent-to-agent message, never for the idempotent replay of one already queued. */
  onAgentMessageSent(listener: (message: AgentMessageSent) => void): () => void {
    this.agentMessageListeners.add(listener);
    return () => { this.agentMessageListeners.delete(listener); };
  }

  private notifyAgentMessageSent(message: AgentMessageSent): void {
    for (const listener of this.agentMessageListeners) {
      try {
        listener(message);
      } catch (error) {
        log('warn', `an agent message listener failed for ${message.fromSessionId} -> ${message.toSessionId}`, error);
      }
    }
  }

  private heldForOf(sessionId: string, status: 'delivered' | 'queued'): { heldFor?: HeldFor } {
    const isHeldByHumanDraft = status === 'queued' && this.hasUnsentHumanDraft(sessionId);
    return isHeldByHumanDraft ? { heldFor: 'human_draft' } : {};
  }

  // The draft belongs to one process: a replaced one starts with an empty prompt.
  private hasUnsentHumanDraft(sessionId: string): boolean {
    const watch = this.humanDrafts.get(sessionId);
    if (!watch) return false;
    const isOfLiveProcess = this.liveHandle(sessionId) === watch.handle;
    if (!isOfLiveProcess) this.forgetHumanDraft(sessionId);
    return isOfLiveProcess && watch.draft.isPresent;
  }

  private forgetHumanDraft(sessionId: string): void {
    clearTimeout(this.humanDrafts.get(sessionId)?.timer);
    this.humanDrafts.delete(sessionId);
  }

  // Reads the human's keys where they reach the pty. A draft still present is released after DRAFT_IDLE_EXPIRY_MS of silence;
  // a draft the keys just emptied lets the queue move on once the turn that Enter may have started has been seen.
  private observeHumanKeys(sessionId: string, handle: HarnessHandle, keys: string): void {
    const watch = this.humanDraftWatchOf(sessionId, handle);
    const wasPresent = watch.draft.isPresent;
    watch.draft.observe(keys, this.now());
    clearTimeout(watch.timer);
    const isPresent = watch.draft.isPresent;
    const isJustEmptied = wasPresent && !isPresent;
    if (!isPresent && !isJustEmptied) return;
    const onTimer = isPresent ? () => this.announceAbandonedDraft(sessionId) : () => this.guarded(sessionId, () => this.advance(sessionId));
    watch.timer = setTimeout(onTimer, isPresent ? DRAFT_IDLE_EXPIRY_MS : DRAFT_CLEARED_SETTLE_MS);
    watch.timer.unref();
  }

  // The messages stay queued behind the draft; the human learns they wait (never their body) and can discard or release them.
  private announceAbandonedDraft(sessionId: string): void {
    const heldMessages = this.heldMessagesOf(sessionId);
    const now = this.now();
    for (const message of heldMessages) {
      this.deps.bus.emit({ type: 'message.held', sessionId, messageId: message.messageId, ageMs: now - Date.parse(message.createdAt), heldFor: message.heldFor });
    }
  }

  heldMessagesOf(sessionId: string): HeldMessage[] {
    if (!this.hasUnsentHumanDraft(sessionId)) return [];
    return this.queue.listQueued(sessionId).map((message) => ({
      messageId: message.id, fromSessionId: message.fromSessionId, body: message.body, createdAt: message.createdAt, heldFor: 'human_draft' as const,
    }));
  }

  /** Drops a message held behind the human's draft. False when the message is not held for this session. */
  discardHeldMessage(sessionId: string, messageId: string): boolean {
    const isHeld = this.heldMessagesOf(sessionId).some((message) => message.messageId === messageId);
    return isHeld && this.queue.discardQueued({ sessionId, messageId });
  }

  /** Stops treating the prompt as holding a draft, so the held messages are typed behind whatever text it still holds. False when the message is not held for this session. */
  releaseHeldMessage(sessionId: string, messageId: string): boolean {
    const isHeld = this.heldMessagesOf(sessionId).some((message) => message.messageId === messageId);
    if (!isHeld) return false;
    this.forgetHumanDraft(sessionId);
    this.guarded(sessionId, () => this.advance(sessionId));
    return true;
  }

  private humanDraftWatchOf(sessionId: string, handle: HarnessHandle): HumanDraftWatch {
    const existing = this.humanDrafts.get(sessionId);
    if (existing?.handle === handle) return existing;
    this.forgetHumanDraft(sessionId);
    const watch: HumanDraftWatch = { handle, draft: new HumanDraft() };
    this.humanDrafts.set(sessionId, watch);
    return watch;
  }

  // ponytail: Session carries no branch field yet (only a worktree path), so the daemon has nothing to
  // read here and every envelope shows '?' — add a branch column once a session records the one it runs
  // on, rather than shelling out to git for it.
  private senderBranchOf(_fromSessionId: string): string | undefined {
    return undefined;
  }

  // ponytail: a relaunch costs a CLI restart (~2s) and drops the TUI's in-memory state that never made it
  // into the transcript; acceptable because the transcript carries the conversation. Upgrade path: drive
  // this through a session-scoped model switch if Claude Code ever offers one, instead of a full restart.
  updateModel(sessionId: string, model: string): { status: 'relaunching' | 'deferred' } {
    this.assertNotShuttingDown();
    const session = this.requireOpen(sessionId);
    this.repo.setModel(sessionId, model);
    this.modelSwitchesAwaitingRelaunch.add(sessionId);
    this.deps.bus.emit({ type: 'session.model_changed', sessionId, model });
    return this.relaunchOrDefer(sessionId, session.state);
  }

  // A closed session has no process to relaunch: its next launch takes the model. A live one goes through updateModel.
  changeModel(sessionId: string, model: string): void {
    const session = this.require(sessionId);
    const isLive = session.state !== 'closed';
    if (isLive) {
      this.updateModel(sessionId, model);
      return;
    }
    this.repo.setModel(sessionId, model);
    this.deps.bus.emit({ type: 'session.model_changed', sessionId, model });
    const updated = this.repo.get(sessionId)!;
    const isShownResolvedModelChanged = updated.resolvedModel !== session.resolvedModel;
    if (isShownResolvedModelChanged) this.deps.bus.emit({ type: 'session.updated', session: updated });
  }

  // Same relaunch machinery as updateModel: the mode is only picked up on the next --resume launch
  // (resolveResumePermissionMode), never typed into the terminal, so a busy session defers it instead.
  updatePermissionMode(sessionId: string, mode: PermissionMode): { status: 'relaunching' | 'deferred' } {
    this.assertNotShuttingDown();
    const session = this.requireOpen(sessionId);
    this.repo.setPermissionMode(sessionId, mode);
    this.deps.bus.emit({ type: 'session.permission_mode_changed', sessionId, mode });
    return this.relaunchOrDefer(sessionId, session.state);
  }

  private requireOpen(sessionId: string): Session {
    const session = this.require(sessionId);
    if (session.state === 'closed') throw new SessionClosedError(sessionId);
    return session;
  }

  // ponytail: a permission-mode change arriving while a model-change relaunch for the same session is
  // already in flight defers behind pendingRelaunches and then fires its own extra relaunch once the first
  // one lands, even though the first relaunch already picked up both the new model and the new mode — one
  // redundant restart with already-correct settings. Upgrade path: collapse a pending relaunch request into
  // one already in flight instead of always queuing a second one.
  private relaunchOrDefer(sessionId: string, state: Session['state']): { status: 'relaunching' | 'deferred' } {
    const isIdleConfirmed = canDeliverNow(state) && this.deliveryOf(sessionId).phase.name === 'ready' && !this.unfinishedTurns.has(sessionId) && !this.clearsInFlight.has(sessionId);
    if (!isIdleConfirmed) {
      this.pendingRelaunches.add(sessionId);
      return { status: 'deferred' };
    }
    this.startRelaunch(sessionId);
    return { status: 'relaunching' };
  }

  // Renaming only changes the label — allowed on a closed session too, since it does not touch the process.
  rename(sessionId: string, patch: { name?: string; emoji?: string }): Session {
    const current = this.require(sessionId);
    inTransaction(this.deps.db, 'rename_session', () => {
      const takesAnotherName = patch.name !== undefined && comparableName(patch.name) !== comparableName(current.name);
      const isTakingNameWhileOpen = takesAnotherName && current.state !== 'closed';
      if (isTakingNameWhileOpen) this.assertNameFree({ name: patch.name!, projectId: current.projectId, role: current.role, renamedSessionId: sessionId });
      this.repo.setNameAndEmoji(sessionId, patch);
    });
    const session = this.repo.get(sessionId)!;
    this.deps.bus.emit({ type: 'session.updated', session });
    return session;
  }

  // Resumes a closed session through the same --resume path a daemon restart uses (resumeOne): fresh
  // tokens, same model, same directory. Refuses a session that is not closed, whose directory has since
  // been removed (e.g. its worktree was cleaned up) rather than launching into a missing cwd, whose
  // directory now resolves somewhere else than it did when the session was created, or whose harness fails
  // to launch — the last leaves the session closed rather than reporting a fake success.
  // `fresh` starts a new conversation instead of resuming the stored one: seeded with the whole mission for a manager, with the
  // brief the session was created with for any other, and with no prompt when none is stored. Its stale pulse lines are dropped.
  // `assertStillWanted` runs once the disk is measured, in the same synchronous block as the launch: it throws to call the reopen off.
  async reopen(sessionId: string, { mode = 'resume', assertStillWanted }: ReopenOptions = {}): Promise<Session> {
    this.assertNotShuttingDown();
    const measuring = this.reopensMeasuring.get(sessionId) ?? { count: 0, deferredCloses: [] };
    measuring.count++;
    this.reopensMeasuring.set(sessionId, measuring);
    try {
      await this.assertEnoughDiskSpace();
      this.assertNotShuttingDown();
      assertStillWanted?.();
      return this.launchReopen({ sessionId, mode });
    } finally {
      this.runDeferredCloses(sessionId);
    }
  }

  // A close asked while reopens measure the disk runs once the last of them is over, in the same synchronous block as its launch.
  private runDeferredCloses(sessionId: string): void {
    const measuring = this.reopensMeasuring.get(sessionId)!;
    measuring.count--;
    if (measuring.count > 0) return;
    this.reopensMeasuring.delete(sessionId);
    measuring.deferredCloses.forEach((close) => close());
  }

  private launchReopen({ sessionId, mode }: { sessionId: string; mode: ReopenMode }): Session {
    const session = this.require(sessionId);
    if (session.state !== 'closed') throw new SessionReopenError('not_closed', `session ${sessionId} is not closed`);
    const isFresh = mode === 'fresh';
    if (isFresh && session.role === MANAGER_ROLE) this.assertMissionSeedable(session);
    this.assertDirectoryLaunchable(session);
    const refusal = this.refusalOfRestart({ session, launchDirectory: this.realDirectoryOf(session.directory) });
    if (refusal) throw refusal; // before any state change: the closure of the session stays as it was
    // Consumed with the 'starting' transition, like a boot resume: a failed launch then closes the row afresh and no boot retries it.
    const isClosedByShutdown = this.repo.wasClosedByDaemonShutdown(sessionId);
    const reopenedAt = new Date().toISOString();
    const reopenEventId = isClosedByShutdown ? this.repo.reopenFromShutdownClose(sessionId, reopenedAt) : this.repo.recordReopen(sessionId, reopenedAt);
    let outcome: ReturnType<SessionService['resumeOne']>;
    try {
      outcome = this.resumeOne(session, { isConversationFresh: isFresh });
    } catch (err) {
      this.undoThrownReopen({ sessionId, reopenEventId, failure: err });
      throw err;
    }
    if (!outcome.launched) {
      this.removeReopenRecord({ sessionId, reopenEventId });
      if (isNamedLaunchFailure(outcome.failure)) throw outcome.failure;
      const launchFailure = new SessionReopenError('launch_failed', `session ${sessionId} failed to relaunch: ${outcome.reason}`);
      carryLoggedRef(outcome.failure, launchFailure);
      throw launchFailure;
    }
    if (isFresh) this.queue.discardQueuedDaemonLines(sessionId);
    this.deps.bus.emit({ type: 'session.reopened', sessionId });
    return this.repo.get(sessionId)!;
  }

  private assertMissionSeedable(session: Session): void {
    const mission = this.deps.missionOf?.(session.id)?.trim();
    if (!mission) throw new SessionReopenError('mission_missing', `manager ${session.id} has no mission to start from`);
    const isAboveMaximum = Buffer.byteLength(mission, 'utf8') > MAX_MISSION_BYTES;
    if (isAboveMaximum) throw new SessionReopenError('mission_too_large', `the mission of manager ${session.id} is above ${MAX_MISSION_BYTES} bytes`);
  }

  // Every launch of a closed or interrupted row (reopen and boot resume) passes this: the directory exists, still
  // resolves where it did at creation, and is readable.
  private assertDirectoryLaunchable(session: Session): void {
    if (!existsSync(session.directory)) throw new SessionReopenError('directory_missing', `session ${session.id} directory no longer exists: ${session.directory}`);
    this.assertDirectoryUnchanged(session);
    this.assertDirectoryAccessible(session);
  }

  // A reopen that throws leaves no agent running, no reopen record and no row waiting in 'starting'.
  private undoThrownReopen({ sessionId, reopenEventId, failure }: { sessionId: string; reopenEventId: number; failure: unknown }): void {
    this.killAbandonedLaunch(sessionId);
    this.removeReopenRecord({ sessionId, reopenEventId });
    try {
      this.markClosed(sessionId, { reason: 'launch_failed', failure }); // a row that is still closed keeps its closure
    } catch (err) {
      log('error', `reopen: session ${sessionId} could not be closed after a failed reopen`, err);
    }
  }

  // The handle is forgotten before the kill, so its exit closes nothing.
  private killAbandonedLaunch(sessionId: string): void {
    const handle = this.handles.get(sessionId);
    if (!handle) return;
    this.clearResumeTimer(sessionId);
    this.dropPendingRecording(sessionId);
    this.handles.delete(sessionId);
    activeHandleBySessionId.delete(sessionId);
    this.killWithEscalation({ handle, escalateAfterMs: DEFAULT_CLOSE_ESCALATE_MS, sessionId })
      .catch((err) => log('error', `reopen: session ${sessionId} could not kill its process after a failed reopen`, err));
  }

  // The child stays closed with its old closed_at after a failed launch, so the reopen it announced must not stay.
  private removeReopenRecord(input: { sessionId: string; reopenEventId: number }): void {
    try {
      this.repo.removeReopen(input.reopenEventId);
    } catch (err) {
      log('warn', `reopen: the reopen record ${input.reopenEventId} of session ${input.sessionId} could not be removed after a failed launch`, err);
    }
  }

  // A directory that resolved somewhere at creation and resolves somewhere else now had a path segment
  // swapped for a symlink while the session sat closed; a session created before this check existed (or
  // whose directory didn't exist yet at creation) has no recorded realpath, so the fallback at least
  // refuses a directory that is itself a symlink rather than a real one.
  private assertDirectoryUnchanged(session: Session): void {
    const currentRealpath = realpathSync.native(session.directory);
    const realpathAtCreation = this.repo.directoryRealpath(session.id);
    const isTrustworthy = realpathAtCreation ? currentRealpath === realpathAtCreation : lstatSync(session.directory).isDirectory();
    if (!isTrustworthy) throw new SessionReopenError('directory_changed', `session ${session.id} directory changed since it closed: ${session.directory}`);
  }

  // Catches a directory the harness could never actually launch into (e.g. chmod 000) before anything is
  // launched or announced, rather than reporting a fake 200 "starting" and a session.reopened event that
  // the CLI then contradicts ~2s later by dying and closing the session (Task 12b QA).
  // ponytail: no grace window for a launch that dies moments after this check passes (a permission race, a
  // mid-launch unmount) — this pre-check only covers a directory already unreadable at reopen time. Upgrade
  // path: have the launch itself emit a launch-failed event when the harness process exits within N seconds
  // of starting, instead of delaying every reopen reply to wait and see.
  private assertDirectoryAccessible(session: Session): void {
    try {
      accessSync(session.directory, constants.R_OK | constants.X_OK);
    } catch {
      throw new SessionReopenError('directory_unreadable', `session ${session.id} directory is not readable: ${session.directory}`);
    }
  }

  private assertNotShuttingDown(): void {
    if (this.shuttingDown) throw new DaemonShuttingDownError();
  }

  // Closes the running process without telling the user the session is closed, then resumes it under the
  // model already written to the DB by updateModel — the same --resume/--model/fresh-tokens path a daemon
  // restart uses (Amendments A2/A3), never a typed '/model' (Amendment A4).
  private startRelaunch(sessionId: string): void {
    this.assertNotShuttingDown();
    this.pendingRelaunches.delete(sessionId);
    this.enter(sessionId, { name: 'relaunching' });
    const relaunch = this.performRelaunch(sessionId)
      .catch((err) => log('error', `relaunch: session ${sessionId} could not be closed after a failed relaunch`, err))
      .finally(() => this.relaunches.delete(sessionId));
    this.relaunches.set(sessionId, relaunch);
  }

  private async performRelaunch(sessionId: string): Promise<void> {
    try {
      const hasOldProcessExited = await this.retireForRelaunch(sessionId);
      const session = this.repo.get(sessionId);
      if (!session || session.state === 'closed') return; // closed by something else while the relaunch was in flight
      const isCloseRequested = this.deliveryOf(sessionId).phase.name === 'closing';
      if (isCloseRequested) {
        this.markClosed(sessionId, { reason: this.reasonOfRequestedClose(sessionId) });
        return;
      }
      // A second process resuming the same conversation next to a survivor would double the session: it is closed instead.
      if (!hasOldProcessExited) {
        this.markClosed(sessionId, { reason: 'launch_failed' });
        return;
      }
      if (this.modelSwitchesAwaitingRelaunch.delete(sessionId)) {
        this.rememberResolvedModelOfSameAlias(session);
        this.repo.clearResolvedModel(sessionId);
        this.deps.bus.emit({ type: 'session.updated', session: this.repo.get(sessionId)! });
      }
      const outcome = this.resumeOne(this.repo.get(sessionId)!);
      // A failed launch already marked the session closed (and stopped its delivery) inside resumeOne:
      // entering READY here would resurrect a delivery record for a session that is no longer open.
      if (outcome.launched) this.enter(sessionId, READY);
    } catch (err) {
      log('error', `relaunch: session ${sessionId} failed to relaunch after a model change`, err);
      await this.failResume(sessionId);
    }
  }

  // Revokes the old tokens first so the dying process's late hooks and MCP calls reach no session, then
  // forgets its handle before killing it: its exit must not trip markClosed, and nothing may kill it twice.
  // Resolves false when the old process outlived the force kill: it may still be running.
  private async retireForRelaunch(sessionId: string): Promise<boolean> {
    this.disarmInterruptWatch(sessionId);
    // Any approval still gating this session belonged to the process about to die: ApprovalService
    // listens for this to expire it and answer its waiting hook, rather than leave it pending forever
    // behind a relaunch it can never come back from (AUD-07).
    this.deps.bus.emit({ type: 'session.relaunching', sessionId });
    this.repo.setTokens(sessionId, newToken(), newToken());
    const handle = this.handles.get(sessionId);
    this.handles.delete(sessionId);
    activeHandleBySessionId.delete(sessionId);
    const hasExited = handle ? await this.killWithEscalation({ handle, escalateAfterMs: DEFAULT_CLOSE_ESCALATE_MS, sessionId }) : true;
    // Released after the wait for the old process, which catches what it writes while dying; its revoked tokens keep any hook from renaming the path meanwhile.
    this.releaseTranscript(sessionId);
    return hasExited;
  }

  applyInput(sessionId: string, input: SessionInput): void {
    const session = this.require(sessionId);
    const isIgnoredAfterFailedStart = this.sessionsFailedToStart.has(sessionId) && input.kind !== 'harness_exit';
    if (isIgnoredAfterFailedStart) return;
    const isProgressHook = input.kind === 'hook' && input.event.hook_event_name !== 'Notification';
    if (isProgressHook && session.state !== 'closed') this.runtime.observeHook(sessionId);
    // The outgoing conversation's SessionEnd carries its old transcript; the SessionStart that follows names the new one.
    const endsOutgoingConversation = input.kind === 'hook' && isClear(input.event);
    if (endsOutgoingConversation) {
      if (this.consumeClearStartedJustBefore(sessionId)) this.holdRelaunchesFor(sessionId, this.deps.clearFlushGraceMs ?? DEFAULT_CLEAR_FLUSH_GRACE_MS, { isFlushGrace: true });
      else this.holdRelaunchesFor(sessionId, this.deps.clearInFlightTimeoutMs ?? DEFAULT_CLEAR_IN_FLIGHT_TIMEOUT_MS);
      return;
    }
    if (input.kind === 'hook' && input.event.transcript_path && isTrustedTranscriptPath(input.event.transcript_path)) {
      const startsAConversation = input.event.hook_event_name === 'SessionStart';
      if (startsAConversation) this.releaseReplacedTranscript(sessionId, input.event.transcript_path);
      this.transcriptPaths.set(sessionId, input.event.transcript_path);
    }
    if (input.kind === 'hook' && input.event.hook_event_name === 'SessionStart') {
      this.adoptCliSessionId(sessionId, input.event.session_id);
      const hold = this.clearsInFlight.get(sessionId);
      const isWaitingForTheNewConversation = hold?.isFlushGrace === false;
      const startsBeforeTheSessionEndOfItsClear = hold === undefined && startsClearedConversation(input.event);
      if (startsBeforeTheSessionEndOfItsClear) this.clearStartedAt.set(sessionId, Date.now());
      if (isWaitingForTheNewConversation) this.holdRelaunchesFor(sessionId, this.deps.clearFlushGraceMs ?? DEFAULT_CLEAR_FLUSH_GRACE_MS, { isFlushGrace: true });
    }
    if (input.kind === 'hook' && input.event.hook_event_name === 'UserPromptSubmit') {
      this.repo.setCurrentConversationPrompted(sessionId, true);
      this.recordPromptDigest(sessionId, input.event);
    }
    this.recordResolvedModelIfPending(sessionId);
    // Judged before the same-state early return below: a tool run rarely changes the session state.
    this.emitNotificationTrigger(this.toolCompletions.judge(sessionId, input));
    // A new prompt means the previous turn is over from the user's side even when 'generating' ->
    // 'generating' is a no-op transition below (the CLI hadn't reported the previous turn's end yet): an
    // interrupt watch still armed for that turn must not survive to misjudge this one.
    // ponytail: a stray/duplicated UserPromptSubmit hook for the SAME turn disarms a genuine pending
    // ESC the same way a real new turn would (applyInput cannot tell the two apart), so that ESC is
    // dropped until idle_prompt or the next Stop. Upgrade path: compare the hook's user_prompt (or the
    // transcript's user entries) against the armed watch's turn before disarming.
    if (input.kind === 'hook' && input.event.hook_event_name === 'UserPromptSubmit') {
      this.disarmInterruptWatch(sessionId);
      // The human's own prompt just left the prompt line; a turn the daemon's delivery started says nothing about what the human typed since.
      const isTurnOfHumanPrompt = this.deliveryOf(sessionId).phase.name === 'ready';
      if (isTurnOfHumanPrompt) this.forgetHumanDraft(sessionId);
    }
    const endsUnfinishedTurn = provesTurnEnded(input) && this.unfinishedTurns.has(sessionId);
    if (endsUnfinishedTurn) this.unfinishedTurns.delete(sessionId);
    const state = nextState(session.state, input);
    if (state === session.state) {
      // A queued /clear never reports a turn start: its SessionStart is the only proof it was processed.
      const startsClearedConversationWhileClearSubmitted = input.kind === 'hook' && startsClearedConversation(input.event) && this.isAwaitingQueuedClear(sessionId);
      if (startsClearedConversationWhileClearSubmitted) this.enter(sessionId, READY);
      // The turn's start was never reported, but its end still releases a relaunch held behind it.
      if (startsClearedConversationWhileClearSubmitted || endsUnfinishedTurn) this.guarded(sessionId, () => this.advance(sessionId));
      // The recorded state is already idle because the turn's start was never reported: its Stop still finishes the agent, once.
      if (endsUnfinishedTurn) this.emitNotificationTrigger(agentFinishedBy({ sessionId, input, to: state }));
      return;
    }
    // Only a real state transition proves the (resumed) process is alive; an unrecognized Notification
    // that leaves the session in 'starting' must not cancel the safety net that would otherwise close it.
    this.clearResumeTimer(sessionId);
    // Any real transition away from 'generating' (Stop, a permission prompt, the idle_prompt self-heal,
    // the session closing) makes an armed interrupt watch moot — never let a late-firing one override it.
    this.disarmInterruptWatch(sessionId);
    // A reviewed message is only proven taken by a turn start (UserPromptSubmit lands in generating): any other transition
    // (input asked, a late Stop, the session ending) says nothing about a composer that still holds it, and leaves the review as it is.
    const { phase: deliveryPhase } = this.deliveryOf(sessionId);
    const isTurnStart = state === 'generating' || state === 'waiting_permission';
    if (deliveryPhase.name === 'reviewing') {
      if (isTurnStart) this.acceptReviewedMessage(sessionId, deliveryPhase);
    } else if (this.isAwaitingTurnStart(sessionId)) this.enter(sessionId, READY); // any real transition proves the submitted turn started
    if (state === 'closed') {
      // harness_exit means the process already died — markClosed only records it. Any other path to
      // closed (SessionEnd, etc.) is not proof the process actually exited, so it must go through the
      // real close() (kill, await exit, escalate to SIGKILL) or the PTY is orphaned.
      if (input.kind === 'harness_exit') this.markClosed(sessionId, { reason: this.reasonOfProcessExit(sessionId, undefined) });
      else void this.close(sessionId, { cause: 'session_end' });
      return;
    }
    const since = new Date().toISOString();
    this.repo.setState(sessionId, state, since);
    this.deps.bus.emit({ type: 'session.state', sessionId, state, stateSince: since });
    this.emitNotificationTrigger(notificationTriggerOf({ sessionId, input, to: state, at: since }));
    this.guarded(sessionId, () => this.advance(sessionId));
  }

  private releaseReplacedTranscript(sessionId: string, nextPath: string): void {
    const previousPath = this.transcriptPaths.get(sessionId);
    const leavesAnotherTranscript = previousPath !== undefined && previousPath !== nextPath;
    if (leavesAnotherTranscript) this.releaseTranscript(sessionId);
  }

  // Listeners run while the path is still the session's, under the CLI id that names it.
  private releaseTranscript(sessionId: string): void {
    this.transcriptReleaseListeners.forEach((listener) => listener(sessionId));
    this.transcriptPaths.delete(sessionId);
  }

  private emitNotificationTrigger(trigger: NotificationTrigger | undefined): void {
    if (trigger) this.deps.bus.emit({ type: 'notification.trigger', ...trigger });
  }

  private watchProcessExit(sessionId: string, handle: HarnessHandle): void {
    this.runtime.observeLaunch(sessionId, handle);
    this.launchedAtBySessionId.set(sessionId, this.now());
    handle.onExit((exitCode, { wasConversationNotFound }) => {
      if (activeHandleBySessionId.get(sessionId) !== handle) return; // a stale process we already replaced
      const launchedAt = this.launchedAtBySessionId.get(sessionId);
      this.lastExitBySessionId.set(sessionId, {
        lifetimeMs: launchedAt === undefined ? 0 : this.now() - launchedAt,
        outputBytes: this.runtime.outputBytesOfLastEndedLaunch(sessionId) ?? 0,
      });
      const reasonOfExit = this.reasonOfProcessExit(sessionId, exitCode);
      const isRefusedResume = wasConversationNotFound && reasonOfExit === 'harness_exit';
      this.markClosed(sessionId, { exitCode, reason: isRefusedResume ? 'conversation_not_found' : reasonOfExit });
    });
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private isAwaitingTurnStart(sessionId: string): boolean {
    return this.deliveryOf(sessionId).phase.name === 'submitted';
  }

  private isAwaitingQueuedClear(sessionId: string): boolean {
    const { phase } = this.deliveryOf(sessionId);
    if (phase.name !== 'submitted') return false;
    return this.queue.getById(phase.messageId)?.body.trim() === '/clear';
  }

  // A SessionStart(clear) that came before its SessionEnd(clear) is remembered for the length of a clear in flight.
  private consumeClearStartedJustBefore(sessionId: string): boolean {
    const startedAt = this.clearStartedAt.get(sessionId);
    this.clearStartedAt.delete(sessionId);
    const timeoutMs = this.deps.clearInFlightTimeoutMs ?? DEFAULT_CLEAR_IN_FLIGHT_TIMEOUT_MS;
    return startedAt !== undefined && Date.now() - startedAt <= timeoutMs;
  }

  private holdRelaunchesFor(sessionId: string, holdMs: number, options: { isFlushGrace: boolean } = { isFlushGrace: false }): void {
    this.releaseClearHold(sessionId);
    let end!: () => void;
    const ended = new Promise<void>((resolve) => { end = resolve; });
    const timer = setTimeout(() => {
      this.clearsInFlight.delete(sessionId);
      end();
      this.guarded(sessionId, () => this.advance(sessionId));
    }, holdMs);
    timer.unref();
    this.clearsInFlight.set(sessionId, { timer, isFlushGrace: options.isFlushGrace, ended, end });
  }

  private releaseClearHold(sessionId: string): void {
    const hold = this.clearsInFlight.get(sessionId);
    if (!hold) return;
    clearTimeout(hold.timer);
    this.clearsInFlight.delete(sessionId);
    hold.end();
  }

  // The CLI writes the new conversation's lines a moment after a /clear; a process killed inside that window leaves
  // a title-only stub the CLI refuses to resume. The wait is the flush grace itself, so it is bounded by it.
  private clearFlushOf(sessionId: string): Promise<void> | undefined {
    const hold = this.clearsInFlight.get(sessionId);
    return hold?.isFlushGrace ? hold.ended : undefined;
  }

  // The conversation the CLI process of this session is in: the launch id until a SessionStart reports another
  // one (a /clear starts a new CLI session inside the same process). The id outlives the process, so a relaunch
  // resumes it.
  private currentCliSessionIdOf(sessionId: string): string {
    return this.repo.cliSessionId(sessionId) ?? sessionId;
  }

  // A CLI session id that is another session's launch id or current id, open or closed, never becomes this session's:
  // otherwise one session's hook could adopt a neighbour's identity and then read its transcript. Ids a session
  // left behind stay reserved to it, also across a daemon restart.
  private adoptCliSessionId(sessionId: string, reportedCliSessionId: string): void {
    if (!CLI_SESSION_ID_PATTERN.test(reportedCliSessionId)) return;
    const cliSessionId = reportedCliSessionId.toLowerCase();
    if (this.repo.isCliSessionIdOfAnotherSession(sessionId, cliSessionId)) return;
    const opensAnotherConversation = cliSessionId !== this.currentCliSessionIdOf(sessionId);
    this.repo.setCliSessionId(sessionId, cliSessionId);
    if (opensAnotherConversation) this.repo.setCurrentConversationPrompted(sessionId, false);
  }

  private isTranscriptOfSession(sessionId: string, path: string): boolean {
    return basename(path).toLowerCase() === `${this.currentCliSessionIdOf(sessionId)}.jsonl`;
  }

  private warnOnceWhenTranscriptNameIsForeign(sessionId: string, path: string, pending: { nameMismatchLogged: boolean }): void {
    if (pending.nameMismatchLogged) return;
    pending.nameMismatchLogged = true;
    const expectedName = `${this.currentCliSessionIdOf(sessionId)}.jsonl`;
    log('warn', `resolved model: transcript name does not match the session's CLI id: session ${sessionId}, expected ${expectedName}, got ${JSON.stringify(basename(path).replace(LINE_BREAKING_CHARACTERS_JSON_LEAVES_RAW, ''))}`);
  }

  // One attempt per hook until the launch's resolution is found, plus one retry a moment after a hook whose
  // attempt found no assistant line: the CLI flushes its answer to the transcript shortly after it fires Stop.
  private recordResolvedModelIfPending(sessionId: string): void {
    const foundNoAssistantLineYet = this.attemptRecording(sessionId) === 'found-no-assistant-line';
    if (foundNoAssistantLineYet) this.scheduleRecordingRetry(sessionId);
  }

  private scheduleRecordingRetry(sessionId: string): void {
    const pending = this.pendingRecordings.get(sessionId);
    if (pending === undefined || pending.retryTimer !== undefined) return;
    pending.retryTimer = setTimeout(() => {
      pending.retryTimer = undefined;
      this.attemptRecording(sessionId);
    }, RECORDING_RETRY_DELAY_MS);
    pending.retryTimer.unref();
  }

  private startPendingRecording(sessionId: string, requestedModel: string | undefined): void {
    this.dropPendingRecording(sessionId);
    this.pendingRecordings.set(sessionId, { launchedAt: new Date().toISOString(), requestedModel: requestedModel ?? null, failureLogged: false, nameMismatchLogged: false });
  }

  private dropPendingRecording(sessionId: string): void {
    clearTimeout(this.pendingRecordings.get(sessionId)?.retryTimer);
    this.pendingRecordings.delete(sessionId);
  }

  private hideResolvedModelUntilThisLaunchAnswers(sessionId: string): void {
    const isResolvedModelShown = this.repo.get(sessionId)!.resolvedModel !== undefined;
    this.repo.markLaunchedWithoutAnswer(sessionId);
    if (isResolvedModelShown) this.deps.bus.emit({ type: 'session.updated', session: this.repo.get(sessionId)! });
  }

  // The clear that follows a model switch wipes the row even when the alias is unchanged: the id resolved under that
  // same alias is kept for the drift comparison of the next recording. An id resolved under another alias is not.
  private rememberResolvedModelOfSameAlias(session: Session): void {
    const requestedModel = session.model ?? null;
    if (this.resolvedModelBeforeSameAliasRelaunch.get(session.id)?.requestedModel !== requestedModel) this.resolvedModelBeforeSameAliasRelaunch.delete(session.id);
    const resolvedUnderSameAlias = this.repo.resolvedModelUnderAlias({ id: session.id, requestedModel });
    if (resolvedUnderSameAlias === undefined) return;
    this.resolvedModelBeforeSameAliasRelaunch.set(session.id, { requestedModel, resolvedModel: resolvedUnderSameAlias });
  }

  // The session's own earlier id, resolved under the alias of this launch, wins over another session's: a relaunch is compared with itself first.
  private findDrift(sessionId: string, resolvedModel: string, requestedModel: string | null): { previousModel: string; comparedWith: 'same session relaunched' | { previousSessionId: string } } | undefined {
    const rememberedBeforeRelaunch = this.resolvedModelBeforeSameAliasRelaunch.get(sessionId);
    const rememberedUnderThisAlias = rememberedBeforeRelaunch?.requestedModel === requestedModel ? rememberedBeforeRelaunch.resolvedModel : undefined;
    const ownPreviousModel = this.repo.resolvedModelUnderAlias({ id: sessionId, requestedModel }) ?? rememberedUnderThisAlias;
    const previousOther = ownPreviousModel === undefined ? this.repo.previousResolvedModel({ requestedModel, excludedSessionId: sessionId }) : undefined;
    const previous = ownPreviousModel !== undefined
      ? { previousModel: ownPreviousModel, comparedWith: 'same session relaunched' as const }
      : previousOther && { previousModel: previousOther.resolvedModel, comparedWith: { previousSessionId: previousOther.sessionId } };
    const hasDrifted = previous !== undefined && previous.previousModel !== resolvedModel;
    return hasDrifted ? previous : undefined;
  }

  private logDrift(sessionId: string, resolution: { resolvedModel: string; cliVersion: string }, requestedModel: string | null, drift: NonNullable<ReturnType<SessionService['findDrift']>>): void {
    const comparedWith = drift.comparedWith === 'same session relaunched' ? drift.comparedWith : `previous session ${drift.comparedWith.previousSessionId}`;
    const requested = requestedModel === null ? 'the default model' : JSON.stringify(requestedModel);
    log('warn', `model drift: ${requested} resolves to ${resolution.resolvedModel}, previously ${drift.previousModel} (session ${sessionId}, ${comparedWith}, cli ${resolution.cliVersion})`);
  }

  // Never throws into the hook handler.
  private attemptRecording(sessionId: string): 'found-no-assistant-line' | undefined {
    const pending = this.pendingRecordings.get(sessionId);
    const transcriptPath = this.transcriptPaths.get(sessionId);
    if (pending === undefined || transcriptPath === undefined) return undefined;
    try {
      if (!isTrustedTranscriptPath(transcriptPath)) return undefined;
      if (!this.isTranscriptOfSession(sessionId, transcriptPath)) {
        this.warnOnceWhenTranscriptNameIsForeign(sessionId, transcriptPath, pending);
        return undefined;
      }
      // Reading the resolved path, not the reported one, closes the window between the check and the open.
      const resolvedPath = existsSync(transcriptPath) ? realpathSync(transcriptPath) : transcriptPath;
      if (!this.isTranscriptOfSession(sessionId, resolvedPath)) {
        this.warnOnceWhenTranscriptNameIsForeign(sessionId, resolvedPath, pending);
        return undefined;
      }
      const resolution = findResolvedModel(readTranscriptTail(resolvedPath), pending.launchedAt);
      if (!resolution) return 'found-no-assistant-line';
      const { requestedModel } = pending;
      const drift = this.findDrift(sessionId, resolution.resolvedModel, requestedModel);
      this.repo.recordResolvedModel({ id: sessionId, ...resolution, requestedModel, driftedFrom: drift?.previousModel ?? null });
      this.resolvedModelBeforeSameAliasRelaunch.delete(sessionId);
      if (drift) this.logDrift(sessionId, resolution, requestedModel, drift);
      this.dropPendingRecording(sessionId);
      this.deps.bus.emit({ type: 'session.updated', session: this.repo.get(sessionId)! });
      return undefined;
    } catch (err) {
      if (pending.failureLogged) return undefined;
      pending.failureLogged = true;
      log('error', `resolved model: session ${sessionId} could not record its resolved model`, err);
      return undefined;
    }
  }

  // Display-only measure of the context of the session's current conversation, from the same trusted transcript
  // as the resolved model. Never throws: no trusted readable transcript, or no usable line, is undefined.
  contextTokensOfLatestTurn(sessionId: string): number | undefined {
    const transcriptPath = this.transcriptPaths.get(sessionId);
    if (transcriptPath === undefined) return undefined;
    try {
      if (!isTrustedTranscriptPath(transcriptPath) || !this.isTranscriptOfSession(sessionId, transcriptPath)) return undefined;
      const resolvedPath = existsSync(transcriptPath) ? realpathSync(transcriptPath) : transcriptPath;
      if (!this.isTranscriptOfSession(sessionId, resolvedPath)) return undefined;
      return findLatestContextTokens(readTranscriptTail(resolvedPath));
    } catch (err) {
      log('warn', `context notice: session ${sessionId} transcript could not be read: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  setContextNoticeTokens(sessionId: string, tokens: number | null): void {
    this.repo.setContextNoticeTokens(sessionId, tokens);
    this.deps.bus.emit({ type: 'session.updated', session: this.repo.get(sessionId)! });
  }

  recentOutput(sessionId: string): string { return this.outputBuffers.get(sessionId) ?? ''; }
  tokens(sessionId: string): { hookToken: string; mcpToken: string } | undefined { return this.repo.tokens(sessionId); }
  // ponytail: exposes the raw harness handle to the REST edge for test-only routes (fake-output); scope down if the daemon leaves localhost
  harnessHandle(sessionId: string): HarnessHandle | undefined { return this.handles.get(sessionId); }
  // While the composer holds a message's body awaiting its Enter ('typing'), raw input is deferred onto
  // that phase instead of writing straight through — otherwise it could land between the body and the '\r'
  // that submits it. Outside that window it still writes straight through, as before, and either way the
  // arming check below runs where the bytes actually reach the pty, not here.
  writeRaw(sessionId: string, data: string): void {
    const { phase } = this.deliveryOf(sessionId);
    if (phase.name === 'typing') {
      phase.deferredRaw.push(data);
      return;
    }
    const handle = this.handles.get(sessionId);
    if (!handle) return;
    if (phase.name === 'reviewing') {
      // Typed text would be submitted together with the held message by the confirmation Enter: it waits for the review's end.
      // An Escape or Ctrl-C is the human's intent to interrupt and goes through at once, after what was typed before it.
      const isInterruptIntent = INTERRUPT_KEYS.some((key) => data.includes(key));
      if (!isInterruptIntent) {
        phase.deferredRaw.push(data);
        return;
      }
      phase.isHumanInterruptPassedThrough = true;
      this.flushDeferredRaw(sessionId, handle, phase.deferredRaw.splice(0));
    }
    this.writeRawChunkAndArm(sessionId, handle, data);
  }

  // Single place a raw chunk reaches the pty, whether written straight through or flushed out of
  // deferredRaw: arming on ESC has to happen here, at the point the bytes actually land, not at writeRaw's
  // call site — a deferred ESC only means the CLI is generating (and so worth watching) once it's actually
  // flushed, which can be well after the write() call that queued it. Arming (which samples the
  // transcript's current size as the watch's offset) runs before handle.write, not after: arming after the
  // write would let the CLI's own reaction to the ESC append the interrupt marker in between, so the watch
  // would start past it and never see it. Free defense-in-depth, not a full guarantee against that race.
  private writeRawChunkAndArm(sessionId: string, handle: HarnessHandle, data: string): void {
    if (data.includes('\x1b')) this.armInterruptWatchIfGenerating(sessionId);
    handle.write(data);
    this.observeHumanKeys(sessionId, handle, data);
  }

  // Arms a one-shot watch the moment a raw write containing the ESC byte lands while the CLI is
  // generating — the only signal the daemon has that the human meant to cancel the running turn. An
  // arrow key's CSI sequence also starts with ESC and arms it too; harmless, since arming costs at most
  // one poll interval running for up to TRANSCRIPT_INTERRUPT_TIMEOUT_MS. No-ops (per the manager's rule)
  // when a watch is already armed, the session isn't generating, or no hook has ever reported a
  // transcript_path for it.
  private armInterruptWatchIfGenerating(sessionId: string): void {
    if (this.interruptWatches.has(sessionId)) return;
    const session = this.repo.get(sessionId);
    if (!session || session.state !== 'generating') return;
    const transcriptPath = this.transcriptPaths.get(sessionId);
    if (!transcriptPath) return;
    // A trusted transcript_path can still name a file the CLI hasn't created yet (its own UserPromptSubmit
    // hook can fire before the write) — start the offset at 0 so the first poll picks up the whole file
    // once it exists, rather than refusing to arm at all. Any other stat failure (e.g. a permission error)
    // is not "file doesn't exist yet": arming at offset 0 there would replay whatever the file already
    // held — including a stale interrupt line from an earlier turn — as soon as the error clears, so the
    // watch must not arm at all.
    let offset: number;
    let fileIdentity: string | null;
    try {
      const stats = statSync(transcriptPath);
      offset = stats.size;
      fileIdentity = fileIdentityOf(stats);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return;
      offset = 0; // no transcript file yet; poll from offset 0 once it's created
      fileIdentity = null;
    }
    const timer = setInterval(() => this.pollInterruptWatch(sessionId), TRANSCRIPT_INTERRUPT_POLL_MS);
    const timeout = setTimeout(() => this.disarmInterruptWatch(sessionId), TRANSCRIPT_INTERRUPT_TIMEOUT_MS);
    this.interruptWatches.set(sessionId, { transcriptPath, offset, fileIdentity, pendingLineBytes: Buffer.alloc(0), timer, timeout });
  }

  // Reads only the bytes appended since the watch armed (or since the last poll), at most
  // TRANSCRIPT_INTERRUPT_MAX_READ_BYTES per poll, never re-scanning the whole transcript. Raw bytes are
  // carried across polls and decoded only as complete lines, so a multi-byte character straddling a poll
  // boundary is decoded whole.
  //
  // A file replaced by another one (new inode) holds turns that were already over: the watch skips to its
  // current end. A file truncated in place is still the CLI's own file: what follows the truncation is new.
  //
  // This is a setInterval callback with nothing above it to catch a throw — an uncaught exception here
  // would crash the whole daemon, taking down every other session's watch with it. isInterruptedTranscriptLine
  // is itself total, but the try/catch is the backstop for anything else in the parse-and-match step
  // (e.g. a future change to it, or to this method) that might not be.
  private pollInterruptWatch(sessionId: string): void {
    try {
      this.pollInterruptWatchUnsafe(sessionId);
    } catch (err) {
      log('error', `interrupt watch: session ${sessionId} poll failed unexpectedly`, err);
    }
  }

  private pollInterruptWatchUnsafe(sessionId: string): void {
    const watch = this.interruptWatches.get(sessionId);
    if (!watch) return;
    let stats: Stats;
    try {
      stats = statSync(watch.transcriptPath);
    } catch {
      return; // e.g. the transcript file vanished this tick; treat as nothing this tick, keep polling until the timeout
    }
    const currentIdentity = fileIdentityOf(stats);
    const transcriptWasReplaced = watch.fileIdentity !== null && watch.fileIdentity !== currentIdentity;
    watch.fileIdentity = currentIdentity;
    if (transcriptWasReplaced) {
      watch.offset = stats.size;
      watch.pendingLineBytes = Buffer.alloc(0);
      return;
    }
    const transcriptWasTruncated = stats.size < watch.offset;
    if (transcriptWasTruncated) {
      watch.offset = 0;
      watch.pendingLineBytes = Buffer.alloc(0);
    }
    const unreadBytes = stats.size - watch.offset;
    if (unreadBytes <= 0) return;
    let appended: Buffer;
    try {
      appended = readBytesFrom(watch.transcriptPath, watch.offset, Math.min(unreadBytes, TRANSCRIPT_INTERRUPT_MAX_READ_BYTES));
    } catch {
      return; // e.g. a transient permission/read error; treat as nothing this tick, keep polling until the timeout
    }
    watch.offset += appended.length;
    const { lines, remainder } = splitCompleteLines(watch.pendingLineBytes, appended);
    const carriedLineIsTooLong = remainder.length > TRANSCRIPT_INTERRUPT_MAX_CARRIED_LINE_BYTES;
    watch.pendingLineBytes = carriedLineIsTooLong ? Buffer.alloc(0) : remainder;
    const sawInterruptMarker = lines.some(isInterruptedTranscriptLine);
    if (!sawInterruptMarker) return;
    this.disarmInterruptWatch(sessionId);
    this.applyInput(sessionId, { kind: 'transcript_interrupted' });
  }

  private disarmInterruptWatch(sessionId: string): void {
    const watch = this.interruptWatches.get(sessionId);
    if (!watch) return;
    clearInterval(watch.timer);
    clearTimeout(watch.timeout);
    this.interruptWatches.delete(sessionId);
  }


  resize(sessionId: string, cols: number, rows: number): void { this.handles.get(sessionId)?.resize(cols, rows); }
  /**
   * Calls the listener while the path is still known, before a close, a relaunch or a SessionStart naming another transcript
   * drops it. Another hook that names another transcript replaces the path without a call. The listener must not throw.
   */
  onTranscriptRelease(listener: (sessionId: string) => void): () => void {
    this.transcriptReleaseListeners.add(listener);
    return () => { this.transcriptReleaseListeners.delete(listener); };
  }
  /** Calls the listener each time a close is requested for a session, including one already closed, which emits no session.closed. */
  onCloseRequested(listener: (sessionId: string) => void): () => void {
    this.closeRequestListeners.add(listener);
    return () => { this.closeRequestListeners.delete(listener); };
  }

  isClosingByParent(sessionId: string): boolean {
    return this.idsClosingByParent.has(sessionId);
  }

  async close(sessionId: string, options?: { escalateAfterMs?: number; closedByParent?: boolean; cause?: CloseCause }): Promise<void> {
    const isSessionEndOfACloseAlreadyRequested = options?.cause === 'session_end' && this.isCloseRequested(sessionId);
    if (isSessionEndOfACloseAlreadyRequested) return;
    this.closeRequestListeners.forEach((listener) => listener(sessionId));
    // A reopen still measuring the disk was asked first: the close applies to what it launches.
    const deferredCloses = this.reopensMeasuring.get(sessionId)?.deferredCloses;
    if (deferredCloses) return new Promise<void>((resolve, reject) => deferredCloses.push(() => void this.close(sessionId, options).then(resolve, reject)));
    if (options?.closedByParent) this.idsClosingByParent.add(sessionId);
    const isExplicitClose = options?.cause === undefined;
    if (isExplicitClose) {
      // Someone asked: the close is theirs, not the shutdown's.
      this.idsClosingForDaemonShutdown.delete(sessionId);
      this.idsClosingOnRequest.add(sessionId);
    }
    this.recordCloseCause(sessionId, options?.cause);
    // A requested close owns the exit from here on: a start timeout still armed would kill again and close as resume_timeout.
    this.clearResumeTimer(sessionId);
    this.clearLaunchWatchdog(sessionId); // a silent launch must not be relaunched while this close waits for the process to die
    // Disarmed eagerly, like retireForRelaunch, before the SIGTERM->SIGKILL grace window even starts: a
    // watch left armed through that window could still see a marker and flip session state while the
    // process is on its way out (or wedged and never exiting at all).
    this.disarmInterruptWatch(sessionId);
    const relaunch = this.relaunches.get(sessionId);
    if (relaunch) {
      // The relaunch is already killing the process: it sees 'closing' once it exits and stops there.
      this.enter(sessionId, { name: 'closing' });
      return relaunch;
    }
    // Entered before the flush grace is awaited: nothing is typed or submitted once the close was requested.
    if (this.handles.has(sessionId)) this.enter(sessionId, { name: 'closing' });
    const clearFlush = this.clearFlushOf(sessionId);
    if (clearFlush) await clearFlush;
    const handle = this.handles.get(sessionId);
    if (!handle) {
      // No process to kill (this instance never launched or resumed one for this row), but the caller
      // still asked this session closed: markClosed is itself a no-op for an unknown or already-closed
      // id (MIN-04), so this only ever closes a real open-but-handle-less row instead of leaving it stuck.
      if (isExplicitClose) this.repo.clearShutdownClose(sessionId); // a close the user asks for on a row the shutdown closed wins over its resume
      this.markClosed(sessionId, { reason: this.reasonOfRequestedClose(sessionId) });
      return;
    }
    if (options?.cause === 'session_end') {
      const exitedOnItsOwn = await this.waitForExitWithinGrace(sessionId, handle);
      const isStillTheLiveProcess = this.handles.get(sessionId) === handle;
      const anotherCloseOwnsTheKill = this.closeCauses.get(sessionId) !== 'session_end';
      if (exitedOnItsOwn || !isStillTheLiveProcess || anotherCloseOwnsTheKill) return;
      // The CLI ended its session but never exited: this kill is the daemon's own, so its exit is no failure.
      this.forgetSessionEndCause(sessionId);
    }
    const hasExited = await this.killWithEscalation({ handle, escalateAfterMs: options?.escalateAfterMs ?? DEFAULT_CLOSE_ESCALATE_MS, sessionId });
    if (!hasExited) this.markClosed(sessionId, { reason: this.reasonOfRequestedClose(sessionId) });
  }

  // The CLI's own SessionEnd, fired because the daemon killed it, is the echo of a close somebody already asked for.
  private isCloseRequested(sessionId: string): boolean {
    const isClosing = this.deliveryOf(sessionId).phase.name === 'closing';
    return isClosing || this.idsClosingByParent.has(sessionId) || this.closeCauses.get(sessionId) === 'shutdown';
  }

  // Shutdown outranks every other cause; any other close (a user, a parent, a relaunch) means someone asked, so it drops a pending session_end.
  private recordCloseCause(sessionId: string, cause: CloseCause | undefined): void {
    const isShuttingDown = this.closeCauses.get(sessionId) === 'shutdown';
    if (isShuttingDown) return;
    if (cause) this.closeCauses.set(sessionId, cause);
    else this.closeCauses.delete(sessionId);
    if (cause !== 'session_end') this.cancelSessionEndGraces.get(sessionId)?.();
  }

  private forgetSessionEndCause(sessionId: string): void {
    if (this.closeCauses.get(sessionId) === 'session_end') this.closeCauses.delete(sessionId);
  }

  // Resolves true when the process exits on its own within the grace, false when the grace ends or is cancelled.
  private waitForExitWithinGrace(sessionId: string, handle: HarnessHandle): Promise<boolean> {
    const graceMs = this.deps.sessionEndExitGraceMs ?? SESSION_END_EXIT_GRACE_MS;
    return new Promise((resolve) => {
      const finish = (exitedOnItsOwn: boolean) => {
        clearTimeout(timer);
        unsubscribe();
        this.cancelSessionEndGraces.delete(sessionId);
        resolve(exitedOnItsOwn);
      };
      const timer = setTimeout(() => finish(false), graceMs);
      const unsubscribe = handle.onExit(() => finish(true));
      this.cancelSessionEndGraces.set(sessionId, () => finish(false));
    });
  }

  // Resolves true when the process exited, false when it outlived the force kill by the grace: the caller closes the session itself.
  private async killWithEscalation({ handle, escalateAfterMs, sessionId }: { handle: HarnessHandle; escalateAfterMs: number; sessionId: string }): Promise<boolean> {
    const exitSubscriptions: Array<() => void> = [];
    const waitForExitOnce = () => {
      const { exited, stopWaiting } = waitForExit(handle);
      exitSubscriptions.push(stopWaiting);
      return exited;
    };
    try {
      const exited = waitForExitOnce();
      handle.kill();
      const exitedGracefully = await this.exitedWithin(exited, { graceMs: escalateAfterMs, graceOnceShutdownBeginsMs: SHUTDOWN_CLOSE_ESCALATE_MS });
      if (exitedGracefully) return true;
      const exitedAfterForce = waitForExitOnce();
      handle.kill({ force: true });
      const forceKillSentAt = Date.now();
      const forceKillGraceMs = this.deps.forceKillGraceMs ?? DEFAULT_FORCE_KILL_GRACE_MS;
      const hasExited = await this.exitedWithin(exitedAfterForce, { graceMs: forceKillGraceMs, graceOnceShutdownBeginsMs: SHUTDOWN_FORCE_KILL_GRACE_MS });
      const waitedAfterForceKillMs = Date.now() - forceKillSentAt;
      if (!hasExited) log('warn', `session ${sessionId}: a process survived the force kill for ${waitedAfterForceKillMs} ms, the session is closed without its exit`, undefined, { code: 'kill_failed', sessionId });
      return hasExited;
    } finally {
      exitSubscriptions.forEach((stopWaiting) => stopWaiting());
    }
  }

  // Resolves true when the process exits first, false when the grace ends first. Once the daemon shutdown has begun
  // (before or during the wait), the wait also ends graceOnceShutdownBeginsMs after that beginning.
  private async exitedWithin(exit: Promise<void>, { graceMs, graceOnceShutdownBeginsMs }: { graceMs: number; graceOnceShutdownBeginsMs: number }): Promise<boolean> {
    const graceTimers = new Set<ReturnType<typeof setTimeout>>();
    let expireGrace!: () => void;
    const graceExpired = new Promise<false>((resolve) => { expireGrace = () => resolve(false); });
    const armGraceExpiry = (ms: number) => { graceTimers.add(setTimeout(expireGrace, ms)); };
    const armShutdownGraceExpiry = () => armGraceExpiry(graceOnceShutdownBeginsMs);
    if (this.shuttingDown) armGraceExpiry(Math.min(graceMs, graceOnceShutdownBeginsMs));
    else { armGraceExpiry(graceMs); this.shutdownBeginListeners.add(armShutdownGraceExpiry); }
    try {
      return await Promise.race([exit.then(() => true as const), graceExpired]);
    } finally {
      this.shutdownBeginListeners.delete(armShutdownGraceExpiry);
      graceTimers.forEach(clearTimeout);
    }
  }

  async closeAll(): Promise<void> {
    // Set before the snapshot below is even taken: refusing every new launch from this point on is what
    // guarantees the snapshot stays complete for the rest of this method.
    this.shuttingDown = true;
    this.shutdownBeginListeners.forEach((listener) => listener());
    const openSessionIds = new Set([...this.handles.keys(), ...this.relaunches.keys()]);
    // A session the user already asked to close stays the user's close: only the rest are marked for the next boot.
    const idsInterruptedByShutdown = [...openSessionIds].filter((id) => this.deliveryOf(id).phase.name !== 'closing');
    for (const id of idsInterruptedByShutdown) this.idsClosingForDaemonShutdown.add(id);
    await Promise.all([...openSessionIds].map((id) => this.close(id, { cause: 'shutdown' })));
  }
  get(id: string): Session | undefined {
    const session = this.repo.get(id);
    return session ? this.projected(session) : undefined;
  }
  list(): Session[] { return this.repo.list().map((session) => this.projected(session)); }
  /** The last message of a child to its manager and whether anything was exchanged with the child since. */
  childExchangeOf(input: { managerId: string; childId: string }): ChildExchange { return this.queue.childExchangeOf(input); }
  private projected(session: Session): Session {
    const harnessEnforcement = this.deps.harnesses.find((harness) => harness.id === session.harness)?.policyEnforcement ?? 'none';
    const isPolicyActive = this.deps.isCommandPolicyActive?.() ?? true;
    const readinessDetail = this.startFailureDetails.get(session.id);
    return { ...this.runtime.project(session), policyEnforcement: isPolicyActive ? harnessEnforcement : 'none', ...(readinessDetail !== undefined && { readinessDetail }) };
  }
  hasLiveLaunch(id: string): boolean { return this.handles.has(id); }
  hasGeneratingLaunch(): boolean { return this.repo.idsInState('generating').some((id) => this.hasLiveLaunch(id)); }
  runtimeProgressOf(id: string): RuntimeProgress | undefined {
    return this.hasLiveLaunch(id) ? this.runtime.progress(id, this.trustedTranscriptFileOf(id)) : undefined;
  }
  setRuntimeAttention(id: string, attention: RuntimeAttention | undefined): void { this.runtime.setAttention(id, attention); }
  /** How long the last process of the session lived and how many bytes its pty sent; undefined while no process exited since the daemon started. */
  lastProcessExitOf(id: string): LastProcessExit | undefined { return this.lastExitBySessionId.get(id); }
  /** Marks a closed session whose restart the daemon is waiting to make: it reads `restartPending`, and clients are told when that changes. */
  setRestartPending(id: string, isPending: boolean): void {
    if (this.runtime.isRestartPending(id) === isPending) return;
    this.runtime.setRestartPending(id, isPending);
    const session = this.get(id);
    if (session) this.deps.bus.emit({ type: 'session.updated', session });
  }
  directoryRealpathOf(id: string): string | null | undefined { return this.repo.directoryRealpath(id); }
  /** Returns true when the prompt is the one the daemon launched the session with; the CLI may append to it. */
  isSeededPrompt(sessionId: string, prompt: string): boolean {
    const seededPrompt = this.seededPromptBySessionId.get(sessionId);
    if (seededPrompt === undefined) return false;
    const isSeedAsReported = prompt.trim().startsWith(seededPrompt);
    const isSeedInPastedWrapper = textOfPastedContent(prompt).trim().startsWith(seededPrompt);
    return isSeedAsReported || isSeedInPastedWrapper;
  }

  byHookToken(token: string): Session | undefined { return this.repo.byHookToken(token); }
  // A launch that has not answered hides its stored id from the view; the policy and the context notice still judge by it, under the same requested model.
  asJudgedByPolicy(session: Session): Session {
    const resolvedModel = session.resolvedModel ?? this.repo.resolvedModelUnderAlias({ id: session.id, requestedModel: session.model ?? null });
    return { ...session, resolvedModel };
  }
  transcriptPathOf(id: string): string | undefined { return this.transcriptPaths.get(id); }

  // The resolved path of the session's current transcript when it passes the same checks as the two readers above, else undefined. Never throws.
  trustedTranscriptFileOf(sessionId: string): string | undefined {
    const transcriptPath = this.transcriptPaths.get(sessionId);
    if (transcriptPath === undefined) return undefined;
    try {
      if (!isTrustedTranscriptPath(transcriptPath) || !this.isTranscriptOfSession(sessionId, transcriptPath)) return undefined;
      const resolvedPath = existsSync(transcriptPath) ? realpathSync(transcriptPath) : transcriptPath;
      return this.isTranscriptOfSession(sessionId, resolvedPath) ? resolvedPath : undefined;
    } catch {
      return undefined;
    }
  }
  byMcpToken(token: string): Session | undefined { return this.repo.byMcpToken(token); }

  // Boot resume decides here which rows come back: every row still open (a daemon killed without a graceful
  // close) and every row whose latest close was the daemon's own shutdown. A user close, a failed resume or a
  // session closed before the shutdown stays closed.
  async resumeAll({ onResumed }: { onResumed?: (session: Session) => void } = {}): Promise<void> {
    // Measured once at the start, so a boot under the threshold alerts even when no row is eligible, then again before each eligible row.
    if (await this.isDiskUnderThreshold({ whatStays: 'resume: no session is relaunched, every row stays as it is' })) return;
    for (const { id } of this.repo.list()) {
      if (this.shuttingDown) return;
      if (!this.sessionToResume(id)) continue;
      // Asked for every eligible row, before its row changes and outside the launch-failure handler: a row and the rows after it stay as they are for the next boot with enough space.
      if (await this.isDiskUnderThreshold({ whatStays: 'resume: no further session is relaunched, every remaining row stays as it is' })) return;
      if (this.shuttingDown) return;
      // Read again after the measurement: a close or a reopen that lands meanwhile wins.
      const eligible = this.sessionToResume(id);
      if (!eligible) continue;
      const { session, wasInterruptedByShutdown } = eligible;
      // Back to 'starting' before the launch: a failed resume then closes the row afresh (new closed_at, exit code),
      // which is what stops the next boot from retrying it.
      try {
        if (wasInterruptedByShutdown) this.repo.resumeFromShutdownClose(session.id, new Date().toISOString());
        this.assertDirectoryLaunchable(session);
        const outcome = this.resumeOne(session);
        if (outcome.launched) onResumed?.(session);
      } catch (err) {
        // A failure anywhere past the launch itself (e.g. the state-machine DB write) must not abort
        // resuming the rest of the fleet — kill the process we already launched and move on.
        log('warn', `resume: session ${session.id} is closed instead of resumed: ${readThrownDetail(err)}`);
        await this.failResume(session.id);
      }
    }
  }

  private sessionToResume(id: string): { session: Session; wasInterruptedByShutdown: boolean } | undefined {
    const session = this.repo.get(id);
    if (!session) return undefined;
    const wasInterruptedByShutdown = session.state === 'closed' && this.repo.wasClosedByDaemonShutdown(session.id);
    const isClosedForGood = session.state === 'closed' && !wasInterruptedByShutdown;
    const isAlreadyLaunched = this.handles.has(session.id);
    return isClosedForGood || isAlreadyLaunched ? undefined : { session, wasInterruptedByShutdown };
  }

  /** True, with one warning that says what stays as it is, while the disk is under the threshold. */
  private async isDiskUnderThreshold({ whatStays }: { whatStays: string }): Promise<boolean> {
    try {
      await this.assertEnoughDiskSpace({ isLoggedByCaller: true });
      return false;
    } catch (error) {
      if (!(error instanceof OpenFleetError) || error.code !== 'disk_space_low') throw error;
      log('warn', `${whatStays}: ${error.message}`);
      return true;
    }
  }

  private async failResume(sessionId: string): Promise<void> {
    const handle = this.handles.get(sessionId);
    if (handle) {
      // Detach first, same reasoning as armResumeTimeout: the handle's own onExit must not record
      // whatever exit code the harness reports over the launch_failed closure below.
      activeHandleBySessionId.delete(sessionId);
      try {
        await this.killWithEscalation({ handle, escalateAfterMs: DEFAULT_CLOSE_ESCALATE_MS, sessionId });
      } catch (err) {
        // A kill that throws must not leave the session wedged: it is closed below all the same.
        log('error', `resume: session ${sessionId} could not kill its process after a resume error`, err);
      }
    }
    const closure: SessionClosure = { reason: 'launch_failed' };
    try {
      // A transition that rolled back leaves the row closed with its shutdown marker: markClosed skips a closed row, so the marker is rewritten here.
      const isStillClosedByShutdown = this.repo.wasClosedByDaemonShutdown(sessionId);
      if (isStillClosedByShutdown) {
        this.rewriteClosedRowAsFailedLaunch(sessionId, closure);
        return;
      }
      this.markClosed(sessionId, closure);
    } catch (err) {
      // The close's own DB write can itself fail; one bad row's cleanup must not stop the rest of the fleet.
      log('error', `resumeAll: failed to close session ${sessionId} after a resume error`, err);
    }
  }

  // ponytail: 200 KB ring buffer, persist scrollback to disk if replays matter more
  private appendOutput(sessionId: string, data: string): void {
    const previousOutput = this.outputBuffers.get(sessionId) ?? '';
    const combined = previousOutput + data;
    this.outputBuffers.set(sessionId, trimToTail(combined, OUTPUT_BUFFER_LIMIT));
    // Only what this chunk added counts: a notice the margin still holds from an earlier chunk is not drawn again.
    const drawnAgain = (pattern: RegExp) => {
      const inThisChunkAndMargin = countMatches(pattern, combined.slice(-(data.length + REVIEW_NOTICE_SPLIT_ACROSS_CHUNKS_MARGIN)));
      const inMarginAlone = countMatches(pattern, previousOutput.slice(-REVIEW_NOTICE_SPLIT_ACROSS_CHUNKS_MARGIN));
      return inThisChunkAndMargin > inMarginAlone;
    };
    const isNoticeDrawn = drawnAgain(INVISIBLE_CHARACTERS_REVIEW_NOTICE);
    const isGeneratingMarkerDrawn = drawnAgain(GENERATING_MARKER);
    if (!isNoticeDrawn && !isGeneratingMarkerDrawn) return;
    const { phase } = this.deliveryOf(sessionId);
    if (phase.name === 'reviewing') {
      phase.isNoticeRedrawn ||= isNoticeDrawn;
      phase.isGeneratingSeen ||= isGeneratingMarkerDrawn;
    }
    if (isNoticeDrawn) this.startConfirmingReview(sessionId);
  }

  // The notice is redrawn as often as the CLI repaints: only the first one of a submitted message starts the confirmations.
  private startConfirmingReview(sessionId: string): void {
    const { phase } = this.deliveryOf(sessionId);
    const handle = this.liveHandle(sessionId);
    if (!handle) return;
    const isReviewOfSubmittedMessage = phase.name === 'submitted';
    const isReviewOfWatchedMessage = phase.name === 'reviewing' && phase.stage === 'watching';
    if (!isReviewOfSubmittedMessage && !isReviewOfWatchedMessage) return;
    // A message that quotes the notice's own words makes the CLI's echo of it look like the notice.
    const isEchoOfTheBody = isReviewOfSubmittedMessage && countMatches(INVISIBLE_CHARACTERS_REVIEW_NOTICE, this.queue.getById(phase.messageId)?.body ?? '') > 0;
    if (isEchoOfTheBody) return;
    const carried = isReviewOfWatchedMessage ? phase : undefined;
    const settle = this.schedule(sessionId, REVIEW_SETTLE_MS, () => this.confirmReview(sessionId));
    this.enter(sessionId, {
      name: 'reviewing', messageId: phase.messageId, handle, stage: 'confirming', confirmations: 0, isDeliveryRecorded: isReviewOfSubmittedMessage,
      deferredRaw: carried?.deferredRaw ?? [], isNoticeRedrawn: false, isGeneratingSeen: carried?.isGeneratingSeen ?? false, isHumanInterruptPassedThrough: carried?.isHumanInterruptPassedThrough ?? false,
    }, settle);
  }

  private confirmReview(sessionId: string): void {
    const { phase } = this.deliveryOf(sessionId);
    if (phase.name !== 'reviewing' || phase.stage !== 'confirming') return;
    const isHandleReplaced = this.liveHandle(sessionId) !== phase.handle;
    if (isHandleReplaced) {
      this.enter(sessionId, READY);
      return;
    }
    const isOutOfConfirmations = phase.confirmations >= MAX_REVIEW_CONFIRMATIONS;
    if (isOutOfConfirmations) {
      this.endConfirmations(sessionId, phase);
      return;
    }
    phase.isNoticeRedrawn = false;
    phase.handle.write('\r');
    const patience = this.schedule(sessionId, REVIEW_CONFIRMATION_PATIENCE_MS, () => this.confirmReview(sessionId));
    this.enter(sessionId, { ...phase, confirmations: phase.confirmations + 1 }, patience);
  }

  // Only a notice drawn again after the last Enter, with no sign the CLI took the message, proves the composer still holds the paste.
  private endConfirmations(sessionId: string, phase: ReviewingPhase): void {
    const isComposerProvenHeld = phase.isNoticeRedrawn && !phase.isGeneratingSeen && !phase.isHumanInterruptPassedThrough;
    if (isComposerProvenHeld) {
      this.clearStuckComposer(sessionId, phase);
      return;
    }
    const release = this.schedule(sessionId, REVIEW_UNCONFIRMED_RELEASE_MS, () => this.releaseUnconfirmedReview(sessionId));
    this.enter(sessionId, { ...phase, stage: 'exhausted' }, release);
  }

  private releaseUnconfirmedReview(sessionId: string): void {
    const { phase } = this.deliveryOf(sessionId);
    if (phase.name !== 'reviewing' || phase.stage !== 'exhausted') return;
    this.giveUpOnReview(sessionId, phase);
  }

  // Claude Code empties its composer on two Escapes in a row; one alone leaves the text.
  private clearStuckComposer(sessionId: string, phase: ReviewingPhase): void {
    phase.handle.write(ESCAPE_KEY);
    const secondEscape = this.schedule(sessionId, COMPOSER_CLEAR_GAP_MS, () => this.abandonReview(sessionId));
    this.enter(sessionId, { ...phase, stage: 'clearing' }, secondEscape);
  }

  private abandonReview(sessionId: string): void {
    const { phase } = this.deliveryOf(sessionId);
    if (phase.name !== 'reviewing' || phase.stage !== 'clearing') return;
    const isHandleReplaced = this.liveHandle(sessionId) !== phase.handle;
    const isTakenByTheCliMeanwhile = phase.isGeneratingSeen || phase.isHumanInterruptPassedThrough;
    if (!isHandleReplaced && !isTakenByTheCliMeanwhile) phase.handle.write(ESCAPE_KEY);
    this.giveUpOnReview(sessionId, phase);
  }

  private giveUpOnReview(sessionId: string, phase: ReviewingPhase): void {
    this.unfinishedTurns.delete(sessionId);
    this.enter(sessionId, READY);
    this.releaseDeferredRaw(sessionId, phase);
    // Out of the queue, or it is typed again and again: it was not submitted, so no message.delivered follows.
    try {
      if (!phase.isDeliveryRecorded) this.queue.markDelivered(phase.messageId);
    } catch (err) {
      log('error', `delivery: session ${sessionId} could not take the unsent message ${phase.messageId} out of the queue`, err);
    }
    this.abandonedMessageIds.add(phase.messageId);
    this.announceError(sessionId, heldForReviewError(), 'delivery failed');
    this.advance(sessionId);
  }

  // What the human typed during the review goes to the pty now, on the handle that held the message (never on a replaced one).
  private releaseDeferredRaw(sessionId: string, phase: ReviewingPhase): void {
    const isHandleReplaced = this.liveHandle(sessionId) !== phase.handle;
    const deferredRaw = phase.deferredRaw.splice(0);
    if (!isHandleReplaced) this.flushDeferredRaw(sessionId, phase.handle, deferredRaw);
  }

  // The turn the CLI started proves it accepted the Enter: only now a reviewed message counts as delivered.
  private acceptReviewedMessage(sessionId: string, phase: ReviewingPhase): void {
    this.enter(sessionId, READY);
    this.releaseDeferredRaw(sessionId, phase);
    if (phase.isDeliveryRecorded) return;
    this.unrecordedDeliveries.set(sessionId, phase.messageId);
    try {
      this.recordDelivery(sessionId);
    } catch (err) {
      log('error', `delivery: session ${sessionId} submitted message ${phase.messageId}, recording it failed and is retried before the next message`, err);
    }
  }

  // Moves the session's delivery as far as it can go right now. Nothing is typed or submitted unless the
  // session is deliverable (idle, or waiting_input: the CLI waits on its composer) — never into a running
  // turn (Review Focus #4) nor onto a permission prompt (Review Focus #1).
  private advance(sessionId: string): void {
    const session = this.repo.get(sessionId);
    const isDeliverable = session !== undefined && canDeliverNow(session.state);
    if (!isDeliverable) return;
    const { phase, failedAttempts } = this.deliveryOf(sessionId);
    if (phase.name === 'typed') this.submit(sessionId, phase);
    // A review whose step threw keeps its phase: the retry resumes it (a review that is not failing is moved by its own timer).
    const isReviewStepFailed = phase.name === 'reviewing' && failedAttempts > 0;
    if (isReviewStepFailed && phase.stage === 'confirming') this.confirmReview(sessionId);
    if (isReviewStepFailed && phase.stage === 'clearing') this.abandonReview(sessionId);
    if (phase.name !== 'ready') return;
    // A deferred relaunch always wins over the next queued message: it was requested first, and typing
    // into a handle we're about to kill would just be retyped into the resumed one anyway.
    const isRelaunchPending = this.pendingRelaunches.has(sessionId);
    const isTurnUnfinished = this.unfinishedTurns.has(sessionId);
    const isClearInFlight = this.clearsInFlight.has(sessionId);
    if (isRelaunchPending && (isTurnUnfinished || isClearInFlight)) return;
    if (isRelaunchPending) this.startRelaunch(sessionId);
    else this.typeNextMessage(sessionId);
  }

  // ponytail: one message per turn; batch delivery if queues grow
  private typeNextMessage(sessionId: string): void {
    this.recordDelivery(sessionId);
    const handle = this.liveHandle(sessionId);
    if (!handle) return;
    if (this.hasUnsentHumanDraft(sessionId)) return;
    if (this.deps.isDeliveryHeld?.(sessionId)) return;
    // A daemon line ([pulse]) never lands in the composer of a session waiting on the human's answer.
    const isWaitingOnHuman = this.repo.get(sessionId)?.state === 'waiting_input';
    const message = this.queue.nextPending(sessionId, { skipDaemonLines: isWaitingOnHuman });
    if (!message) return;
    if (this.deps.isMessageObsolete?.({ sessionId, messageId: message.id })) {
      this.queue.discardQueued({ sessionId, messageId: message.id });
      this.typeNextMessage(sessionId);
      return;
    }
    // Assumes HarnessHandle.typeMessage throws only when no bytes reached the pty: a failed body is retyped from 'ready'.
    handle.typeMessage(message.body);
    // typeMessage frames the body as one bracketed paste (see claudeCli/bracketedPaste.ts) so the composer
    // never reads it as keystrokes to submit line by line; the '\r' that actually submits stays a separate
    // write, sent only after the delay below.
    const submitDelayMs = this.deps.submitKeystrokeDelayMs ?? SUBMIT_KEYSTROKE_DELAY_MS;
    const submitDelay = this.schedule(sessionId, submitDelayMs, () => this.finishTyping(sessionId));
    this.enter(sessionId, { name: 'typing', messageId: message.id, handle, deferredRaw: [] }, submitDelay);
  }

  private finishTyping(sessionId: string): void {
    const { phase } = this.deliveryOf(sessionId);
    if (phase.name !== 'typing') return;
    // The phase leaves 'typing' before the deliverability read below, which can itself throw (a db hiccup):
    // the retry logic (advance(), driven by guarded()'s retryAfterFailure) only knows how to move a 'ready'
    // or 'typed' phase forward, so a throwing read must never strand the session in 'typing' forever (task 6i).
    this.enter(sessionId, { ...phase, name: 'typed' });
    const session = this.repo.get(sessionId);
    const isDeliverable = session !== undefined && canDeliverNow(session.state);
    // Raw input deferred behind this Enter targets the busy state it was pressed against (e.g. Interrupt
    // stops the running turn) — holding it for the eventual submit would misfire it onto whatever runs
    // next, so a non-deliverable session flushes it here, in arrival order, and the 'typed' phase carries
    // nothing. A deliverable session is unchanged: it still flushes right after the Enter, in submit().
    if (!isDeliverable) {
      const isHandleReplaced = this.liveHandle(sessionId) !== phase.handle;
      this.enter(sessionId, { ...phase, name: 'typed', deferredRaw: [] });
      // Mirrors submit()'s own guard: a handle a resume already replaced must never receive this, same as
      // the eventual '\r' never would.
      if (!isHandleReplaced) this.flushDeferredRaw(sessionId, phase.handle, phase.deferredRaw);
    }
    this.advance(sessionId);
  }

  private submit(sessionId: string, phase: TypedPhase): void {
    // A new handle's pty starts with an empty composer: the message is typed there from scratch.
    const isHandleReplaced = this.liveHandle(sessionId) !== phase.handle;
    if (isHandleReplaced) {
      this.enter(sessionId, READY);
      return;
    }
    phase.handle.write('\r');
    // The '\r' reached the pty: the delivery is committed here, before the deferred flush below, so nothing
    // past this line may lead to a second '\r' — a throwing flush must never look like a failed submit.
    this.unfinishedTurns.add(sessionId);
    if (this.mayDrawReviewNotice(phase.messageId)) {
      this.watchForReviewNotice(sessionId, phase); // the deferred raw input rides on the review and is flushed when it ends
      return;
    }
    this.commitSubmission(sessionId, phase.messageId);
    // Flushed right after the Enter, in arrival order: whatever was deferred behind this message now goes
    // straight through, on the same handle that just received the Enter. The delivery above is already
    // committed, so a throwing write here only drops the rest of this best-effort flush.
    this.flushDeferredRaw(sessionId, phase.handle, phase.deferredRaw);
  }

  private commitSubmission(sessionId: string, messageId: string): void {
    this.unrecordedDeliveries.set(sessionId, messageId);
    const turnStartTimeout = this.schedule(sessionId, this.deps.turnStartTimeoutMs ?? TURN_START_TIMEOUT_MS,() => this.stopAwaitingTurnStart(sessionId));
    this.enter(sessionId, { name: 'submitted', messageId }, turnStartTimeout);
    try {
      this.recordDelivery(sessionId);
    } catch (err) {
      log('error', `delivery: session ${sessionId} submitted message ${messageId}, recording it failed and is retried before the next message`, err);
    }
  }

  private mayDrawReviewNotice(messageId: string): boolean {
    const body = this.queue.getById(messageId)?.body ?? '';
    return MAY_BE_STRIPPED_BY_THE_CLI.test(body.replace(/[\n\r\t]/g, ''));
  }

  // The notice follows the Enter within milliseconds; once its window passed without one, the CLI took the body as is.
  private watchForReviewNotice(sessionId: string, phase: TypedPhase): void {
    const window = this.schedule(sessionId, REVIEW_NOTICE_WINDOW_MS, () => this.settleWithoutNotice(sessionId));
    this.enter(sessionId, {
      name: 'reviewing', messageId: phase.messageId, handle: phase.handle, stage: 'watching', confirmations: 0, isDeliveryRecorded: false,
      deferredRaw: phase.deferredRaw, isNoticeRedrawn: false, isGeneratingSeen: false, isHumanInterruptPassedThrough: false,
    }, window);
  }

  private settleWithoutNotice(sessionId: string): void {
    const { phase } = this.deliveryOf(sessionId);
    if (phase.name !== 'reviewing' || phase.stage !== 'watching') return;
    const isHandleReplaced = this.liveHandle(sessionId) !== phase.handle;
    if (isHandleReplaced) {
      this.enter(sessionId, READY);
      return;
    }
    this.commitSubmission(sessionId, phase.messageId);
    this.releaseDeferredRaw(sessionId, phase);
  }

  // Deferred raw input is best-effort keystrokes, never part of a delivery's commit: a throwing write stops
  // the flush and drops whatever was still queued behind it — there is no caller left to report it to, so
  // it is only logged, the same way delivery already reports a write failure elsewhere in this file.
  // Never rethrowing here is load-bearing: a rethrow reaches retryAfterFailure via guarded(), whose
  // clearTimeout would cancel the turn-start timeout submit() just armed, wedging the session in 'submitted'.
  private flushDeferredRaw(sessionId: string, handle: HarnessHandle, deferredRaw: string[]): void {
    for (const raw of deferredRaw) {
      try {
        this.writeRawChunkAndArm(sessionId, handle, raw);
      } catch (err) {
        log('error', `delivery: session ${sessionId} failed to flush deferred raw input, dropping what's left`, err);
        return;
      }
    }
  }

  // Throws while the db refuses the write; typeNextMessage retries it first, so the submitted body is never retyped.
  private recordDelivery(sessionId: string): void {
    const messageId = this.unrecordedDeliveries.get(sessionId);
    if (messageId === undefined) return;
    this.queue.markDelivered(messageId);
    this.unrecordedDeliveries.delete(sessionId);
    this.recordSubmittedDigest({ sessionId, messageId });
    this.announceDelivered(sessionId, messageId);
  }

  // The digest of what the hook reports, under the CLI session id it names. Never throws into the hook handler.
  private recordPromptDigest(sessionId: string, event: { session_id: string; user_prompt?: string; prompt?: string }): void {
    const prompt = event.user_prompt ?? event.prompt;
    if (prompt === undefined) return;
    try {
      this.deliveryReconciler.recordPromptTaken({ sessionId, cliSessionId: event.session_id.toLowerCase(), prompt });
    } catch (err) {
      log('error', `delivery: the digest of a submitted prompt could not be recorded for CLI session ${event.session_id}`, err);
    }
  }

  private recordSubmittedDigest({ sessionId, messageId }: { sessionId: string; messageId: string }): void {
    const body = this.queue.getById(messageId)?.body;
    if (body === undefined) return;
    try {
      this.deliveryReconciler.recordSubmission({ messageId, sessionId, body });
    } catch (err) {
      log('error', `delivery: the digest of message ${messageId} could not be recorded for session ${sessionId}`, err);
    }
  }

  // The submitted message left the target idle: unless its digest shows in the hook record or the transcript, it is queued
  // again, once, to be typed behind the READY phase the caller enters next. A target whose transcript is unknown offers
  // no proof either way, so its message is left as delivered.
  private reconcileUnstartedTurn(sessionId: string, messageId: string): void {
    try {
      const transcriptTail = this.readTrustedTranscriptTail(sessionId);
      const isTranscriptKnown = transcriptTail !== undefined;
      if (!isTranscriptKnown) return;
      const verdict = this.deliveryReconciler.judgeSubmission({
        messageId,
        cliSessionId: this.currentCliSessionIdOf(sessionId),
        transcriptDigestsSince: (since) => promptDigestsInTranscript({ tail: transcriptTail, since }),
      });
      if (verdict === 'redeliver') this.queue.requeueDelivered(messageId);
    } catch (err) {
      log('error', `delivery: session ${sessionId} could not reconcile message ${messageId}`, err);
    }
  }

  // The tail of the session's own trusted transcript; undefined when none is known, trusted or readable.
  private readTrustedTranscriptTail(sessionId: string): string | undefined {
    const transcriptPath = this.transcriptPaths.get(sessionId);
    if (transcriptPath === undefined || !isTrustedTranscriptPath(transcriptPath) || !this.isTranscriptOfSession(sessionId, transcriptPath)) return undefined;
    const resolvedPath = existsSync(transcriptPath) ? realpathSync(transcriptPath) : transcriptPath;
    return this.isTranscriptOfSession(sessionId, resolvedPath) ? readTranscriptTail(resolvedPath) : undefined;
  }

  // A failing listener (e.g. a WS client on a closing socket) is not a delivery failure: it never feeds the retry.
  private announceDelivered(sessionId: string, messageId: string): void {
    try {
      this.deps.bus.emit({ type: 'message.delivered', sessionId, messageId });
    } catch (err) {
      log('error', `delivery: session ${sessionId} delivered message ${messageId}, but a message.delivered listener failed`, err);
    }
  }

  // A body the CLI may have held for review, with no turn started: whatever notice it drew (unknown wording, hidden by the
  // terminal width), the composer may still hold it, so the queue stays gated one more step and nothing is pressed.
  private stopAwaitingTurnStart(sessionId: string): void {
    const { phase } = this.deliveryOf(sessionId);
    const handle = this.liveHandle(sessionId);
    const isUnprovenReview = phase.name === 'submitted' && handle !== undefined && this.mayDrawReviewNotice(phase.messageId);
    if (isUnprovenReview) {
      const release = this.schedule(sessionId, REVIEW_UNCONFIRMED_RELEASE_MS, () => this.releaseUnconfirmedReview(sessionId));
      this.enter(sessionId, {
        name: 'reviewing', messageId: phase.messageId, handle, stage: 'exhausted', confirmations: 0, isDeliveryRecorded: true,
        deferredRaw: [], isNoticeRedrawn: false, isGeneratingSeen: false, isHumanInterruptPassedThrough: false,
      }, release);
      return;
    }
    if (phase.name === 'submitted') this.reconcileUnstartedTurn(sessionId, phase.messageId);
    this.enter(sessionId, READY);
    this.advance(sessionId);
  }

  // activeHandleBySessionId (not this.handles) is the cross-instance source of truth: a resume on a fresh
  // SessionService retires this instance's handle there, even though this.handles never learns about it.
  private liveHandle(sessionId: string): HarnessHandle | undefined {
    const handle = this.handles.get(sessionId);
    const isLive = handle !== undefined && activeHandleBySessionId.get(sessionId) === handle;
    return isLive ? handle : undefined;
  }

  private deliveryOf(sessionId: string): Delivery {
    return this.deliveries.get(sessionId) ?? { phase: READY, failedAttempts: 0 };
  }

  // The only place a delivery timer is replaced, so a session never has more than one.
  private enter(sessionId: string, phase: DeliveryPhase, timer?: ReturnType<typeof setTimeout>): void {
    clearTimeout(this.deliveries.get(sessionId)?.timer);
    this.deliveries.set(sessionId, { phase, timer, failedAttempts: 0 });
  }

  private stopDelivery(sessionId: string): void {
    clearTimeout(this.deliveries.get(sessionId)?.timer);
    this.deliveries.delete(sessionId);
  }

  private schedule(sessionId: string, delayMs: number, step: () => void): ReturnType<typeof setTimeout> {
    return setTimeout(() => this.guarded(sessionId, step), delayMs);
  }

  // The one error boundary of delivery: a throwing step keeps its phase and its message queued.
  private guarded(sessionId: string, step: () => void): void {
    try {
      step();
    } catch (err) {
      this.retryAfterFailure(sessionId, err);
    }
  }

  private retryAfterFailure(sessionId: string, err: unknown): void {
    const delivery = this.deliveryOf(sessionId);
    const failedAttempts = delivery.failedAttempts + 1;
    const isNewFailureStreak = failedAttempts === 1;
    if (isNewFailureStreak) {
      log('error', `delivery: session ${sessionId} failed, its message stays queued`, err);
      this.announceError(sessionId, new OpenFleetError('delivery_failed', 'the message could not be delivered and stays queued.', { hint: 'the daemon retries on its own; reopen the session if it keeps failing.' }), 'delivery failed');
    }
    // Past the last fast retry the machine parks on the slow PARKED_RETRY_MS; a state transition advances it sooner.
    const isParked = failedAttempts > MAX_DELIVERY_RETRIES;
    const retryDelayMs = isParked ? PARKED_RETRY_MS : DELIVERY_RETRY_MS;
    const retry = this.handles.has(sessionId) ? this.schedule(sessionId, retryDelayMs, () => this.advance(sessionId)) : undefined;
    clearTimeout(delivery.timer);
    this.deliveries.set(sessionId, { ...delivery, timer: retry, failedAttempts });
  }

  // The reason is decided by who asked for the close. A close nobody asked for (the process died on its own) is a
  // harness exit only when it failed, and so is the exit of a CLI that ended its own session; a user's own close is never a failure.
  private reasonOfProcessExit(sessionId: string, exitCode: number | undefined): SessionCloseReason | undefined {
    const isFailureExit = exitCode !== undefined && exitCode !== 0;
    const cause = this.closeCauses.get(sessionId);
    if (cause === 'shutdown') return this.reasonOfRequestedClose(sessionId);
    if (cause === 'session_end') return isFailureExit ? 'harness_exit' : 'closed_by_user';
    const isCloseRequested = this.deliveryOf(sessionId).phase.name === 'closing' || this.idsClosingByParent.has(sessionId);
    if (isCloseRequested) return 'closed_by_user';
    return isFailureExit ? 'harness_exit' : undefined;
  }

  // A close with no process exit to read (nothing to kill): the reason is only who asked.
  private reasonOfRequestedClose(sessionId: string): SessionCloseReason {
    const isTheShutdownsOwnClose = this.closeCauses.get(sessionId) === 'shutdown' && !this.idsClosingOnRequest.has(sessionId);
    return isTheShutdownsOwnClose ? 'daemon_shutdown' : 'closed_by_user';
  }

  // Best effort: an announcement that cannot be built or sent never stops the launch, close or delivery flow that raised it.
  // Returns the ref the watchers received, when the error is internal and so was logged under one.
  private announceError(sessionId: string, error: OpenFleetError, where: string): string | undefined {
    const describe = this.deps.describeError;
    if (!describe) return undefined;
    try {
      const envelope = describe(error, { sessionId, where });
      this.deps.bus.emit({ type: 'error', sessionId, scope: 'broadcast', error: envelope });
      return envelope.id;
    } catch (announceFailure) {
      log('warn', `${where}: the error event could not be broadcast`, { code: (announceFailure as { code?: string }).code });
      return undefined;
    }
  }

  private announceClosure(sessionId: string, { exitCode, reason, failure }: SessionClosure): void {
    const failureCode = reason && FAILURE_CODE_BY_CLOSE_REASON[reason];
    if (!failureCode) return;
    const error = isNamedLaunchFailure(failure) ? failure
      : failureCode === 'harness_exited'
        ? this.harnessExitedError(sessionId, exitCode)
        : new OpenFleetError(failureCode, `session closed: ${reason}${exitCode === undefined ? '' : ` (exit code ${exitCode})`}`, { cause: failure });
    const watchersRef = this.announceError(sessionId, error, `session closed: ${reason}`);
    if (watchersRef) rememberLoggedRef(failure, watchersRef); // the REST answer for the same failure reuses this ref instead of logging again
  }

  // The one record of a launch failure: describeError logs an internal failure with its cause and the ref the client receives;
  // a named failure is not internal and an unwired describeError logs nothing, so the launch logs those itself.
  private logLaunchFailure(message: string, failure: unknown): void {
    const isLoggedByDescribeError = this.deps.describeError !== undefined && !isNamedLaunchFailure(failure);
    if (!isLoggedByDescribeError) log('error', message, failure);
  }

  // harness_exited is not an internal kind (its message reaches the client), so the daemon logs it itself, once.
  private harnessExitedError(sessionId: string, exitCode: number | undefined): OpenFleetError {
    const wasKilledBySignal = exitCode !== undefined && exitCode > SIGNAL_EXIT_CODE_BASE;
    const launchedAt = this.launchedAtBySessionId.get(sessionId);
    const exitedRightAfterLaunch = launchedAt !== undefined && this.now() - launchedAt < EARLY_EXIT_WINDOW_MS;
    const exitDescription = exitCode === undefined ? '' : ` (exit code ${exitCode})`;
    log('error', `session ${sessionId}: the agent process ended abnormally${exitDescription}${exitedRightAfterLaunch ? ' right after launch' : ''}`, undefined, { code: 'harness_exited', sessionId });
    if (wasKilledBySignal) return new OpenFleetError('harness_exited', `the agent process was killed (signal ${exitCode - SIGNAL_EXIT_CODE_BASE}).`, { hint: REOPEN_HINT });
    if (exitedRightAfterLaunch) return new OpenFleetError('harness_exited', `the agent process exited right after launch${exitDescription}.`, { hint: CLI_NOT_FOUND_HINT });
    return new OpenFleetError('harness_exited', `the agent process exited${exitDescription}.`, { hint: REOPEN_HINT });
  }

  // A launch that fails on a row already closed (an ordinary reopen, a shutdown row a transition rolled back) leaves markClosed
  // nothing to do: the row is rewritten here so live clients and a fresh snapshot agree on the failed close.
  private rewriteClosedRowAsFailedLaunch(sessionId: string, closure: SessionClosure): void {
    this.repo.failClosedRow(sessionId, new Date().toISOString(), { closeReason: closure.reason });
    this.deps.bus.emit({ type: 'session.closed', sessionId, reason: closure.reason });
    this.announceClosure(sessionId, closure);
  }

  private closeAfterFailedLaunch(sessionId: string, closure: SessionClosure): void {
    const isRowAlreadyClosed = this.repo.get(sessionId)?.state === 'closed';
    this.markClosed(sessionId, closure);
    if (isRowAlreadyClosed) this.rewriteClosedRowAsFailedLaunch(sessionId, closure);
  }

  private markClosed(sessionId: string, closure: SessionClosure): void {
    const { exitCode, reason } = closure;
    this.clearResumeTimer(sessionId);
    this.clearLaunchWatchdog(sessionId);
    this.sessionsFailedToStart.delete(sessionId);
    this.disarmInterruptWatch(sessionId);
    this.releaseTranscript(sessionId);
    this.dropPendingRecording(sessionId);
    this.modelSwitchesAwaitingRelaunch.delete(sessionId);
    this.resolvedModelBeforeSameAliasRelaunch.delete(sessionId);
    this.stopDelivery(sessionId);
    this.forgetHumanDraft(sessionId);
    this.pendingRelaunches.delete(sessionId);
    this.unfinishedTurns.delete(sessionId);
    this.toolCompletions.forget(sessionId);
    this.releaseClearHold(sessionId);
    this.clearStartedAt.delete(sessionId);
    const isClosingForShutdown = this.idsClosingForDaemonShutdown.delete(sessionId);
    this.closeCauses.delete(sessionId);
    this.idsClosingOnRequest.delete(sessionId);
    this.cancelSessionEndGraces.get(sessionId)?.();
    const session = this.repo.get(sessionId);
    if (!session || session.state === 'closed') { this.idsClosingByParent.delete(sessionId); this.launchedAtBySessionId.delete(sessionId); return; }
    // Revoked, not just marked closed, in the same write as the state change: a subprocess the agent left
    // behind, or anyone who read the token (MAJ-03), must not go on calling the hook or MCP surface as this
    // session once it is closed — defence in depth alongside byHookToken/byMcpToken's own state filter,
    // which is what actually protects a row a pre-patch build already left closed. reopen() issues its own
    // fresh pair on the way back up (resumeOne), so this never collides with that rotation.
    const isFailedStart = closure.reason === 'resume_timeout' || closure.reason === 'launch_failed'; // a start that failed stays closed: no boot retries it
    const closedByDaemonShutdown = isClosingForShutdown && !isFailedStart;
    const closedAt = new Date().toISOString();
    this.repo.setClosed(sessionId, exitCode, closedAt, newToken(), newToken(), { closedByDaemonShutdown, closeReason: reason });
    this.handles.delete(sessionId);
    activeHandleBySessionId.delete(sessionId);
    try {
      this.deps.bus.emit({ type: 'session.closed', sessionId, ...(exitCode !== undefined && { exitCode }), ...(reason && { reason }) });
      this.announceClosure(sessionId, closure);
    } finally {
      this.idsClosingByParent.delete(sessionId);
      this.launchedAtBySessionId.delete(sessionId);
      this.lookForLeftoverProcessesOf(session, closedAt);
    }
  }

  private lookForLeftoverProcessesOf({ id, directory, branch, parentId }: Session, closedAt: string): void {
    try {
      this.deps.leftoverProcesses?.onSessionClosed({ id, directory, branch, parentId, closedAt });
    } catch (err) {
      log('warn', `session ${id}: looking for the processes it left behind failed`, err);
    }
  }

  // Boot resume and reopen both call this, but only reopen acts on the outcome: boot resume keeps its
  // existing "log and mark closed" behaviour for one bad row so the rest of the fleet still comes up.
  private resumeOne(session: Session, { isConversationFresh = false }: { isConversationFresh?: boolean } = {}): { launched: true } | { launched: false; reason: string; failure?: unknown } {
    this.assertNotShuttingDown();
    const tokens = this.repo.tokens(session.id);
    if (!tokens) return { launched: false, reason: 'session has no stored tokens' }; // defensive: every session row carries its tokens
    let harness: Harness;
    try {
      harness = this.harnessFor(session.harness);
    } catch (err) {
      if (!(err instanceof UnknownHarnessError)) throw err;
      this.logLaunchFailure(`resumeOne: session ${session.id} cannot resume`, err);
      this.closeAfterFailedLaunch(session.id, { reason: 'launch_failed', failure: err });
      return { launched: false, reason: err.message, failure: err };
    }
    const launchDirectory = this.realDirectoryOf(session.directory);
    const refusal = this.refusalOfRestart({ session, launchDirectory });
    if (refusal) {
      this.logLaunchFailure(`resumeOne: session ${session.id} is refused by its harness`, refusal);
      this.closeAfterFailedLaunch(session.id, { reason: 'launch_failed', failure: refusal });
      return { launched: false, reason: refusal.message, failure: refusal };
    }
    this.warnIfPermissiveSettings(harness, session.directory);
    const permissionMode = this.resolveResumePermissionMode(session);
    // A daemon crash can leave the pre-restart process alive for a moment in its orphaned PTY (ponytail:
    // it can still touch files on disk until it actually exits — persisting the PTY pid and killing its
    // process group on resume would close that window, but the DB row has no pid column yet). Rotating
    // both tokens before launch means its late hooks 404/no-op and its MCP bearer gets 401 immediately,
    // rather than letting it act as the resumed session.
    const hookToken = newToken();
    const mcpToken = newToken();
    this.repo.setTokens(session.id, hookToken, mcpToken);
    this.startFailureDetails.delete(session.id);
    const hasFailedReadiness = this.repo.get(session.id)?.readiness === 'failed';
    if (hasFailedReadiness) this.repo.clearReadiness(session.id);
    this.startPendingRecording(session.id, session.model);
    let handle: HarnessHandle;
    let isNewConversationAnnounced = false;
    let freshStartNotice: string | undefined;
    const readDirectoriesToResume = this.readDirectoriesToResumeOf(session.id);
    try {
      const conversation = isConversationFresh ? { cliSessionId: newId(), isResumed: false, isNewConversationAnnounced: false } : this.conversationToLaunch({ session, harness, launchDirectory });
      const freshStart = isConversationFresh ? this.freshStartSeedOf(session) : undefined;
      const seededPrompt = freshStart ? freshStart.seededPrompt : this.plainLaunchPromptOf(session, conversation);
      handle = harness.start({
        sessionId: session.id,
        cliSessionId: conversation.cliSessionId,
        seededPrompt,
        directory: launchDirectory,
        ...readDirectoriesToResume,
        model: session.model,
        effort: session.effort,
        configDir: this.repo.configDirOf(session.id),
        hookUrl: `${this.deps.baseUrl}/hooks/${hookToken}`,
        mcpUrl: `${this.deps.baseUrl}/mcp`,
        mcpToken,
        displayName: `${session.emoji} ${session.name}`,
        permissionMode,
        resuming: conversation.isResumed,
      });
      isNewConversationAnnounced = conversation.isNewConversationAnnounced;
      if (freshStart) {
        this.rememberFreshConversation(session.id, conversation.cliSessionId);
        freshStartNotice = freshStart.notice;
      }
    } catch (err) {
      // The launch builder refuses to resume with a missing/invalid session id (it would otherwise open
      // the CLI's interactive picker inside the PTY) — close this one row and keep resuming the rest of
      // the fleet rather than letting one bad row abort resumeAll for every other session.
      this.logLaunchFailure(`resumeOne: session ${session.id} failed to launch`, err);
      this.closeAfterFailedLaunch(session.id, { reason: 'launch_failed', failure: err });
      return { launched: false, reason: (err as Error).message, failure: err };
    }
    this.handles.set(session.id, handle);
    activeHandleBySessionId.set(session.id, handle);
    handle.onData((data) => {
      if (activeHandleBySessionId.get(session.id) !== handle) return;
      this.appendOutput(session.id, data);
      this.deps.bus.emit({ type: 'session.output', sessionId: session.id, data });
    });
    this.watchProcessExit(session.id, handle);
    this.armResumeTimeout(session.id, handle);
    if (isNewConversationAnnounced) this.announceNewConversation(session.id, NEW_CONVERSATION_NOTICE);
    if (freshStartNotice) this.announceNewConversation(session.id, freshStartNotice);
    // The DB write is last: if it throws, the handle is already fully wired (onExit + resume timeout),
    // so resumeAll's catch can close this row via markClosed without leaving an untracked process behind.
    const startingSince = new Date().toISOString();
    this.repo.setState(session.id, 'starting', startingSince);
    this.deps.bus.emit({ type: 'session.state', sessionId: session.id, state: 'starting', stateSince: startingSince });
    this.hideResolvedModelUntilThisLaunchAnswers(session.id);
    return { launched: true };
  }

  // A manager that starts a conversation from nothing (an imported manager's first start, or a lost conversation) is handed its
  // whole mission as its first prompt, like a freshly created one. A mission above the maximum is never put on the command line.
  private missionToSeed(sessionId: string): string | undefined {
    const mission = this.deps.missionOf?.(sessionId)?.trim();
    if (!mission) return undefined;
    const isAboveMaximum = Buffer.byteLength(mission, 'utf8') > MAX_MISSION_BYTES;
    if (isAboveMaximum) {
      log('warn', `session ${sessionId}: the mission is above ${MAX_MISSION_BYTES} bytes, it is not given as the first prompt`);
      return undefined;
    }
    const profileRecall = this.deps.profileRecallOf?.(sessionId) ?? '';
    const firstPrompt = profileRecall === '' ? mission : `${profileRecall}\n\n${mission}`;
    this.seededPromptBySessionId.set(sessionId, firstPrompt);
    return firstPrompt;
  }

  // Only a manager that starts a conversation from nothing is handed a prompt again: a plain resume never replays the brief of any other session.
  private plainLaunchPromptOf(session: Session, conversation: { isResumed: boolean }): string | undefined {
    const isManagerStartingFromNothing = session.role === MANAGER_ROLE && !conversation.isResumed;
    return isManagerStartingFromNothing ? this.missionToSeed(session.id) : undefined;
  }

  // A fresh start replays the mission of a manager and the brief any other session was created with, when one is stored and fits
  // on the command line; the notice tells the terminal which of the three cases it is.
  private freshStartSeedOf(session: Session): { seededPrompt: string | undefined; notice: string } {
    if (session.role === MANAGER_ROLE) {
      const mission = this.missionToSeed(session.id);
      return mission === undefined ? { seededPrompt: undefined, notice: FRESH_START_WITHOUT_PROMPT_NOTICE } : { seededPrompt: mission, notice: FRESH_START_NOTICE };
    }
    const brief = this.repo.seededPrompt(session.id)?.trim();
    if (!brief) return { seededPrompt: undefined, notice: FRESH_START_WITHOUT_PROMPT_NOTICE };
    const isAboveMaximum = Buffer.byteLength(brief, 'utf8') > MAX_MISSION_BYTES;
    if (isAboveMaximum) {
      log('warn', `session ${session.id}: the brief is above ${MAX_MISSION_BYTES} bytes, it is not given as the first prompt`);
      return { seededPrompt: undefined, notice: FRESH_START_PROMPT_TOO_LARGE_NOTICE };
    }
    this.seededPromptBySessionId.set(session.id, brief);
    return { seededPrompt: brief, notice: FRESH_START_NOTICE };
  }

  // The CLI exits with code 1 on a conversation it has no file for, which would close the session on every
  // relaunch. A conversation that is gone gets a fresh one under a new id, recorded at once so the next relaunch
  // resumes it; the launch id is never the fallback (it would silently undo a /clear). A conversation that never
  // got a prompt has no file either, and nothing was lost: it is launched again under its own id, without notice.
  // A conversation the harness cannot inspect is resumed as stored: only a file that is not there proves it gone.
  private conversationToLaunch({ session, harness, launchDirectory }: { session: Session; harness: Harness; launchDirectory: string }): { cliSessionId: string; isResumed: boolean; isNewConversationAnnounced: boolean } {
    const currentCliSessionId = this.currentCliSessionIdOf(session.id);
    const presence = harness.conversationExists?.({ sessionId: session.id, cliSessionId: currentCliSessionId, directory: launchDirectory, configDir: this.repo.configDirOf(session.id) }) ?? 'present';
    if (presence === 'present') return { cliSessionId: currentCliSessionId, isResumed: true, isNewConversationAnnounced: false };
    if (presence === 'unknown') {
      log('warn', `resume: conversation state unknown, resuming the stored one: session ${session.id}, conversation ${currentCliSessionId}`);
      return { cliSessionId: currentCliSessionId, isResumed: true, isNewConversationAnnounced: false };
    }
    const isConversationLost = this.repo.isCurrentConversationPrompted(session.id);
    if (!isConversationLost) return { cliSessionId: currentCliSessionId, isResumed: false, isNewConversationAnnounced: false };
    const freshCliSessionId = newId();
    this.repo.setCliSessionId(session.id, freshCliSessionId);
    this.repo.setCurrentConversationPrompted(session.id, false);
    log('warn', `resume: conversation not found: session ${session.id}, missing ${currentCliSessionId}, started ${freshCliSessionId}`);
    return { cliSessionId: freshCliSessionId, isResumed: false, isNewConversationAnnounced: true };
  }

  private rememberFreshConversation(sessionId: string, cliSessionId: string): void {
    this.repo.setCliSessionId(sessionId, cliSessionId);
    this.repo.setCurrentConversationPrompted(sessionId, false);
  }

  // A failing listener (e.g. a WS client on a closing socket) must not undo a launch that already happened.
  private announceNewConversation(sessionId: string, notice: string): void {
    this.appendOutput(sessionId, notice);
    try {
      this.deps.bus.emit({ type: 'session.output', sessionId, data: notice });
    } catch (err) {
      log('error', `resume: session ${sessionId} started a new conversation, but a session.output listener failed`, err);
    }
  }

  // Read-only, best-effort informational signal: a worktree can carry a .claude settings file with a
  // permission bypass, but launchConfig's `--setting-sources user` (AUD-28) keeps claude-cli from ever
  // loading it, so this can no longer let a session skip the daemon's own approval gate. Only claude-cli
  // would otherwise read those settings, so a harness that offers no such check (the 'fake' one) is never inspected.
  private warnIfPermissiveSettings(harness: Harness, directory: string): void {
    const warning = harness.findProjectSettingsWarning?.(directory);
    if (warning) console.warn(`session directory ${directory} has permissive Claude settings, but OpenFleet ignores project settings: ${warning}`);
  }

  private resolveResumePermissionMode(session: Session): PermissionMode | undefined {
    // session.permissionMode already went through normalizePermissionMode() once in the repository
    // mapper, which discards whether the raw column value was recognized — re-read the raw column here
    // so the resume path can still warn on an unrecognized value the repository silently turned into undefined.
    const raw = this.repo.rawPermissionMode(session.id);
    const { mode, wasRecognized } = normalizePermissionMode(raw);
    if (!wasRecognized) log('warn', `resumeOne: session ${session.id} has an unrecognized permission_mode "${raw}", resuming without --permission-mode`);
    return mode;
  }

  /** Refuses with harness_binary_broken when the harness binary fails `--version`; callers that check other things first use it to fail before any await-sensitive window. */
  async assertHarnessHealthy(harnessId: string): Promise<void> {
    const probe = this.preflightBinary(this.harnessFor(harnessId));
    if (probe) await probe;
  }

  // Synchronous while the answer is cached: create() keeps its no-await window for callers that already warmed the cache.
  private preflightBinary(harness: Harness): Promise<void> | undefined {
    const path = harness.binaryPath?.();
    if (path === undefined) return undefined;
    const cached = this.binaryHealth.cached(path);
    if (cached) {
      this.acceptOrRefuseBinary(cached);
      return undefined;
    }
    return this.binaryHealth.check(path).then((health) => this.acceptOrRefuseBinary(health));
  }

  private acceptOrRefuseBinary(health: BinaryHealth): void {
    if (!health.ok) {
      log('warn', 'harness binary fails its version check', undefined, { code: 'harness_binary_broken', path: health.path, stderr: health.stderr });
      throw brokenBinaryError(health);
    }
    log('info', `spawning with harness binary ${health.path} version ${health.version}`);
  }

  private isLaunchWatched(): boolean {
    return this.deps.launchOutputTimeoutMs !== undefined;
  }

  private noteOutputReceived(sessionId: string): void {
    if (!this.isLaunchWatched() || this.sessionsWithOutput.has(sessionId)) return;
    this.sessionsWithOutput.add(sessionId);
    this.markReady(sessionId);
  }

  private markReady(sessionId: string): void {
    const session = this.repo.get(sessionId);
    const hasFailedToStart = session?.readiness === 'failed' && session.readinessReason === 'no_start_signal';
    if (session?.readiness === 'ready' || hasFailedToStart) return;
    this.repo.setReadiness(sessionId, { readiness: 'ready' });
    this.deps.bus.emit({ type: 'session.updated', session: this.repo.get(sessionId)! });
  }

  private armLaunchWatchdog(sessionId: string, handle: HarnessHandle): void {
    const timeoutMs = this.deps.launchOutputTimeoutMs;
    if (timeoutMs === undefined) return;
    clearTimeout(this.launchWatchdogs.get(sessionId));
    this.launchWatchdogs.set(sessionId, setTimeout(() => this.judgeLaunchOutput(sessionId, handle), timeoutMs));
  }

  private clearLaunchWatchdog(sessionId: string): void {
    clearTimeout(this.launchWatchdogs.get(sessionId));
    this.launchWatchdogs.delete(sessionId);
    this.sessionsWithOutput.delete(sessionId);
  }

  private judgeLaunchOutput(sessionId: string, handle: HarnessHandle): void {
    const isStillThisLaunch = activeHandleBySessionId.get(sessionId) === handle;
    if (!isStillThisLaunch) return;
    const isSessionBeingClosed = this.shuttingDown || this.isCloseRequested(sessionId);
    if (isSessionBeingClosed) return;
    const hasReportedItsStart = this.repo.get(sessionId)?.state !== 'starting';
    const hasSignOfLife = hasReportedItsStart || this.sessionsWithOutput.has(sessionId) || handle.probeTranscriptProgress?.() !== undefined;
    if (hasSignOfLife) {
      this.markReady(sessionId);
      return;
    }
    this.failLaunchWithoutOutput(sessionId, handle);
  }

  private failLaunchWithoutOutput(sessionId: string, stalledHandle: HarnessHandle): void {
    const session = this.repo.get(sessionId)!;
    const willRetry = this.repo.launchRetriesOf(sessionId) < MAX_AUTOMATIC_LAUNCH_RETRIES;
    this.repo.setReadiness(sessionId, { readiness: 'failed', reason: 'no_output_at_launch' });
    this.deps.bus.emit({ type: 'session.updated', session: this.repo.get(sessionId)! });
    log('warn', `session ${sessionId} produced no output at launch`, undefined, { code: 'no_output_at_launch', sessionId, willRetry });
    this.notifyParentOfStalledLaunch(session, willRetry);
    if (willRetry) this.relaunchStalledLaunch(session, stalledHandle);
  }

  private notifyParentOfStalledLaunch(session: Session, willRetry: boolean): void {
    if (session.parentId === undefined) return;
    const seconds = Math.round((this.deps.launchOutputTimeoutMs ?? 0) / 1000);
    const followUp = willRetry
      ? 'One automatic relaunch is under way.'
      : 'No further automatic retry: close it and spawn again, or check the harness binary.';
    const stalledLaunchNotice = notice('openfleet')`child session ${sessionNameField(session.name)} (${idField(session.id)}) showed no PTY output and no transcript within ${seconds}s of launch: readiness failed, reason no_output_at_launch. ${fixedText(followUp)}`;
    try {
      this.sendNotice({ sessionId: session.parentId, notice: stalledLaunchNotice });
    } catch (err) {
      log('warn', `session ${session.id}: the parent ${session.parentId} could not be told about the stalled launch`, err);
    }
  }

  // The retry is this session launching again, not a second spawn: it never goes through create_session's duplicate guard.
  private relaunchStalledLaunch(session: Session, stalledHandle: HarnessHandle): void {
    this.repo.incrementLaunchRetries(session.id);
    activeHandleBySessionId.delete(session.id); // detached first: the stalled process's exit must not close the session
    void this.killWithEscalation({ handle: stalledHandle, escalateAfterMs: DEFAULT_CLOSE_ESCALATE_MS, sessionId: session.id });
    this.clearResumeTimer(session.id);
    const harness = this.harnessFor(session.harness);
    const launchDirectory = this.realDirectoryOf(session.directory);
    const refusal = this.refusalOfRestart({ session, launchDirectory });
    if (refusal) {
      this.logLaunchFailure(`relaunch: session ${session.id} is refused by its harness`, refusal);
      this.closeAfterFailedLaunch(session.id, { reason: 'launch_failed', failure: refusal });
      return;
    }
    const hookToken = newToken();
    const mcpToken = newToken();
    this.repo.setTokens(session.id, hookToken, mcpToken);
    let handle: HarnessHandle;
    try {
      handle = harness.start({
        sessionId: session.id, directory: launchDirectory, ...this.readDirectoriesToResumeOf(session.id), model: session.model, effort: session.effort,
        seededPrompt: this.seededPromptBySessionId.get(session.id), configDir: this.repo.configDirOf(session.id),
        hookUrl: `${this.deps.baseUrl}/hooks/${hookToken}`, mcpUrl: `${this.deps.baseUrl}/mcp`, mcpToken,
        displayName: `${session.emoji} ${session.name}`, permissionMode: this.resolveResumePermissionMode(session),
      });
    } catch (err) {
      this.logLaunchFailure(`relaunch: session ${session.id} failed to launch`, err);
      this.closeAfterFailedLaunch(session.id, { reason: 'launch_failed', failure: err });
      return;
    }
    this.handles.set(session.id, handle);
    activeHandleBySessionId.set(session.id, handle);
    handle.onData((data) => {
      if (activeHandleBySessionId.get(session.id) !== handle) return;
      this.noteOutputReceived(session.id);
      this.appendOutput(session.id, data);
      this.deps.bus.emit({ type: 'session.output', sessionId: session.id, data });
    });
    this.watchProcessExit(session.id, handle);
    this.armFirstStartTimeout(session.id, handle);
    this.repo.setReadiness(session.id, { readiness: 'pending' });
    this.deps.bus.emit({ type: 'session.updated', session: this.repo.get(session.id)! });
    this.armLaunchWatchdog(session.id, handle);
  }

  private armResumeTimeout(sessionId: string, handle: HarnessHandle): void {
    this.armStartTimeout(sessionId, handle, this.deps.resumeTimeoutMs ?? DEFAULT_RESUME_TIMEOUT_MS);
  }

  private armFirstStartTimeout(sessionId: string, handle: HarnessHandle): void {
    const harnessTimeoutMs = this.harnessFor(this.require(sessionId).harness).startSignalTimeoutMs;
    const timeoutMs = this.deps.firstStartTimeoutMs ?? harnessTimeoutMs ?? DEFAULT_FIRST_START_TIMEOUT_MS;
    this.armStartTimeout(sessionId, handle, timeoutMs, () => this.failStartSignal(sessionId));
  }

  private failStartSignal(sessionId: string): void {
    const detail = this.startFailureDetailOf(sessionId);
    this.sessionsFailedToStart.add(sessionId);
    this.startFailureDetails.set(sessionId, detail);
    this.repo.setReadiness(sessionId, { readiness: 'failed', reason: 'no_start_signal' });
    log('warn', `session ${sessionId} never signalled its start`, undefined, { code: 'no_start_signal', sessionId });
    this.deps.bus.emit({ type: 'session.updated', session: this.get(sessionId)! });
    this.deps.bus.emit({ type: 'session.failed', sessionId, reason: 'no_start_signal', detail });
  }

  private startFailureDetailOf(sessionId: string): string {
    const drawnText = textDrawnBy(this.outputBuffers.get(sessionId) ?? '');
    const maskedText = maskedSecrets(drawnText);
    return trimToTail(maskedText, START_FAILURE_DETAIL_LIMIT).trim();
  }

  private armStartTimeout(sessionId: string, handle: HarnessHandle, timeoutMs: number, onTimedOut?: () => void): void {
    this.clearResumeTimer(sessionId);
    const timer = setTimeout(() => {
      if (activeHandleBySessionId.get(sessionId) !== handle) return; // already replaced or closed by something else
      onTimedOut?.();
      // Detach first so the handle's own onExit (fired by killWithEscalation below) can't race this
      // timeout's own resume_timeout closure with whatever exit code the harness happens to report.
      activeHandleBySessionId.delete(sessionId);
      void this.killWithEscalation({ handle, escalateAfterMs: DEFAULT_CLOSE_ESCALATE_MS, sessionId }).then(() => {
        // Re-check: killWithEscalation can run for up to DEFAULT_CLOSE_ESCALATE_MS, long enough for another
        // instance sharing this db (a second daemon restart mid-escalation) to resume this same session
        // under a new handle. Our own deletion above already left this slot empty — that's the expected,
        // common case and must still proceed to markClosed; only a handle claimed by someone else means skip.
        if (activeHandleBySessionId.has(sessionId)) return;
        const isClosedOnRequest = this.isCloseRequested(sessionId) && this.closeCauses.get(sessionId) !== 'shutdown';
        const reason = isClosedOnRequest ? this.reasonOfRequestedClose(sessionId) : 'resume_timeout';
        this.markClosed(sessionId, { reason });
      });
    }, timeoutMs);
    this.resumeTimers.set(sessionId, timer);
  }

  private clearResumeTimer(sessionId: string): void {
    const timer = this.resumeTimers.get(sessionId);
    if (timer) clearTimeout(timer);
    this.resumeTimers.delete(sessionId);
  }

  private harnessFor(id: string): Harness {
    const harness = this.deps.harnesses.find((h) => h.id === id);
    if (!harness) throw new UnknownHarnessError(id);
    return harness;
  }

  private require(id: string): Session {
    const session = this.repo.get(id);
    if (!session) throw new Error(`unknown session: ${id}`);
    return session;
  }
}
