import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { PlaybookInputDeclaration } from '@openfleet/shared';
import { backUpBeforeMigrating, type MigrationLogPolicy } from '../../db/backup.js';
import { openDatabase } from '../../db/database.js';
import { latestShippedMigration } from '../../db/migrate.js';
import { inTransaction } from '../../db/transaction.js';
import type { ImportableKind } from '../lexicalNode.js';
import type { RecordOutcome } from './importReport.js';
import { ScapeImportError } from './scapeImportError.js';
import { hashOfValues, ImportLedger, withoutColumns, withoutEmptyColumns, type LedgerKind } from './scapeLedger.js';
import { snapshotSqliteDatabase } from './sqliteSnapshot.js';

const DATABASE_FILE_NAME = 'openfleet.db';

export type UpsertOutcome = RecordOutcome;
export type RecordValues = Record<string, string | number | null>;

/** A record counts as left alone when the import neither wrote nor changed it. */
export const isLeftAlone = (outcome: UpsertOutcome | undefined): boolean => outcome === 'conflict' || outcome === 'deletedInOpenFleet';

export interface WritePolicy {
  /** False when the record must not be created (a row of a store OpenFleet holds under another name, for instance). */
  canInsert?(): boolean;
  /** False when the record must not be changed although OpenFleet has not touched its own columns (a note with a version from someone else, for instance). */
  canUpdate?(): boolean;
  /** Called when a unique name refuses an update: the record keeps everything it holds, its old name included. */
  onUpdateRefusedForTakenName?(input: { stored: RecordValues }): void;
  /** Columns OpenFleet maintains itself: they take no part in telling an OpenFleet edit from none. */
  ignoredColumns?: readonly string[];
  /** Columns added after records were first imported: left out of the hash while null or 0, so those records still match what the ledger holds. */
  columnsOmittedFromHashWhenEmpty?: readonly string[];
}

/** Reads, creates and changes one stored record; `insert` throws the database error of a taken name. */
export interface RecordGateway {
  readStored(): RecordValues | undefined;
  insert(): void;
  update(input: { stored: RecordValues }): void;
}

export interface TargetDatabase {
  db: DatabaseSync;
  /** Closes the connection and removes what a dry run copied aside. */
  dispose(): void;
}

/**
 * SQLite refuses an exclusive lock on a WAL database while another connection is open on it, so a
 * daemon (or any process) using the database is detected without a lock file or a port.
 */
const isLockedDatabaseError = (error: unknown) => /database (table )?is locked|busy/i.test((error as Error).message);

export function assertNoOtherProcessHolds(databasePath: string): void {
  if (!existsSync(databasePath)) return;
  const probe = new DatabaseSync(databasePath);
  try {
    probe.exec('PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE');
    probe.prepare('SELECT count(*) FROM sqlite_master').get();
    probe.exec('BEGIN IMMEDIATE; ROLLBACK');
  } catch (cause) {
    if (!isLockedDatabaseError(cause)) throw cause;
    throw new ScapeImportError({ code: 'DAEMON_RUNNING', message: `another process holds ${databasePath} (is the OpenFleet daemon running?): quit it and run the import again`, cause });
  } finally {
    probe.close();
  }
}

/** Opens (and migrates) the OpenFleet database of a home, refusing while another process uses it. */
export function openWritableTarget(home: string, policy: MigrationLogPolicy = {}): TargetDatabase {
  const databasePath = join(home, DATABASE_FILE_NAME);
  assertNoOtherProcessHolds(databasePath);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const db = openDatabase(databasePath, policy);
  return { db, dispose: () => db.close() };
}

/** Backs the committed state of an existing database up from a second connection, while the import transaction is still open on the first. */
export function backUpCommittedState(input: { home: string }): void {
  const databasePath = join(input.home, DATABASE_FILE_NAME);
  const reader = new DatabaseSync(databasePath, { readOnly: true });
  try {
    backUpBeforeMigrating(reader, { home: input.home, schemaVersion: latestShippedMigration() });
  } finally {
    reader.close();
  }
}

/** Opens a throw-away snapshot of the home's database (or a fresh one) so a dry run computes real outcomes without touching the home. */
export function openDryRunTarget(input: { home: string; scratchRoot: string }): TargetDatabase {
  const scratchDir = mkdtempSync(join(input.scratchRoot, 'openfleet-import-dry-run-'));
  const databasePath = join(input.home, DATABASE_FILE_NAME);
  const scratchPath = join(scratchDir, DATABASE_FILE_NAME);
  try {
    if (existsSync(databasePath)) snapshotSqliteDatabase({ sourcePath: databasePath, targetPath: scratchPath });
    const db = openDatabase(scratchPath);
    return { db, dispose: () => { db.close(); rmSync(scratchDir, { recursive: true, force: true }); } };
  } catch (error) {
    rmSync(scratchDir, { recursive: true, force: true });
    throw error;
  }
}

