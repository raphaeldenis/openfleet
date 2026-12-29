import type { TriggerFireReason, TriggerFireView } from '@openfleet/shared';

/** The state a trigger is listed under; the daemon records nothing that tells a draft or a paused trigger from one never armed. */
export type TriggerListState = 'needs arming' | 'armed' | 'error';
export type StateFilter = 'all' | TriggerListState;

export const STATE_FILTERS: readonly StateFilter[] = ['all', 'needs arming', 'armed', 'error'];

/** The reasons of a fire that wanted to act and could not; a cooldown or a daily cap is the policy working. */
const FAILURE_REASONS: readonly TriggerFireReason[] = [
  'action_failed', 'breaker_open', 'target_unavailable', 'target_not_eligible', 'playbook_unapproved', 'playbook_unavailable', 'playbook_inputs_invalid',
];

export function isFailedFire(fire: TriggerFireView): boolean {
  const isWaitingForReview = fire.ledgerState === 'needs_review';
  const hasFailureReason = fire.reason !== null && FAILURE_REASONS.includes(fire.reason);
  return isWaitingForReview || hasFailureReason;
}

export function listStateOf({ isArmed, lastFire }: { isArmed: boolean; lastFire: TriggerFireView | undefined }): TriggerListState {
  if (!isArmed) return 'needs arming';
  const hasFailed = lastFire !== undefined && isFailedFire(lastFire);
  return hasFailed ? 'error' : 'armed';
}
