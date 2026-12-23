import { chmodSync, fstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../../db/database.js';
import { EventBus } from '../../events/eventBus.js';
import { SessionService } from '../../sessions/sessionService.js';
import { ClaudeCliHarness } from './claudeCliHarness.js';

const CYCLES = 50;
const CHILD_EXIT_CODE = 7;
const RELEASE_TIMEOUT_MS = 5_000;
const TEST_TIMEOUT_MS = 60_000;

// A pty master is a character device of /dev/ptmx: macOS gives each master its own minor under the major of /dev/ptmx, Linux reports the /dev/ptmx device itself.
const deviceClassOf = (rdev: number): number => (process.platform === 'darwin' ? rdev >>> 24 : rdev);

// Counts the masters held by this process only, so ptys opened by other programs do not change the result.
function countHeldPtyMasters(): number {
  const masterClass = deviceClassOf(statSync('/dev/ptmx').rdev);
  return readdirSync('/dev/fd').filter((name) => {
    try {
      const stats = fstatSync(Number(name));
      return stats.isCharacterDevice() && deviceClassOf(stats.rdev) === masterClass;
    } catch {
      return false; // The descriptor readdir itself used is already closed.
    }
  }).length;
}

let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'of-pty-release-'));
  mkdirSync(join(scratch, 'bin'));
  writeFileSync(join(scratch, 'bin', 'claude'), `#!/bin/sh\n[ "$1" = --version ] && exit 0\nexit ${CHILD_EXIT_CODE}\n`);
  chmodSync(join(scratch, 'bin', 'claude'), 0o755);
});
afterEach(() => rmSync(scratch, { recursive: true, force: true }));

describe.skipIf(process.platform === 'win32')('pty masters held across claude-cli sessions that spawn and exit', () => {
  it(`holds no more pty masters after ${CYCLES} spawn-and-exit cycles than before them`, async () => {
    const harness = new ClaudeCliHarness(join(scratch, 'sessions'), { PATH: join(scratch, 'bin') }, join(scratch, 'claude.json'));
    const sessions = new SessionService({
      db: openDatabase(':memory:'), bus: new EventBus(), harnesses: [harness],
      baseUrl: 'http://127.0.0.1:0', worktreesRoot: join(scratch, 'worktrees'),
    });
    const heldBefore = countHeldPtyMasters();

    for (let cycle = 1; cycle <= CYCLES; cycle += 1) {
      const { id } = await sessions.create({ name: 'short-lived', emoji: '🤖', directory: scratch, harness: 'claude-cli' });
      await vi.waitFor(() => expect(sessions.get(id)).toMatchObject({ state: 'closed', exitCode: CHILD_EXIT_CODE }), { timeout: RELEASE_TIMEOUT_MS, interval: 5 });
      // Checked at every cycle, so a leak fails at once instead of piling up masters on the machine.
      await vi.waitFor(() => expect(countHeldPtyMasters(), `pty masters held after cycle ${cycle}`).toBe(heldBefore), { timeout: RELEASE_TIMEOUT_MS, interval: 5 });
    }
  }, TEST_TIMEOUT_MS);
});
