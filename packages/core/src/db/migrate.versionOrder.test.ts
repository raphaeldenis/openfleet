import { readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyMigrations, highestAppliedMigration, latestShippedMigration, pendingMigrations, shippedMigrationVersions } from './migrate.js';

const shipped = vi.hoisted(() => ({ fakeMigrations: undefined as Record<string, string> | undefined }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const fileNameOf = (path: unknown) => String(path).split(/[\\/]/).pop()!;
  return {
    ...actual,
    readdirSync: (path: string, options?: never) => (shipped.fakeMigrations && fileNameOf(path) === 'migrations' ? Object.keys(shipped.fakeMigrations) : actual.readdirSync(path, options)),
    readFileSync: (path: string, options?: never) => shipped.fakeMigrations?.[fileNameOf(path)] ?? actual.readFileSync(path, options),
  };
});

afterEach(() => { shipped.fakeMigrations = undefined; });

const acrossTheFourDigitBoundary = {
  '1000_fill_table.sql': 'INSERT INTO example (id) VALUES (1);',
  '999_create_table.sql': 'CREATE TABLE example (id INTEGER);',
};

describe('migration order', () => {
  it('applies the migrations by version number', () => {
    shipped.fakeMigrations = acrossTheFourDigitBoundary;
    const db = new DatabaseSync(':memory:');

    expect(pendingMigrations(db)).toEqual(['999_create_table', '1000_fill_table']);
    expect(latestShippedMigration()).toBe('1000_fill_table');
    applyMigrations(db);
    expect(pendingMigrations(db)).toEqual([]);
  });

  it('reports the highest applied version by version number', () => {
    shipped.fakeMigrations = acrossTheFourDigitBoundary;
    const db = new DatabaseSync(':memory:');
    applyMigrations(db);

    expect(highestAppliedMigration(db)).toBe('1000_fill_table');
  });

  it('keeps the file name order of the shipped migrations', () => {
    const fileNameOrder = readdirSync(new URL('./migrations/', import.meta.url).pathname).sort().map((file) => file.replace(/\.sql$/, ''));

    expect([...shippedMigrationVersions()]).toEqual(fileNameOrder);
  });
});
