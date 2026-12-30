import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const LARGEST_GIT_LINK_BYTES = 4096;

/**
 * True for the top folder of a linked git worktree. Its `.git` is a file naming a git directory that holds `commondir`;
 * a main checkout has a `.git` directory and a submodule's git directory holds no `commondir`.
 * Reads files only, so it answers without the git binary, and answers false for anything unreadable.
 */
export function isLinkedWorktreeRoot(directory: string): boolean {
  try {
    const gitLink = join(directory, '.git');
    const gitLinkStats = lstatSync(gitLink);
    const isLinkFile = gitLinkStats.isFile() && gitLinkStats.size <= LARGEST_GIT_LINK_BYTES;
    if (!isLinkFile) return false;
    const gitDirectory = /^gitdir: (.+)$/m.exec(readFileSync(gitLink, 'utf8'))?.[1];
    return gitDirectory !== undefined && existsSync(join(resolve(directory, gitDirectory), 'commondir'));
  } catch {
    return false;
  }
}
