import { spawnSync } from 'node:child_process';

const ORIGIN_LOOKUP_TIMEOUT_MS = 5_000;

/** Returns the URL of the `origin` remote of the repository at `directory`, or undefined when it cannot be read. */
export function readOriginUrl(directory: string): string | undefined {
  const lookup = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd: directory, encoding: 'utf8', timeout: ORIGIN_LOOKUP_TIMEOUT_MS, shell: false, stdio: ['ignore', 'pipe', 'ignore'] });
  const hasFailed = lookup.error !== undefined || lookup.status !== 0;
  if (hasFailed) return undefined;
  return lookup.stdout.trim();
}

export function isReservedOrigin({ originUrl, reservedRepositories }: { originUrl: string; reservedRepositories: readonly string[] }): boolean {
  const repositoryName = lastSegmentOf(originUrl);
  return reservedRepositories.some((reservedRepository) => repositoryName === reservedRepository);
}

function lastSegmentOf(originUrl: string): string {
  const segments = originUrl.split(/[/:]/);
  return segments[segments.length - 1] ?? '';
}
