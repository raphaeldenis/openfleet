import { describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.js';
import { applyMigrations } from '../db/migrate.js';
import { createDegradedRegistry } from '../process/degradedRegistry.js';
import { buildDiagnosticsDocument } from './diagnosticsDocument.js';

describe('buildDiagnosticsDocument migrations', () => {
  it('lists applied migrations by version number, 999_ before 1000_', () => {
    const db = openDatabase(':memory:');
    applyMigrations(db, [{ version: '999_ninth', sql: 'SELECT 1;' }, { version: '1000_thousandth', sql: 'SELECT 1;' }]);

    const document = buildDiagnosticsDocument({ db, degraded: createDegradedRegistry(), listSessions: () => [], port: 7331, e2eEnabled: false });

    expect(document.migrations.map((migration) => migration.id).slice(-2)).toEqual(['999_ninth', '1000_thousandth']);
  });
});
