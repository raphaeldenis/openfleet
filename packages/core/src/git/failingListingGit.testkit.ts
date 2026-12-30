import { execFileSync } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface FailingListingGit {
  /** An empty directory that receives the wrapper. */
  binDirectory: string;
  repoPath: string;
  /** How many `git worktree list` calls the repository answers before every later one fails. */
  answeredListings: number;
}

/** Returns a PATH whose git runs the real one, except for the listings of one repository past the answered count. */
export function pathWithFailingListing({ binDirectory, repoPath, answeredListings }: FailingListingGit): string {
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const listingLog = join(binDirectory, 'listings.log');
  const wrapper = join(binDirectory, 'git');
  writeFileSync(listingLog, '');
  writeFileSync(wrapper, `#!/bin/sh
if [ "$1 $2" = "worktree list" ] && [ "$(pwd -P)" = '${repoPath}' ]; then
  echo listed >> '${listingLog}'
  if [ "$(wc -l < '${listingLog}')" -gt ${answeredListings} ]; then echo 'fatal: the listing failed' >&2; exit 128; fi
fi
exec '${realGit}' "$@"
`);
  chmodSync(wrapper, 0o755);
  return `${binDirectory}:${process.env.PATH}`;
}
