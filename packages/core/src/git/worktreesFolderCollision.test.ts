import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { childEnvironmentForGit } from '../process/childEnvironment.js';
import { makeRepo } from './testRepo.js';
import { createWorktree } from './worktrees.js';

const aWorktreesRoot = () => mkdtempSync(join(tmpdir(), 'of-wt-'));
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: childEnvironmentForGit(process.env), encoding: 'utf8' }).trim();

async function twoRepositoriesAskingFor(branchName: string) {
  const worktreesRoot = aWorktreesRoot();
  const firstRepo = makeRepo();
  const secondRepo = makeRepo();
  const first = await createWorktree({ repoPath: firstRepo, branchName, worktreesRoot });
  const second = await createWorktree({ repoPath: secondRepo, branchName, worktreesRoot });
  return { worktreesRoot, firstRepo, secondRepo, first, second };
}

describe('createWorktree when two repositories use the same branch name', () => {
  it('gives the second repository its own folder under the worktrees root', async () => {
    const { worktreesRoot, secondRepo, first, second } = await twoRepositoriesAskingFor('task/shared');

    expect(first.path).toBe(join(worktreesRoot, 'task-shared'));
    expect(second.path).not.toBe(first.path);
    expect(dirname(second.path)).toBe(worktreesRoot);
    expect(second.path).toMatch(/task-shared-[0-9a-f]{8}$/);
    expect(git(second.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('task/shared');
    expect(git(secondRepo, 'worktree', 'list', '--porcelain')).toContain('refs/heads/task/shared');
  });

  it('answers exists when the second repository asks again, also once the first worktree is removed', async () => {
    const { worktreesRoot, firstRepo, secondRepo, first, second } = await twoRepositoriesAskingFor('task/twice');
    const askAgain = () => createWorktree({ repoPath: secondRepo, branchName: 'task/twice', worktreesRoot });

    await expect(askAgain()).rejects.toMatchObject({ code: 'exists', message: `worktree already exists: ${second.path}` });
    git(firstRepo, 'worktree', 'remove', first.path);
    await expect(askAgain()).rejects.toMatchObject({ code: 'exists', message: `worktree already exists: ${second.path}` });
    expect(readdirSync(worktreesRoot)).toHaveLength(1);
  });

  it('gives the same own folder whether the repository is asked from its checkout or from one of its worktrees', async () => {
    const { worktreesRoot, secondRepo, second } = await twoRepositoriesAskingFor('task/from-worktree');
    const { path: siblingWorktree } = await createWorktree({ repoPath: secondRepo, branchName: 'task/sibling', worktreesRoot });

    const askFromWorktree = createWorktree({ repoPath: siblingWorktree, branchName: 'task/from-worktree', worktreesRoot });

    await expect(askFromWorktree).rejects.toMatchObject({ code: 'exists', message: `worktree already exists: ${second.path}` });
  });

  it('keeps the own folder within the filename limit for the longest branch name', async () => {
    const { second } = await twoRepositoriesAskingFor('b'.repeat(250));

    expect(existsSync(join(second.path, '.git'))).toBe(true);
  });

  it('answers exists for a plain folder, also under a worktrees root inside another checkout', async () => {
    const worktreesRoot = join(makeRepo(), 'worktrees');
    mkdirSync(join(worktreesRoot, 'task-plain'), { recursive: true });

    const creation = createWorktree({ repoPath: makeRepo(), branchName: 'task/plain', worktreesRoot });

    await expect(creation).rejects.toMatchObject({ code: 'exists' });
  });

  it('answers exists when git cannot read the worktree that holds the branch folder', async () => {
    const worktreesRoot = aWorktreesRoot();
    const holderRepo = makeRepo();
    await createWorktree({ repoPath: holderRepo, branchName: 'task/unreadable', worktreesRoot });
    writeFileSync(join(holderRepo, '.git', 'config'), '[unfinished\n');

    const creation = createWorktree({ repoPath: makeRepo(), branchName: 'task/unreadable', worktreesRoot });

    await expect(creation).rejects.toMatchObject({ code: 'exists' });
  });
});
