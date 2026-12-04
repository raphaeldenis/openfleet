import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { repositoryOfOrigin } from './originRepository.js';

const ORIGIN_LOOKUP_TIMEOUT_MS = 5_000;
const ORIGIN_REPORT_MAXIMUM_BYTES = 4_096;
const GIT_ENVIRONMENT_PREFIX = 'GIT_';

const execFileAsync = promisify(execFile);

/** The daemon environment without any `GIT_*` variable (repository, work tree, config and ssh overrides), and without the system git config. */
function environmentForOriginLookup(inherited: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const withoutGitVariables = Object.fromEntries(Object.entries(inherited).filter(([name]) => !name.startsWith(GIT_ENVIRONMENT_PREFIX)));
  return { ...withoutGitVariables, GIT_CONFIG_NOSYSTEM: '1' };
}

/** Returns the URL of the `origin` remote of the repository at `directory`, or undefined when it cannot be read in time and within the size cap. */
export async function readOriginUrl(directory: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['remote', 'get-url', 'origin'], {
      cwd: directory, encoding: 'utf8', timeout: ORIGIN_LOOKUP_TIMEOUT_MS, maxBuffer: ORIGIN_REPORT_MAXIMUM_BYTES, env: environmentForOriginLookup(process.env),
    });
    return stdout.trim();
  } catch {
    return undefined;
  }
}

export function isReservedOrigin({ originUrl, reservedRepositories }: { originUrl: string; reservedRepositories: readonly string[] }): boolean {
  const repository = repositoryOfOrigin(originUrl);
  return repository !== undefined && reservedRepositories.includes(repository);
}
