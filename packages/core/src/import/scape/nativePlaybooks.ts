import { PlaybookPolicySchema, type PlaybookInputDeclaration } from '@openfleet/shared';
import type { DatabaseSync } from 'node:sqlite';
import { SecretRefRepository } from '../../secrets/secretRefRepository.js';
import { TriggerRepository } from '../../triggers/triggerRepository.js';
import { countOutcome, reportedName, type ImportReport, type PlaybookImportTally } from './importReport.js';
import { maskedLiteralCredentials } from './literalCredentials.js';
import { convertPlaybook, type ImportedTables, type NativePlaybook } from './playbookConversion.js';
import { hashOfValues, type ImportLedger } from './scapeLedger.js';
import { ScapeImportError } from './scapeImportError.js';
import type { ScapePlaybook, ScapeProject } from './scapeSource.js';
import { storedPlaybookInputsIn, upsertRecord,type RecordValues, type StoredPlaybookInputs, type UpsertOutcome } from './scapeTarget.js';
import { scapeNotesDateToIso } from './scapeTime.js';

export interface PlannedNativePlaybook { id: string; record: RecordValues; extra: { secretNames: string[]; storedInputNames: string } }

/** Comparable form of the declared input names; null when the declarations cannot be read. */
const inputNamesOf = (declarations: PlaybookInputDeclaration[] | null): string | null =>
  declarations === null ? null : JSON.stringify(declarations.map((declaration) => declaration.name).sort());

/** A playbook not stored declares no input. */
const storedInputsOfPlaybook = (stored: StoredPlaybookInputs, playbookId: string): PlaybookInputDeclaration[] | null =>
  stored.has(playbookId) ? stored.get(playbookId)! : [];

const oneMore = (tally: Record<string, number>, key: string): void => {
  tally[key] = (tally[key] ?? 0) + 1;
};

/** The columns `recordOf` writes: what the ledger hash of a playbook covers. */
const RECORD_COLUMNS = ['project_id', 'name', 'inputs_json', 'flow_json', 'policy_json', 'origin', 'created_at', 'updated_at'];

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

interface ConversionInput { playbooks: ScapePlaybook[]; tables: ImportedTables; storedInputs: StoredPlaybookInputs; tally: PlaybookImportTally }

/** The playbooks of one project that have a native form; the tally counts their cells and names why the others have none. */
export function convertiblePlaybooksOf(input: ConversionInput): { playbook: ScapePlaybook; native: NativePlaybook }[] {
  const { tables, storedInputs, tally } = input;
  const conversions = input.playbooks.map((playbook) => ({ playbook, conversion: convertPlaybook({ playbook, tables, storedInputs: storedInputsOfPlaybook(storedInputs, playbook.id) }) }));
  for (const kind of conversions.flatMap(({ conversion }) => conversion.cellKinds)) oneMore(tally.cellKinds, kind);
  const tallyNotConverted = (playbook: ScapePlaybook, reason: string) => {
    oneMore(tally.notConvertedBecause, reason);
    tally.unconverted.push({ name: maskedLiteralCredentials(playbook.name), reason });
  };
  for (const { playbook, conversion } of conversions) {
    if ('notConvertedBecause' in conversion) tallyNotConverted(playbook, conversion.notConvertedBecause);
  }
  let candidates = conversions.flatMap(({ playbook, conversion }) => ('native' in conversion ? [{ playbook, native: conversion.native }] : []));
  // A sub-playbook left unconverted leaves its callers unconverted too, however long the chain.
  for (;;) {
    const convertedIds = new Set(candidates.map(({ playbook }) => playbook.id));
    const callable = candidates.filter(({ native }) => !isSubPlaybookWithoutTarget(native, convertedIds));
    if (callable.length === candidates.length) break;
    const droppedCallers = candidates.filter((candidate) => !callable.includes(candidate));
    for (const { playbook } of droppedCallers) tallyNotConverted(playbook, 'sub-playbook not converted');
    candidates = callable;
  }
  return candidates;
}

/** The records the convertible playbooks of one project are written as. */
export function planNativePlaybooks(input: ConversionInput & { project: ScapeProject }): PlannedNativePlaybook[] {
  const { project, storedInputs } = input;
  return convertiblePlaybooksOf(input).map(({ playbook, native }) => {
    // A candidate converted, so its stored declarations are readable.
    const storedInputNames = inputNamesOf(storedInputsOfPlaybook(storedInputs, playbook.id))!;
    return { id: playbook.id, record: recordOf({ project, playbook, native }), extra: { secretNames: native.secretNames, storedInputNames } };
  });
}

/** The plan is checked against the inputs read before the write transaction: another write in between voids that check. */
function assertStoredInputsAreThoseThePlanRead(db: DatabaseSync, playbooks: PlannedNativePlaybook[]): void {
  const stored = storedPlaybookInputsIn(db, playbooks.map((playbook) => playbook.id));
  const hasChanged = playbooks.some(({ id, extra }) => inputNamesOf(storedInputsOfPlaybook(stored, id)) !== extra.storedInputNames);
  if (!hasChanged) return;
  throw new ScapeImportError({ code: 'IMPORT_WRITE_FAILED', message: 'the playbook inputs stored in the target changed while the import ran: nothing is written, run the import again' });
}

/** An approval is of the content a human read: a content that changes in Scape loses it, and so does every trigger armed on it. */
function withdrawApproval(db: DatabaseSync, playbookId: string): void {
  db.prepare('UPDATE playbooks SET content_rev = content_rev + 1, approved_digest = NULL, approved_by = NULL, approved_at = NULL, approved_scripts_json = NULL WHERE id = ?').run(playbookId);
  new TriggerRepository(db).disarmThoseRunningPlaybook(playbookId);
}

