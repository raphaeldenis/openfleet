import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

const isolatedHome = mkdtempSync(join(tmpdir(), 'openfleet-test-home-'));

process.env.HOME = isolatedHome;
process.env.USERPROFILE = isolatedHome;
process.env.CLAUDE_CONFIG_DIR = join(isolatedHome, '.claude');

afterAll(() => rmSync(isolatedHome, { recursive: true, force: true }));
