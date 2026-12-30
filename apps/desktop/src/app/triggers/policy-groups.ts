import { TRIGGER_BACKLOG_POLICIES, TRIGGER_BATCH_MODES, TRIGGER_CRON_CATCH_UPS, type TriggerPolicy } from '@openfleet/shared';
import type { TriggerView } from '../core/playbook-trigger-views';
import type { TriggerEditDraft } from './trigger-edit-draft';

export interface PolicyOption {
  value: string;
  label: string;
  tip: string;
  isStored: boolean;
  /** The draft of the editor with this option chosen; nothing when the editor cannot rebuild the part it lives in. */
  chosenIn: ((draft: TriggerEditDraft) => TriggerEditDraft) | undefined;
}

export interface PolicyGroup {
  name: string;
  options: PolicyOption[];
}

/** The age the daemon gives a discard_stale backlog that states none. */
const DEFAULT_STALE_MINUTES = 60;

const BATCH_MODE_WORDS: Record<TriggerPolicy['batchMode'], { label: string; tip: string }> = {
  per_event: { label: 'skip during cooldown', tip: 'A fire during the cooldown is dropped.' },
  per_batch: { label: 'batch during cooldown', tip: 'Fires during the cooldown become one fire when it ends.' },
};

const BACKLOG_WORDS: Record<TriggerPolicy['backlogPolicy'], { label: string; tip: string }> = {
  fire_all: { label: 'replay all', tip: 'Every fire left waiting by a stopped daemon runs.' },
  fire_latest_only: { label: 'replay the latest only', tip: 'Only the newest fire left waiting by a stopped daemon runs.' },
  discard_stale: { label: 'drop stale fires', tip: 'Fires left waiting by a stopped daemon run unless they are too old.' },
};

const CATCH_UP_WORDS: Record<(typeof TRIGGER_CRON_CATCH_UPS)[number], { label: string; tip: string }> = {
  skip: { label: 'skip missed', tip: 'Missed slots are ignored.' },
  run_once: { label: 'run the last missed', tip: 'Only the latest missed slot runs.' },
  run_all: { label: 'run up to 5 missed', tip: 'The newest missed slots run, five at most.' },
};

function ageLimitOf({ backlogMaxAgeMinutes }: TriggerPolicy, backlogPolicy: TriggerPolicy['backlogPolicy']): string {
  const staleDefault = backlogPolicy === 'discard_stale' ? DEFAULT_STALE_MINUTES : undefined;
  const minutes = backlogMaxAgeMinutes ?? staleDefault;
  return minutes === undefined ? '' : ` A fire older than ${minutes} minutes is dropped.`;
}

function batchModeGroupOf({ policy }: TriggerView): PolicyGroup {
  const options = TRIGGER_BATCH_MODES.map((batchMode) => ({
    value: batchMode, ...BATCH_MODE_WORDS[batchMode], isStored: batchMode === policy.batchMode,
    chosenIn: (draft: TriggerEditDraft) => ({ ...draft, batchMode }),
  }));
  return { name: 'Batch mode', options };
}

function backlogGroupOf({ policy }: TriggerView): PolicyGroup {
  const options = TRIGGER_BACKLOG_POLICIES.map((backlogPolicy) => ({
    value: backlogPolicy, label: BACKLOG_WORDS[backlogPolicy].label, tip: BACKLOG_WORDS[backlogPolicy].tip + ageLimitOf(policy, backlogPolicy), isStored: backlogPolicy === policy.backlogPolicy,
    chosenIn: (draft: TriggerEditDraft) => ({ ...draft, backlogPolicy }),
  }));
  return { name: 'Backlog', options };
}

function catchUpGroupOf({ when }: TriggerView, { canRebuildWhen }: { canRebuildWhen: boolean }): PolicyGroup[] {
  if (when.source !== 'cron') return [];
  const options = TRIGGER_CRON_CATCH_UPS.map((catchUp) => ({
    value: catchUp, ...CATCH_UP_WORDS[catchUp], isStored: catchUp === when.catchUp,
    chosenIn: canRebuildWhen ? (draft: TriggerEditDraft) => ({ ...draft, when: { ...draft.when!, catchUp } }) : undefined,
  }));
  return [{ name: 'Catch-up', options }];
}

/** The settings of a trigger that are a choice among a few values, as the daemon defines them. */
export function policyGroupsOf(trigger: TriggerView, opened: TriggerEditDraft): PolicyGroup[] {
  const canRebuildWhen = opened.when !== undefined;
  return [batchModeGroupOf(trigger), backlogGroupOf(trigger), ...catchUpGroupOf(trigger, { canRebuildWhen })];
}
