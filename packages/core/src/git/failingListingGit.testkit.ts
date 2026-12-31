import { execFileSync } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface FailingListingGit {
  /** An empty directory that receives the wrapper. */
  binDirectory: string;
  repoPath: string;
  /** How many `git worktree list` calls the repository answers before every later one fails. */
  answeredListings: number;
  /** How many listings fail before the repository answers again; every later one fails without it. */
  failedListings?: number;
  /** The PATH the wrapper goes in front of; its git, wrapper or not, runs every other call. */
  inheritedPath?: string;
}

/** Returns a PATH whose git runs the inherited one, except for the listings of one repository past the answered count. */
export function pathWithFailingListing({ binDirectory, repoPath, answeredListings, failedListings, inheritedPath = process.env.PATH }: FailingListingGit): string {
  const lastFailedListing = failedListings === undefined ? Number.MAX_SAFE_INTEGER : answeredListings + failedListings;
  const inheritedGit = execFileSync('which', ['git'], { encoding: 'utf8', env: { ...process.env, PATH: inheritedPath } }).trim();
  const listingLog = join(binDirectory, 'listings.log');
  const wrapper = join(binDirectory, 'git');
  writeFileSync(listingLog, '');
  writeFileSync(wrapper, `#!/bin/sh
if [ "$1 $2" = "worktree list" ] && [ "$(pwd -P)" = '${repoPath}' ]; then
  echo listed >> '${listingLog}'
  listings=$(($(wc -l < '${listingLog}')))
  if [ $listings -gt ${answeredListings} ] && [ $listings -le ${lastFailedListing} ]; then echo 'fatal: the listing failed' >&2; exit 128; fi
fi
exec '${inheritedGit}' "$@"
`);
  chmodSync(wrapper, 0o755);
  return `${binDirectory}:${inheritedPath}`;
}
