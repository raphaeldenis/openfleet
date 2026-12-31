import type { SessionCloseReason } from '@openfleet/shared';
import { closeStatusFor } from './session-close-status';

export interface LifecycleStrip {
  variant: 'error' | 'attention';
  icon: string;
  title: string;
  message: string;
  /** True when the strip is the daemon's answer to a resume, so it is announced even on a session opened already failed. */
  isResumeFailure: boolean;
  /** The code a user quotes in a bug report; present exactly when the strip offers to copy its details. */
  copyableCode?: string;
}

export interface ClosedSessionPresentation {
  /** The one place the situation is explained; absent when a closed session has nothing to act on or explain. */
  strip?: LifecycleStrip;
  /** False when resuming cannot work, because the conversation to resume is gone. */
  isResumeOffered: boolean;
  cardTitle: string;
  /** Only when no strip explains the close, so the same sentence is never shown twice. */
  cardBody?: string;
  cardTone: 'neutral' | 'error';
}

export interface ClosedSessionFacts {
  exitCode?: number | undefined;
  reason?: SessionCloseReason | undefined;
  /** The readable error of a reopen request the daemon refused. */
  resumeRequestError?: string | undefined;
  /** True when that refused request asked for a new conversation ("Reopen"). */
  isFreshStartRequest?: boolean | undefined;
  /** The session's git worktree; a session in a plain folder has none, so its copy names none. */
  worktree?: string | undefined;
}

const NOT_RUNNING_CARD_TITLE = 'Not running';
const CLOSED_CARD_TITLE = 'Closed';
const WORKTREE_KEPT_CARD_BODY = 'Worktree kept · transcript is read-only.';
const READ_ONLY_CARD_BODY = 'Transcript is read-only.';

const RESUME_REQUEST_FAILED_TITLE = 'Resume failed';
const REOPEN_REQUEST_FAILED_TITLE = 'Reopen failed';
const RESUME_TIMED_OUT_STRIP = {
  variant: 'error', icon: '■', title: 'Resume timed out', message: 'The session did not come back in time — try again.', isResumeFailure: true,
  copyableCode: 'resume_timeout',
} satisfies LifecycleStrip;
const LAUNCH_FAILED_STRIP = {
  variant: 'error', icon: '✕', title: 'Agent could not start',
  message: 'The agent could not start — check that the claude CLI is installed and on the PATH the daemon runs with.', isResumeFailure: true,
  copyableCode: 'launch_failed',
} satisfies LifecycleStrip;
const CONVERSATION_NOT_FOUND_STRIP = {
  variant: 'error', icon: '■', title: 'Conversation not found',
  message: 'The transcript for this session is gone; start a new session from its handoff.', isResumeFailure: true,
  copyableCode: 'conversation_not_found',
} satisfies LifecycleStrip;
const DAEMON_STOPPED_STRIP = {
  variant: 'attention', icon: '■', title: 'Daemon stopped', message: 'The daemon stopped — the session resumes when it starts again.', isResumeFailure: false,
} satisfies LifecycleStrip;
const AGENT_EXITED_STRIP = {
  variant: 'error', icon: '■', title: 'Agent process exited',
  message: 'The agent process ended unexpectedly — reopen the session to resume, with prior context if the conversation still exists.', isResumeFailure: false,
  copyableCode: 'harness_exit',
} satisfies LifecycleStrip;

/** Maps what is known about a closed session to the strip that explains it and the card that offers the actions. */
export function closedSessionPresentationFor({ exitCode, reason, resumeRequestError, isFreshStartRequest = false, worktree }: ClosedSessionFacts): ClosedSessionPresentation {
  const isConversationGone = reason === 'conversation_not_found';
  // A refused resume of a lost conversation says less than the loss itself; a refused reopen answers what the user asked for.
  const isRefusalShown = resumeRequestError !== undefined && (!isConversationGone || isFreshStartRequest);
  if (isRefusalShown) {
    const title = isFreshStartRequest ? REOPEN_REQUEST_FAILED_TITLE : RESUME_REQUEST_FAILED_TITLE;
    const strip: LifecycleStrip = { variant: 'error', icon: '✕', title, message: resumeRequestError, isResumeFailure: true };
    return { strip, isResumeOffered: !isConversationGone, cardTitle: NOT_RUNNING_CARD_TITLE, cardTone: 'error' };
  }
  if (reason === 'resume_timeout') return { strip: RESUME_TIMED_OUT_STRIP, isResumeOffered: true, cardTitle: NOT_RUNNING_CARD_TITLE, cardTone: 'error' };
  if (reason === 'launch_failed') return { strip: LAUNCH_FAILED_STRIP, isResumeOffered: true, cardTitle: NOT_RUNNING_CARD_TITLE, cardTone: 'error' };
  if (reason === 'conversation_not_found') return { strip: CONVERSATION_NOT_FOUND_STRIP, isResumeOffered: false, cardTitle: NOT_RUNNING_CARD_TITLE, cardTone: 'error' };
  if (reason === 'daemon_shutdown') return { strip: DAEMON_STOPPED_STRIP, isResumeOffered: true, cardTitle: CLOSED_CARD_TITLE, cardTone: 'neutral' };

  const status = closeStatusFor(exitCode);
  const cardTitle = status.kind === 'unknown' ? CLOSED_CARD_TITLE : `${CLOSED_CARD_TITLE} · exit ${status.exitCode}`;
  const isFailedExitNobodyAskedFor = status.kind === 'failed' && reason !== 'closed_by_user';
  const isHarnessExit = reason === 'harness_exit' || isFailedExitNobodyAskedFor;
  if (isHarnessExit) return { strip: AGENT_EXITED_STRIP, isResumeOffered: true, cardTitle, cardTone: 'error' };
  const cardBody = worktree === undefined ? READ_ONLY_CARD_BODY : WORKTREE_KEPT_CARD_BODY;
  return { isResumeOffered: true, cardTitle, cardBody, cardTone: 'neutral' };
}
