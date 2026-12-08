import { run } from '../git/worktrees.js';
import { isRepository } from './pullRequestRef.js';

const ORIGIN_TIMEOUT_MS = 15_000;
const GITHUB_REMOTE_URL = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)(?<repository>[^/]+\/[^/]+?)(?:\.git)?\/?$/;

/** The `owner/name` of a GitHub remote url (https, ssh or scp-like); undefined for any other host or shape. */
export function githubRepositoryOfUrl(url: string): string | undefined {
  const repository = GITHUB_REMOTE_URL.exec(url.trim())?.groups?.repository;
  return repository !== undefined && isRepository(repository) ? repository : undefined;
}

/** The GitHub repository the `origin` remote of the git repository points to, as written in its configuration; undefined when there is no origin or it is not on GitHub. */
export async function githubRepositoryOfOrigin(repoPath: string, env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  try {
    const { stdout } = await run(['config', '--get', 'remote.origin.url'], { cwd: repoPath, env, timeoutMs: ORIGIN_TIMEOUT_MS });
    return githubRepositoryOfUrl(stdout);
  } catch {
    return undefined;
  }
}
