import { TRIGGER_BACKLOG_POLICIES, TRIGGER_BATCH_MODES, type TriggerPolicy, type TriggerRun, type TriggerWhen } from '@openfleet/shared';
import type { TriggerView } from '../core/playbook-trigger-views';
import { changedConditionsOf, conditionDraftsOf, problemOfConditions, type ConditionDraft } from './conditions-draft';
import { blankRunDraft, isSameRunDraft, runDraftOf, runOrProblemOf, type RunDraft } from './run-draft';
import { blankWhenDraft, isSameWhenDraft, whenDraftOf, whenOrProblemOf, type WhenDraft } from './when-draft';

/**
 * What the form holds while the human types: the numbers stay text until they are checked.
 * The draft carries the revision, the policy, the WHEN and the owner it was opened from, so a save answers to what the human edited, whatever the list shows since.
 * A WHEN this screen cannot rebuild without losing a field has no draft: it is shown and left as stored.
 */
export interface TriggerEditDraft {
  title: string;
  cooldownSeconds: string;
  maxFiresPerDay: string;
  batchMode: TriggerPolicy['batchMode'];
  backlogPolicy: TriggerPolicy['backlogPolicy'];
  when: WhenDraft | undefined;
  conditions: ConditionDraft[];
  run: RunDraft | undefined;
  ownerManagerId: string | null;
  openedAtRev: number;
  openedWithPolicy: TriggerPolicy;
  openedWithWhen: WhenDraft | undefined;
  openedWithConditions: ConditionDraft[];
  openedWithRun: RunDraft | undefined;
  openedWithOwnerManagerId: string | null;
}

/** What a save sends beyond the title and the policy: only the parts the human changed. */
export interface TriggerEditChanges {
  title: string;
  policy: TriggerPolicy;
  when?: TriggerWhen;
  conditions?: Record<string, unknown>[];
  run?: TriggerRun;
  ownerManagerId?: string | null;
}

export const BATCH_MODES = TRIGGER_BATCH_MODES;
export const BACKLOG_POLICIES = TRIGGER_BACKLOG_POLICIES;

const hasNoDailyCap = (draft: TriggerEditDraft) => draft.maxFiresPerDay.trim() === '';
const isWholeNumberFrom = (text: string, minimum: number) => /^\d+$/.test(text.trim()) && Number(text) >= minimum;

export function draftOf(trigger: TriggerView): TriggerEditDraft {
  const { cooldownSeconds, maxFiresPerDay, batchMode, backlogPolicy } = trigger.policy;
  const when = whenDraftOf(trigger.when);
  const conditions = conditionDraftsOf({ conditions: trigger.conditions, source: trigger.when.source });
  const run = runDraftOf(trigger.run);
  return {
    title: trigger.title, cooldownSeconds: String(cooldownSeconds), maxFiresPerDay: maxFiresPerDay === undefined ? '' : String(maxFiresPerDay), batchMode, backlogPolicy,
    when, conditions, run, ownerManagerId: trigger.ownerManagerId,
    openedAtRev: trigger.contentRev, openedWithPolicy: trigger.policy, openedWithWhen: when, openedWithConditions: conditions, openedWithRun: run, openedWithOwnerManagerId: trigger.ownerManagerId,
  };
}

/** The form of a trigger that does not exist yet. Nothing was opened, so a save sends every part of it. */
export function newTriggerDraft(): TriggerEditDraft {
  const policy: TriggerPolicy = { cooldownSeconds: 0, batchMode: 'per_event', backlogPolicy: 'fire_all' };
  return {
    title: '', cooldownSeconds: '0', maxFiresPerDay: '', batchMode: policy.batchMode, backlogPolicy: policy.backlogPolicy,
    when: blankWhenDraft(), conditions: [], run: blankRunDraft(), ownerManagerId: null,
    openedAtRev: 0, openedWithPolicy: policy, openedWithWhen: undefined, openedWithConditions: [], openedWithRun: undefined, openedWithOwnerManagerId: null,
  };
}

const sourceOfDraft =(draft: TriggerEditDraft) => draft.when?.source;

function problemOfWhenDraft(draft: TriggerEditDraft): string | undefined {
  if (draft.when === undefined) return undefined;
  const checked = whenOrProblemOf(draft.when);
  return 'problem' in checked ? checked.problem : undefined;
}

function problemOfRunDraft(draft: TriggerEditDraft): string | undefined {
  if (draft.run === undefined) return undefined;
  const checked = runOrProblemOf(draft.run);
  return 'problem' in checked ? checked.problem : undefined;
}

/** Says what is wrong with the draft in one sentence, or nothing when it can be saved. */
export function problemOfDraft(draft: TriggerEditDraft): string | undefined {
  if (!isWholeNumberFrom(draft.cooldownSeconds, 0)) return 'Cooldown must be a whole number of seconds, 0 or more.';
  if (!hasNoDailyCap(draft) && !isWholeNumberFrom(draft.maxFiresPerDay, 1)) return 'The daily cap must be a whole number, 1 or more, or stay empty.';
  return problemOfWhenDraft(draft) ?? problemOfConditions({ conditions: draft.conditions, source: sourceOfDraft(draft) }) ?? problemOfRunDraft(draft);
}

function changedWhenOf(draft: TriggerEditDraft): { when: TriggerWhen } | Record<string, never> {
  const { when, openedWithWhen } = draft;
  const isUnchanged = when === undefined || (openedWithWhen !== undefined && isSameWhenDraft(when, openedWithWhen));
  if (isUnchanged) return {};
  const checked = whenOrProblemOf(when);
  return 'when' in checked ? { when: checked.when } : {};
}

const changedConditionsOfDraft = (draft: TriggerEditDraft) =>
  changedConditionsOf({ conditions: draft.conditions, openedWith: draft.openedWithConditions, source: sourceOfDraft(draft), openedSource: draft.openedWithWhen?.source });

function changedRunOf(draft: TriggerEditDraft): { run: TriggerRun } | Record<string, never> {
  const { run, openedWithRun } = draft;
  const isUnchanged = run === undefined || (openedWithRun !== undefined && isSameRunDraft(run, openedWithRun));
  if (isUnchanged) return {};
  const checked = runOrProblemOf(run);
  return 'run' in checked ? { run: checked.run } : {};
}

const changedOwnerOf = (draft: TriggerEditDraft) => (draft.ownerManagerId === draft.openedWithOwnerManagerId ? {} : { ownerManagerId: draft.ownerManagerId });

/** The fields a save sends; the policy fields the form does not show (the backlog age) keep the value they had when the form was opened. */
export function changesOf(draft: TriggerEditDraft): TriggerEditChanges {
  const { maxFiresPerDay: _removedCap, ...policyWithoutCap } = draft.openedWithPolicy;
  const dailyCap = hasNoDailyCap(draft) ? {} : { maxFiresPerDay: Number(draft.maxFiresPerDay) };
  const policy: TriggerPolicy = { ...policyWithoutCap, ...dailyCap, cooldownSeconds: Number(draft.cooldownSeconds), batchMode: draft.batchMode, backlogPolicy: draft.backlogPolicy };
  return { title: draft.title, policy, ...changedWhenOf(draft), ...changedConditionsOfDraft(draft), ...changedRunOf(draft), ...changedOwnerOf(draft) };
}
