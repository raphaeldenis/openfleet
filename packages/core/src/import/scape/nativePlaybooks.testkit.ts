import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildScapeFixture, editScapeNotes, OPENFLEET_PROJECT_ID, type ScapeFixture } from './scapeFixture.testkit.js';

/** An invented playbook document node: the shape of a step as the importer reads it. */
export const aStep = (kind: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ type: 'playbook-step', kind, args, ...extra });

export const aManualStep = (prompt = 'Check the build') => aStep('manual', { prompt });

export const anInputsNode = (inputs: Record<string, unknown>[]) => ({ type: 'playbook-inputs', inputs });

export interface AddedPlaybook { id: string; nodes: unknown[]; secrets?: string[]; name?: string; projectId?: string }

export function addPlaybook(fixture: ScapeFixture, { id, nodes, secrets = [], name = id, projectId = OPENFLEET_PROJECT_ID }: AddedPlaybook): void {
  editScapeNotes(fixture, (db) => {
    db.prepare('INSERT INTO project_items (id, projectID, kind, displayName) VALUES (?, ?, ?, ?)').run(id, projectId, 'playbook', name);
    const document = { root: { type: 'root', children: nodes } };
    db.prepare('INSERT INTO playbooks VALUES (?, ?, ?, ?, ?)').run(id, JSON.stringify(document), JSON.stringify(secrets), 811089628, 811089628);
  });
}

export function addTrigger(fixture: ScapeFixture, id: string): void {
  editScapeNotes(fixture, (db) => db.prepare("INSERT INTO project_items (id, projectID, kind, displayName) VALUES (?, ?, 'trigger', 'Wake on new task')").run(id, OPENFLEET_PROJECT_ID));
}

export function buildPlaybookFixture() {
  const fixture = buildScapeFixture();
  editScapeNotes(fixture, (db) => db.exec(`ALTER TABLE project_items ADD COLUMN displayName TEXT;
    CREATE TABLE playbooks (id TEXT PRIMARY KEY, lexicalContent TEXT, secrets TEXT, createdAt REAL, updatedAt REAL);`));
  const scratchRoot = join(fixture.workDir, 'snapshots');
  mkdirSync(scratchRoot);
  const options = { scapeDir: fixture.scapeDir, home: join(fixture.workDir, 'home'), superpowersRoot: join(fixture.workDir, 'docs'), scratchRoot };
  return { fixture, options };
}

export function withTarget<T>(home: string, use: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(home, 'openfleet.db'));
  try { return use(db); } finally { db.close(); }
}
