import { PlaybookPolicySchema } from '@openfleet/shared';
import type { DatabaseSync } from 'node:sqlite';
import { SecretRefRepository } from '../../secrets/secretRefRepository.js';
import { TriggerRepository } from '../../triggers/triggerRepository.js';
import { countOutcome, type ImportReport, type PlaybookImportTally } from './importReport.js';
import { convertPlaybook, type ImportedTables, type NativePlaybook } from './playbookConversion.js';
import type { ImportLedger } from './scapeLedger.js';
import type { ScapePlaybook, ScapeProject } from './scapeSource.js';
import { upsertRecord, type RecordValues } from './scapeTarget.js';
import { scapeNotesDateToIso } from './scapeTime.js';

export interface PlannedNativePlaybook { id: string; record: RecordValues; extra: { secretNames: string[] } }

const oneMore = (tally: Record<string, number>, key: string): void => {
  tally[key] = (tally[key] ?? 0) + 1;
};

function recordOf(input: { project: ScapeProject; playbook: ScapePlaybook; native: NativePlaybook }): RecordValues {
  const { project, playbook, native } = input;
  return {
    project_id: project.id,
    name: native.name,
    inputs_json: JSON.stringify(native.inputs),
    flow_json: JSON.stringify(native.flow),
    policy_json: JSON.stringify(PlaybookPolicySchema.parse({})),
    origin: 'imported',
    created_at: scapeNotesDateToIso(playbook.createdAt),
    updated_at: scapeNotesDateToIso(playbook.updatedAt),
  };
}

const isSubPlaybookWithoutTarget = (native: NativePlaybook, convertedIds: ReadonlySet<string>): boolean =>
  native.flow.cells.some((cell) => cell.kind === 'subPlaybook' && !convertedIds.has(cell.playbookId));

/** The playbooks of one project that have a native form; the tally counts their cells and why the others stay archived only. */
export function planNativePlaybooks(input: { project: ScapeProject; playbooks: ScapePlaybook[]; tables: ImportedTables; tally: PlaybookImportTally }): PlannedNativePlaybook[] {
  const { project, tables, tally } = input;
  const conversions = input.playbooks.map((playbook) => ({ playbook, conversion: convertPlaybook(playbook, tables) }));
  for (const kind of conversions.flatMap(({ conversion }) => conversion.cellKinds)) oneMore(tally.cellKinds, kind);
  for (const { conversion } of conversions) {
    if ('archivedBecause' in conversion) oneMore(tally.archivedBecause, conversion.archivedBecause);
  }
  let candidates = conversions.flatMap(({ playbook, conversion }) => ('native' in conversion ? [{ playbook, native: conversion.native }] : []));
  // A sub-playbook left archived leaves its callers archived too, however long the chain.
  for (;;) {
    const convertedIds = new Set(candidates.map(({ playbook }) => playbook.id));
    const callable = candidates.filter(({ native }) => !isSubPlaybookWithoutTarget(native, convertedIds));
    if (callable.length === candidates.length) break;
    for (let dropped = callable.length; dropped < candidates.length; dropped += 1) oneMore(tally.archivedBecause, 'sub-playbook not converted');
    candidates = callable;
  }
  return candidates.map(({ playbook, native }) => ({ id: playbook.id, record: recordOf({ project, playbook, native }), extra: { secretNames: native.secretNames } }));
}

/** An approval is of the content a human read: a content that changes in Scape loses it, and so does every trigger armed on it. */
function withdrawApproval(db: DatabaseSync, playbookId: string): void {
  db.prepare('UPDATE playbooks SET content_rev = content_rev + 1, approved_digest = NULL, approved_by = NULL, approved_at = NULL, approved_scripts_json = NULL WHERE id = ?').run(playbookId);
  new TriggerRepository(db).disarmThoseRunningPlaybook(playbookId);
}

function declareSecretsAsMissing(secretRefs: SecretRefRepository, playbookId: string, names: string[]): void {
  const scope = { kind: 'playbook', id: playbookId } as const;
  for (const name of names) secretRefs.declare(scope, name);
  const noLongerDeclared = secretRefs.listOf(scope).filter((ref) => !names.includes(ref.name));
  for (const ref of noLongerDeclared) secretRefs.undeclareWhenMissing(scope, ref.name);
}

export function writeNativePlaybooks(input: { db: DatabaseSync; ledger: ImportLedger; playbooks: PlannedNativePlaybook[]; report: ImportReport }): void {
  const { db, ledger, report } = input;
  const secretRefs = new SecretRefRepository(db);
  const counts = report.counts.nativePlaybooks;
  for (const playbook of input.playbooks) {
    const outcome = upsertRecord(db, { table: 'playbooks', kind: 'playbook', id: playbook.id, record: playbook.record, ledger });
    counts.expected++;
    countOutcome(counts, outcome);
    if (outcome === 'updated') withdrawApproval(db, playbook.id);
    const isHoldingTheScapeContent = outcome === 'written' || outcome === 'updated' || outcome === 'alreadyPresent';
    if (isHoldingTheScapeContent) declareSecretsAsMissing(secretRefs, playbook.id, playbook.extra.secretNames);
  }
}