/** A declaration the import did not make belongs to whoever made it: only the ledger-owned ones are removed. */
function declareSecretsAsMissing(input: { secretRefs: SecretRefRepository; ledger: ImportLedger; playbookId: string; names: string[] }): void {
  const { secretRefs, ledger, playbookId, names } = input;
  const scope = { kind: 'playbook', id: playbookId } as const;
  const ownershipIdOf = (name: string) => `${playbookId}/${name}`;
  for (const name of names) {
    const isAlreadyDeclared = secretRefs.find(scope, name) !== undefined;
    if (isAlreadyDeclared) continue;
    secretRefs.declare(scope, name);
    ledger.remember({ kind: 'playbook_secret', id: ownershipIdOf(name), hash: hashOfValues({ name }) });
  }
  for (const { name } of secretRefs.listOf(scope)) {
    const isOwnedByTheImport = ledger.hashOf('playbook_secret', ownershipIdOf(name)) !== undefined;
    if (!isOwnedByTheImport || names.includes(name)) continue;
    secretRefs.undeclareWhenMissing(scope, name);
    const isRemoved = secretRefs.find(scope, name) === undefined;
    if (isRemoved) ledger.forget('playbook_secret', ownershipIdOf(name));
  }
}

interface LiveState { name: string; isApproved: number; isArmed: number }

const liveStateOf = (db: DatabaseSync, playbookId: string): LiveState | undefined =>
  db.prepare(`SELECT name, approved_digest IS NOT NULL AS isApproved,
    EXISTS (SELECT 1 FROM triggers WHERE armed_at IS NOT NULL AND json_extract(run_json, '$.playbookId') = @id) AS isArmed
    FROM playbooks WHERE id = @id`).get({ id: playbookId }) as LiveState | undefined;

const isApprovedOrArmed = (db: DatabaseSync, playbookId: string): boolean => {
  const state = liveStateOf(db, playbookId);
  return state !== undefined && Boolean(state.isApproved || state.isArmed);
};

/** Names in the report a playbook the import leaves as it is while something may still run it. */
function reportIfStillLive(input: { db: DatabaseSync; report: ImportReport; playbookId: string; because: 'changed in OpenFleet' | 'deleted in Scape' }): void {
  const { db, report, playbookId, because } = input;
  if (!isApprovedOrArmed(db, playbookId)) return;
  const { name, isApproved, isArmed } = liveStateOf(db, playbookId)!;
  const states = [isApproved ? 'approved' : undefined, isArmed ? 'armed' : undefined].filter(Boolean).join(' and ');
  report.playbooksStillApprovedOrArmed.push(`${reportedName(name)} — still ${states}: ${because}`);
}

/**
 * A playbook still in Scape that no longer converts keeps its last imported content here, but nothing may run it: the approval of that content is withdrawn.
 * A content edited in OpenFleet is left as it is and reported as a conflict.
 */
function withdrawLostConversion(input: { db: DatabaseSync; ledger: ImportLedger; playbookId: string }): UpsertOutcome {
  const { db, ledger, playbookId } = input;
  const stored = db.prepare(`SELECT ${RECORD_COLUMNS.join(', ')} FROM playbooks WHERE id = ?`).get(playbookId) as RecordValues | undefined;
  if (stored === undefined) return 'deletedInOpenFleet';
  const isEditedInOpenFleet = hashOfValues(stored) !== ledger.hashOf('playbook', playbookId);
  if (isEditedInOpenFleet) return 'conflict';
  if (!isApprovedOrArmed(db, playbookId)) return 'alreadyPresent';
  withdrawApproval(db, playbookId);
  return 'updated';
}

export function writeNativePlaybooks(input: { db: DatabaseSync; ledger: ImportLedger; playbooks: PlannedNativePlaybook[]; scapePlaybookIds: string[]; coversEveryProject: boolean; report: ImportReport }): void {
  const { db, ledger, report } = input;
  const secretRefs = new SecretRefRepository(db);
  const counts = report.counts.nativePlaybooks;
  assertStoredInputsAreThoseThePlanRead(db, input.playbooks);
  for (const playbook of input.playbooks) {
    const outcome = upsertRecord(db, { table: 'playbooks', kind: 'playbook', id: playbook.id, record: playbook.record, ledger });
    counts.expected++;
    countOutcome(counts, outcome);
    if (outcome === 'updated') withdrawApproval(db, playbook.id);
    if (outcome === 'conflict') reportIfStillLive({ db, report, playbookId: playbook.id, because: 'changed in OpenFleet' });
    const isHoldingTheScapeContent = outcome === 'written' || outcome === 'updated' || outcome === 'alreadyPresent';
    if (isHoldingTheScapeContent) declareSecretsAsMissing({ secretRefs, ledger, playbookId: playbook.id, names: playbook.extra.secretNames });
  }
  const convertedIds = new Set(input.playbooks.map((playbook) => playbook.id));
  const lostIds = input.scapePlaybookIds.filter((id) => !convertedIds.has(id) && ledger.hashOf('playbook', id) !== undefined);
  for (const playbookId of lostIds) {
    counts.expected++;
    const outcome = withdrawLostConversion({ db, ledger, playbookId });
    countOutcome(counts, outcome);
    if (outcome === 'conflict') reportIfStillLive({ db, report, playbookId, because: 'changed in OpenFleet' });
  }
  // Only a run over every project can tell that a playbook is gone from Scape.
  if (!input.coversEveryProject) return;
  const deletedInScapeIds = ledger.idsOf('playbook').filter((id) => !input.scapePlaybookIds.includes(id));
  for (const playbookId of deletedInScapeIds) reportIfStillLive({ db, report, playbookId, because: 'deleted in Scape' });
}
