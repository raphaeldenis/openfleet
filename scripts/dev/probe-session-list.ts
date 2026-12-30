/**
 * Prints what SessionRepository.list() costs with and without stored worktrees.
 * Run: pnpm --filter @openfleet/core exec tsx ../../scripts/dev/probe-session-list.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../packages/core/src/db/database.js';
import { SessionRepository } from '../../packages/core/src/sessions/sessionRepository.js';

const SESSION_COUNTS = [1000, 3000];
const MEASURED_CALLS = 50;

const root = mkdtempSync(join(tmpdir(), 'of-probe-session-list-'));

/** The two files the linked-worktree check reads, without the cost of `git worktree add`. */
function makeLinkedWorktree(name: string): string {
  const directory = join(root, name);
  const gitDirectory = join(root, `${name}.git`);
  mkdirSync(directory);
  mkdirSync(gitDirectory);
  writeFileSync(join(gitDirectory, 'commondir'), '../..\n');
  writeFileSync(join(directory, '.git'), `gitdir: ${gitDirectory}\n`);
  return directory;
}

function repositoryOf(sessionCount: number, worktreeOf: (index: number) => string | null): SessionRepository {
  const repository = new SessionRepository(openDatabase(':memory:'));
  for (let index = 0; index < sessionCount; index += 1) {
    const id = `session-${index}`;
    repository.insert({ id, name: id, emoji: '🤖', directory: root, worktree: worktreeOf(index), model: null, parent_id: null, role: null, harness: 'fake',
      state: 'closed', state_since: '2026-01-01T00:00:00.000Z', hook_token: `hook-${id}`, mcp_token: `mcp-${id}`, permission_mode: null, branch: null, created_at: '2026-01-01T00:00:00.000Z' });
  }
  return repository;
}

function millisecondsOf(run: () => void): number {
  const startedAt = performance.now();
  run();
  return performance.now() - startedAt;
}

function report(label: string, repository: SessionRepository): void {
  const firstCall = millisecondsOf(() => repository.list());
  const laterCalls = Array.from({ length: MEASURED_CALLS }, () => millisecondsOf(() => repository.list())).sort((a, b) => a - b);
  const median = laterCalls[Math.floor(MEASURED_CALLS / 2)]!;
  console.log(`${label}: first ${firstCall.toFixed(1)} ms, median of the next ${MEASURED_CALLS} ${median.toFixed(1)} ms`);
}

try {
  for (const sessionCount of SESSION_COUNTS) {
    const directories = Array.from({ length: sessionCount }, (_, index) => makeLinkedWorktree(`${sessionCount}-${index}`));
    report(`${sessionCount} sessions, no worktree`, repositoryOf(sessionCount, () => null));
    report(`${sessionCount} sessions, one worktree each`, repositoryOf(sessionCount, (index) => directories[index]!));
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
