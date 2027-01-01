import type { ClaudeHookEvent, SessionState } from '@openfleet/shared';

export type SessionInput =
  // turnContinues: the daemon answered this Stop with a block, so the CLI keeps generating.
  | { kind: 'hook'; event: ClaudeHookEvent; turnContinues?: boolean }
  | { kind: 'permission_resolved' }
  | { kind: 'harness_exit' }
  // Proven by a transcript-tailing watch, not by a hook: Claude Code fires no Stop when Escape cancels a
  // turn, so nothing else ever ends it.
  | { kind: 'transcript_interrupted' };

export function nextState(current: SessionState, input: SessionInput): SessionState {
  if (current === 'closed') return 'closed';
  if (input.kind === 'harness_exit') return 'closed';
  // A request the terminal answered stays decidable: deciding it later says nothing about a turn.
  if (input.kind === 'permission_resolved') return current === 'waiting_permission' ? 'generating' : current;
  if (input.kind === 'transcript_interrupted') return 'idle';
  if (input.turnContinues) return 'generating';
  return stateAfterHook(current, input.event);
}

function stateAfterHook(current: SessionState, event: ClaudeHookEvent): SessionState {
  switch (event.hook_event_name) {
    case 'SessionStart': return isCompaction(event) ? current : 'idle';
    case 'SessionEnd': return 'closed';
    case 'UserPromptSubmit': return 'generating';
    case 'PreToolUse':
    case 'PostToolUse': return 'generating';
    case 'PermissionRequest': return 'waiting_permission';
    case 'Stop': return 'idle';
    case 'Notification': return stateAfterNotification(current, event.notification_type);
  }
}

function stateAfterNotification(current: SessionState, notificationType: string): SessionState {
  if (notificationType === 'permission_prompt') return 'waiting_permission';
  if (notificationType === 'agent_needs_input') return 'waiting_input';
  if (notificationType === 'idle_prompt') return isWaitingOnHuman(current) ? current : 'idle';
  return current;
}

function isWaitingOnHuman(state: SessionState): boolean {
  return state === 'waiting_permission' || state === 'waiting_input';
}

// Claude Code compacts its context on its own, possibly mid-turn, and reports it as a SessionStart.
function isCompaction(event: ClaudeHookEvent): boolean {
  return event.hook_event_name === 'SessionStart' && event.source === 'compact';
}

// /clear ends the CLI's conversation but not its process: the SessionStart with source 'clear' that follows opens the new one.
export function isClear(event: ClaudeHookEvent): boolean {
  return event.hook_event_name === 'SessionEnd' && event.reason === 'clear';
}

// The SessionStart with source 'clear' proves the /clear typed into the composer was processed, whatever state it leaves.
export function startsClearedConversation(event: ClaudeHookEvent): boolean {
  return event.hook_event_name === 'SessionStart' && event.source === 'clear';
}

// A hook that only fires while the CLI waits on its composer proves the last turn is over, even when the
// recorded state already says idle because that turn's UserPromptSubmit never arrived.
export function provesTurnEnded(input: SessionInput): boolean {
  if (input.kind === 'transcript_interrupted') return true;
  if (input.kind !== 'hook' || input.turnContinues) return false;
  const { event } = input;
  if (event.hook_event_name === 'Stop') return true;
  if (event.hook_event_name === 'SessionStart') return !isCompaction(event);
  if (event.hook_event_name !== 'Notification') return false;
  return event.notification_type === 'idle_prompt' || event.notification_type === 'agent_needs_input';
}

export function canDeliverNow(state: SessionState): boolean {
  return state === 'idle' || state === 'waiting_input';
}
