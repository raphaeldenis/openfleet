import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { applyMigrations } from './migrate.js';

const migrationsDirectory = new URL('./migrations/', import.meta.url);
const migrationsDownDirectory = new URL('./migrations-down/', import.meta.url);
const NOT_FOUND_VERSION = '077_integration_health_not_found';

const sourceOf = (fileName: string) => ({ version: fileName.replace(/\.sql$/, ''), sql: readFileSync(new URL(fileName, migrationsDirectory), 'utf8') });
const migrationsBeforeNotFound = readdirSync(migrationsDirectory)
  .filter((fileName) => fileName.endsWith('.sql') && fileName < `${NOT_FOUND_VERSION}.sql`)
  .sort()
  .map(sourceOf);

const openDatabase = () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  return db;
};

const insertIntegrationWithHealth = (db: DatabaseSync, { id, status }: { id: string; status: string }) => {
  db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, ?, 't0')").run(`p-${id}`, `Project ${id}`);
  db.prepare("INSERT INTO integration_connections (id, name, provider, credential_kind, allowed_hosts_json, created_at) VALUES (?, ?, 'jira_cloud', 'token', '[\"acme.atlassian.net\"]', 'n')").run(`c-${id}`, `Jira ${id}`);
  db.prepare("INSERT INTO integration_profiles (id, project_id, connection_id, name, resource, created_at) VALUES (?, ?, ?, 'Backlog', 'CCM', 'n')").run(id, `p-${id}`, `c-${id}`);
  db.prepare("INSERT INTO integration_health (profile_id, status, checked_at) VALUES (?, ?, 'n')").run(id, status);
};

const healthOf = (db: DatabaseSync, id: string) => (db.prepare('SELECT status FROM integration_health WHERE profile_id = ?').get(id) as { status: string } | undefined)?.status;

describe('the not found health migration', () => {
  it('keeps every recorded health when it upgrades a database that predates it', () => {
    const db = openDatabase();
    applyMigrations(db, migrationsBeforeNotFound);
    insertIntegrationWithHealth(db, { id: 'ok-one', status: 'ok' });
    insertIntegrationWithHealth(db, { id: 'down-one', status: 'unreachable' });

    applyMigrations(db);

    expect([healthOf(db, 'ok-one'), healthOf(db, 'down-one')]).toEqual(['ok', 'unreachable']);
  });

  it('accepts a not_found health after it is applied and still refuses an unknown one', () => {
    const db = openDatabase();
    applyMigrations(db);
    insertIntegrationWithHealth(db, { id: 'missing-repo', status: 'not_found' });

    const insertUnknownHealth = () => insertIntegrationWithHealth(db, { id: 'odd', status: 'teapot' });

    expect(healthOf(db, 'missing-repo')).toBe('not_found');
    expect(insertUnknownHealth).toThrow(/CHECK constraint failed/);
  });

  it('reads a not_found health as unreachable once rolled back, and keeps the others', () => {
    const db = openDatabase();
    applyMigrations(db);
    insertIntegrationWithHealth(db, { id: 'missing-repo', status: 'not_found' });
    insertIntegrationWithHealth(db, { id: 'refused', status: 'auth_failed' });

    db.exec(readFileSync(new URL(`${NOT_FOUND_VERSION}.down.sql`, migrationsDownDirectory), 'utf8'));

    expect([healthOf(db, 'missing-repo'), healthOf(db, 'refused')]).toEqual(['unreachable', 'auth_failed']);
  });
});
