import type { TriggerCondition, TriggerFireReason, TriggerLedgerState, TriggerRun, TriggerWhen } from '@openfleet/shared';

const SESSION_STATE_LABELS = { waiting_permission: 'is waiting for permission', idle: 'is idle', closed_with_error: 'closes with an error' } as const;
const STORE_EVENT_LABELS = { new_matching_rows: 'a row is created', row_updated: 'a row is updated', row_count: 'the row count' } as const;
const CATCH_UP_LABELS = { skip: 'missed slots are skipped', run_once: 'the last missed slot is caught up', run_all: 'the last five missed slots are caught up' } as const;
const OPERATOR_LABELS: Record<TriggerCondition['op'], string> = {
  contains: 'contains', ends_with: 'ends with', eq: '=', exists: 'exists', gt: '>', gte: '≥', lt: '<', lte: '≤', neq: '≠', not_contains: 'does not contain', not_exists: 'does not exist', starts_with: 'starts with',
};

export const LEDGER_STATE_LABELS: Record<TriggerLedgerState, string> = {
  accepted: 'Accepted', attempted: 'Attempted', completed: 'Completed', cancelled: 'Cancelled', needs_review: 'Needs review',
};

export const FIRE_REASON_LABELS: Record<TriggerFireReason, string> = {
  interrupted: 'the daemon stopped during the effect', stale: 'too old', superseded: 'replaced by a newer fire', batched: 'grouped into a batch', disarmed: 'the trigger was no longer armed',
  target_unavailable: 'target unavailable', target_not_eligible: 'target not eligible', cooldown: 'cooldown', daily_cap: 'daily cap reached', breaker_open: 'circuit breaker open',
  chain_depth: 'chain too deep', action_failed: 'the action failed',
  playbook_unapproved: 'playbook not approved as it is', playbook_unavailable: 'playbook not found or outside the project', playbook_inputs_invalid: 'playbook inputs refused',
  playbook_busy: 'playbook already running or run cap reached',
};

/** The WHEN of a trigger as one sentence. */
export function whenText(when: TriggerWhen): string {
  switch (when.source) {
    case 'session_state': {
      const waited = when.minutes === undefined ? '' : ` for ${when.minutes} min`;
      return `A child session ${SESSION_STATE_LABELS[when.state]}${waited}`;
    }
    case 'silent_run': return `A child session is generating with no sign of life for ${when.minutes} min`;
    case 'data_store_query': {
      const isRowCount = when.event === 'row_count';
      const threshold = isRowCount ? ` ${OPERATOR_LABELS[when.op ?? 'eq']} ${String(when.value)}` : '';
      return `In table ${when.storeId}: ${STORE_EVENT_LABELS[when.event]}${threshold}`;
    }
    case 'cron': return `Cron “${when.expression}” (${when.timezone}); ${CATCH_UP_LABELS[when.catchUp]}`;
    case 'integration_records': {
      const keyFilter = when.keyPrefix === undefined ? '' : `; keys ${when.keyPrefix}-*`;
      const statusFilter = when.statuses === undefined ? '' : `; statuses ${when.statuses.join(', ')}`;
      return `Integration ${when.integrationId}: ${when.event}${keyFilter}${statusFilter}`;
    }
  }
}

/** The RUN of a trigger as one sentence; a session or a playbook reads by its name when it is known, by its id otherwise. */
export function runText(run: TriggerRun, { nameById }: { nameById: ReadonlyMap<string, string> }): string {
  const nameOf = (id: string) => nameById.get(id) ?? id;
  switch (run.kind) {
    case 'prompt_manager': return `Prompts ${run.managerId === undefined ? 'the owner manager' : `manager ${nameOf(run.managerId)}`}`;
    case 'notify': return `Notifies: “${run.title}”`;
    case 'prompt_session': return `Prompts session ${nameOf(run.sessionId)}`;
    case 'close_session': return `Closes session ${nameOf(run.sessionId)}`;
    case 'run_playbook': return `Runs playbook ${nameOf(run.playbookId)}`;
  }
}

/** One condition as `field op value`, with its join word when it is not the first. */
export function conditionText(condition: TriggerCondition, { isFirst }: { isFirst: boolean }): string {
  const join = isFirst ? '' : `${condition.join} `;
  const value = condition.rhs === undefined ? '' : ` ${JSON.stringify(condition.rhs)}`;
  return `${join}${condition.lhs} ${OPERATOR_LABELS[condition.op]}${value}`;
}
