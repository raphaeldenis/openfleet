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

export interface FailingCommandGit {
  /** An empty directory that receives the wrapper. */
  binDirectory: string;
  /** A shell `case` pattern over the arguments of the git call, joined by spaces. */
  argumentsPattern: string;
  inheritedPath?: string;
}

/** Returns a PATH whose git fails, as on an unreadable repository, for the calls matching the pattern and runs the inherited one for the others. */
export function pathWithFailingCommand({ binDirectory, argumentsPattern, inheritedPath = process.env.PATH }: FailingCommandGit): string {
  const inheritedGit = execFileSync('which', ['git'], { encoding: 'utf8', env: { ...process.env, PATH: inheritedPath } }).trim();
  const wrapper = join(binDirectory, 'git');
  writeFileSync(wrapper, `#!/bin/sh
case "$*" in
  ${argumentsPattern}) echo 'fatal: the repository cannot be read' >&2; exit 128 ;;
esac
exec '${inheritedGit}' "$@"
`);
  chmodSync(wrapper, 0o755);
  return `${binDirectory}:${inheritedPath}`;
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
