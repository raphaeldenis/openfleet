import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';

const E2E_SEEDED_ENV = 'OPENFLEET_E2E_SEEDED';
const repoRoot = resolve(__dirname, '../..');
const seedWriterPath = join(__dirname, 'writeE2eSeed.ts');
/** The writer boots tsx through pnpm and creates a SQLite database; the existing test allows it 60 s, so two minutes bounds a stuck writer. */
const SEED_WRITER_TIMEOUT_MILLISECONDS = 120_000;

interface SeedOptions {
  readonly timeoutMilliseconds?: number;
}

function hasTimedOut(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
}

/**
 * Seeds the e2e home once per run, before the daemon boots: the env var carries "already seeded" to the later config evaluations
 * (Playwright evaluates the config again in every worker, while the daemon already holds the database).
 * The writer runs under tsx in its own process because the Playwright config is CommonJS and core is ESM.
 */
export function ensureE2eSeed(home: string, { timeoutMilliseconds = SEED_WRITER_TIMEOUT_MILLISECONDS }: SeedOptions = {}): void {
  if (process.env[E2E_SEEDED_ENV]) return;
  try {
    execFileSync('pnpm', ['--filter', '@openfleet/core', 'exec', 'tsx', seedWriterPath, home], { cwd: repoRoot, stdio: 'inherit', timeout: timeoutMilliseconds });
  } catch (error) {
    if (hasTimedOut(error)) throw new Error(`pnpm timed out after ${timeoutMilliseconds} ms while seeding the e2e home`);
    throw error;
  }
  process.env[E2E_SEEDED_ENV] = '1';
}