/** The inputs each stored playbook declares, by playbook id; null for one whose stored declarations cannot be read. */
export type StoredPlaybookInputs = ReadonlyMap<string, PlaybookInputDeclaration[] | null>;

/** The parse error is dropped: it quotes the stored text. */
function declarationsIn(inputsJson: string): PlaybookInputDeclaration[] | null {
  try {
    const declarations: unknown = JSON.parse(inputsJson);
    const isDeclarationList = Array.isArray(declarations) && declarations.every((declaration) => typeof declaration?.name === 'string');
    return isDeclarationList ? (declarations as PlaybookInputDeclaration[]) : null;
  } catch {
    return null;
  }
}

/** Reads the stored playbooks among the given ids, and no other. */
export function storedPlaybookInputsIn(db: DatabaseSync, playbookIds: string[]): StoredPlaybookInputs {
  const rows = db.prepare('SELECT id, inputs_json FROM playbooks WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(playbookIds)) as { id: string; inputs_json: string }[];
  return new Map(rows.map((row) => [row.id, declarationsIn(row.inputs_json)]));
}

/** The ids of the items a note can mention, per mention kind. */
export type MentionTargetIds = Record<ImportableKind, ReadonlySet<string>>;

export interface StoredTable {
  id: string;
  projectId: string;
  name: string;
  /** Whether it is as the last import wrote it, so that a Scape rename applies to it. */
  isUntouched: boolean;
}

export const DATA_STORE_WRITE_POLICY: WritePolicy = { ignoredColumns: ['updated_at'], columnsOmittedFromHashWhenEmpty: ['natural_key_column_id'] };

/** The hash the ledger holds for a record written under this policy. */
const ledgerHashOf = (record: RecordValues, policy: WritePolicy): string =>
  hashOfValues(withoutEmptyColumns(withoutColumns(record, policy.ignoredColumns ?? []), policy.columnsOmittedFromHashWhenEmpty ?? []));

/** Whether the stored data store record is as the last import wrote it. */
export const isDataStoreAsLastImported = (ledger: ImportLedger, input: { id: string; stored: RecordValues }): boolean =>
  ledger.hashOf('data_store', input.id) === ledgerHashOf(input.stored, DATA_STORE_WRITE_POLICY);

function storedTablesIn(db: DatabaseSync): StoredTable[] {
  const ledger = new ImportLedger(db);
  const stored = db.prepare('SELECT id, project_id, display_name, natural_key_column_id, created_at, updated_at FROM data_stores').all() as (RecordValues & { id: string; project_id: string; display_name: string })[];
  return stored.map(({ id, ...record }) => ({
    id,
    projectId: record.project_id,
    name: record.display_name,
    isUntouched: isDataStoreAsLastImported(ledger, { id, stored: record }),
  }));
}

/** What the home already holds that the plan depends on. */
export interface StoredPlanInputs {
  storedTables: StoredTable[];
  storedPlaybookInputs: StoredPlaybookInputs;
  storedTargetIds: MentionTargetIds;
  /** Items the import wrote and OpenFleet has since deleted: never written again. */
  deletedTargetIds: MentionTargetIds;
}

const MENTION_TARGET_STORAGE = {
  note: { table: 'notes', ledgerKind: 'note' },
  table: { table: 'data_stores', ledgerKind: 'data_store' },
  playbook: { table: 'playbooks', ledgerKind: 'playbook' },
} as const;

const noTargetIds = (): MentionTargetIds => ({ note: new Set(), table: new Set(), playbook: new Set() });

function storedAndDeletedTargetsIn(db: DatabaseSync): Pick<StoredPlanInputs, 'storedTargetIds' | 'deletedTargetIds'> {
  const ledger = new ImportLedger(db);
  const storedTargetIds = noTargetIds();
  const deletedTargetIds = noTargetIds();
  for (const [kind, { table, ledgerKind }] of Object.entries(MENTION_TARGET_STORAGE) as [ImportableKind, (typeof MENTION_TARGET_STORAGE)[ImportableKind]][]) {
    const storedIds = new Set((db.prepare(`SELECT id FROM ${table}`).all() as { id: string }[]).map((row) => row.id));
    storedTargetIds[kind] = storedIds;
    deletedTargetIds[kind] = new Set(ledger.idsOf(ledgerKind).filter((id) => !storedIds.has(id)));
  }
  return { storedTargetIds, deletedTargetIds };
}

/** Reads from a snapshot of the home's database, so the home stays untouched; a home without a database stores none. */
export function storedPlanInputsOf(input: { home: string; scratchRoot: string; playbookIds: string[] }): StoredPlanInputs {
  if (!existsSync(join(input.home, DATABASE_FILE_NAME))) return { storedPlaybookInputs: new Map(), storedTables: [], storedTargetIds: noTargetIds(), deletedTargetIds: noTargetIds() };
  const snapshot = openDryRunTarget(input);
  try {
    return { storedPlaybookInputs: storedPlaybookInputsIn(snapshot.db, input.playbookIds), storedTables: storedTablesIn(snapshot.db), ...storedAndDeletedTargetsIn(snapshot.db) };
  } finally {
    snapshot.dispose();
  }
}

export interface ReconcileInput {
  ledger: ImportLedger;
  kind: LedgerKind;
  id: string;
  planned: RecordValues;
  policy: WritePolicy;
  gateway: RecordGateway;
}

/**
 * The 3-way compare of a re-import: the stored record against the planned one and against what the last import wrote (the ledger).
 * A stored record equal to the last import is untouched in OpenFleet, so a Scape change is applied; any other difference is an OpenFleet edit.
 */
export function reconcileRecord(input: ReconcileInput): UpsertOutcome {
  const { ledger, kind, id, policy, gateway } = input;
  const hashOfRecord = (record: RecordValues) => ledgerHashOf(record, policy);
  const plannedHash = hashOfRecord(input.planned);
  const lastImportedHash = ledger.hashOf(kind, id);

  const stored = gateway.readStored();
  if (stored === undefined) {
    const isDeletedInOpenFleet = lastImportedHash !== undefined;
    if (isDeletedInOpenFleet) return 'deletedInOpenFleet';
    return insertRecord({ ...input, plannedHash });
  }

  const storedHash = hashOfRecord(stored);
  if (storedHash === plannedHash) {
    ledger.remember({ kind, id, hash: plannedHash });
    return 'alreadyPresent';
  }
  const isUntouchedInOpenFleet = storedHash === lastImportedHash;
  const mayUpdate = isUntouchedInOpenFleet && (policy.canUpdate?.() ?? true);
  if (!mayUpdate) return 'conflict';
  try {
    gateway.update({ stored });
  } catch (error) {
    if (!isTakenNameError(error)) throw error;
    policy.onUpdateRefusedForTakenName?.({ stored });
    return 'conflict';
  }
  ledger.remember({ kind, id, hash: plannedHash });
  return 'updated';
}

const isTakenNameError = (error: unknown) => /UNIQUE constraint failed/i.test((error as Error).message);

function insertRecord(input: ReconcileInput & { plannedHash: string }): UpsertOutcome {
  const mayInsert = input.policy.canInsert?.() ?? true;
  if (!mayInsert) return 'conflict';
  try {
    input.gateway.insert();
  } catch (error) {
    if (isTakenNameError(error)) return 'conflict';
    throw error;
  }
  input.ledger.remember({ kind: input.kind, id: input.id, hash: input.plannedHash });
  return 'written';
}

export interface UpsertInput { table: string; kind: LedgerKind; id: string; record: RecordValues; policy?: WritePolicy; ledger: ImportLedger }

/** Reconciles one record of a table of the target. */
export function upsertRecord(db: DatabaseSync, input: UpsertInput): UpsertOutcome {
  const columns = Object.keys(input.record);
  const gateway: RecordGateway = {
    readStored: () => db.prepare(`SELECT ${columns.join(', ')} FROM ${input.table} WHERE id = ?`).get(input.id) as RecordValues | undefined,
    insert: () => {
      const placeholders = ['?', ...columns.map(() => '?')].join(', ');
      inTransaction(db, 'importScapeInsert', () => db.prepare(`INSERT INTO ${input.table} (id, ${columns.join(', ')}) VALUES (${placeholders})`).run(input.id, ...Object.values(input.record)));
    },
    update: ({ stored }) => {
      const changedColumns = columns.filter((column) => stored[column] !== input.record[column]);
      const assignments = changedColumns.map((column) => `${column} = ?`).join(', ');
      db.prepare(`UPDATE ${input.table} SET ${assignments} WHERE id = ?`).run(...changedColumns.map((column) => input.record[column]!), input.id);
    },
  };
  return reconcileRecord({ ledger: input.ledger, kind: input.kind, id: input.id, planned: input.record, policy: input.policy ?? {}, gateway });
}
