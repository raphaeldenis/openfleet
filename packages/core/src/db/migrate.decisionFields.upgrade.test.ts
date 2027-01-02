import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { startDaemon } from '../daemon.js';
import { createTempDirTracker } from '../tempDirTracker.js';
import { applyMigrations } from './migrate.js';

const migrationsDirectory = new URL('./migrations/', import.meta.url);
const downMigration = new URL('./migrations-down/080_plan_question_decision_fields.down.sql', import.meta.url);
const BEFORE_DECISION_FIELDS = '079_worktree_gc_daily.sql';
const WITH_DECISION_FIELDS = '080_plan_question_decision_fields.sql';

const directories = createTempDirTracker();

const migrationsUpTo = (lastFileName: string) =>
  readdirSync(migrationsDirectory)
    .filter((fileName) => fileName.endsWith('.sql') && fileName <= lastFileName)
    .sort()
    .map((fileName) => ({ version: fileName.replace(/\.sql$/, ''), sql: readFileSync(new URL(fileName, migrationsDirectory), 'utf8') }));

const databaseUpTo = (lastFileName: string, path = ':memory:'): DatabaseSync => {
  const db = new DatabaseSync(path);
  applyMigrations(db, migrationsUpTo(lastFileName));
  return db;
};

const columnNamesOf = (db: DatabaseSync): string[] =>
  (db.prepare('PRAGMA table_info(plan_questions)').all() as { name: string }[]).map(({ name }) => name);

const insertPendingEscalation = (db: DatabaseSync) => {
  db.exec("INSERT INTO sessions (id, name, directory, harness, state, state_since, hook_token, mcp_token, created_at) VALUES ('m1', 'Lead', '/tmp', 'fake', 'idle', 't', 'hook', 'mcp', 't')");
  db.exec("INSERT INTO managers (session_id, pulse_seconds, children_cap, mission_text, created_at) VALUES ('m1', 3600, 2, 'Lead', 't')");
  db.exec("INSERT INTO plan_question_batches (id, manager_id, ticket, plan_note_id, plan_note_rev, created_at) VALUES ('b1', 'm1', 'CCM-1', 'n1', 1, 't')");
  db.exec("INSERT INTO escalations (id, manager_id, ticket, status, body, created_at) VALUES ('e1', 'm1', 'CCM-1', 'pending', 'body', '2026-01-01T00:00:00.000Z')");
  db.exec(`INSERT INTO plan_questions (batch_id, question_id, text, declared_class, computed_classes_json, effective_classes_json, route, status, escalation_id)
    VALUES ('b1', 'q1', 'may we ship?', 'contract', '["contract"]', '["contract"]', 'human', 'pending_human', 'e1')`);
};

afterEach(() => directories.removeAll());

describe('migration 080, the decision fields of a plan question', () => {
  it('keeps an escalation that was pending before the migration listed and answerable', async () => {
    const home = directories.make('decision-fields-upgrade-');
    const config = loadConfig({ OPENFLEET_HOME: home, OPENFLEET_PORT: '0', OPENFLEET_E2E: '1' });
    mkdirSync(config.worktreesRoot, { recursive: true });
    const olderDb = databaseUpTo(BEFORE_DECISION_FIELDS, config.dbPath);
    insertPendingEscalation(olderDb);
    olderDb.close();

    const daemon = await startDaemon(config, { claudeConfigPath: join(home, 'harness-config.json'), power: { api: { acquire: () => ({ release: () => {} }) } } });
    const api = (path: string, options: RequestInit = {}) => fetch(`${daemon.server.url}${path}`, { ...options, headers: { 'content-type': 'application/json', authorization: `Bearer ${config.adminToken}` } });
    const listed = await (await api('/api/escalations')).json();
    const answered = await api('/api/escalations/e1/answer', { method: 'POST', body: JSON.stringify({ answers: [{ question_id: 'q1', answer: 'yes' }] }) });

    expect(columnNamesOf(daemon.db)).toEqual(expect.arrayContaining(['context', 'why_now', 'expected_answer']));
    expect(listed).toEqual([expect.objectContaining({ id: 'e1', questions: [expect.objectContaining({ questionId: 'q1' })] })]);
    expect(answered.status).toBe(200);
    await daemon.close();
    daemon.db.close();
  });

  it('is undone by its down migration, which drops the three columns and keeps the questions', () => {
    const databaseBefore = databaseUpTo(BEFORE_DECISION_FIELDS);
    const databaseAfter = databaseUpTo(WITH_DECISION_FIELDS);
    insertPendingEscalation(databaseAfter);

    databaseAfter.exec(readFileSync(downMigration, 'utf8'));

    expect(columnNamesOf(databaseAfter)).toEqual(columnNamesOf(databaseBefore));
    expect(databaseAfter.prepare('SELECT count(*) AS count FROM plan_questions').get()).toEqual({ count: 1 });
  });
});
