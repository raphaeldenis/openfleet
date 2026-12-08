import { existsSync, statfsSync } from 'node:fs';
import { dirname } from 'node:path';

/** The free bytes available to the daemon on the filesystem holding `path`, or on its nearest existing ancestor when `path` is not created yet. */
export function freeBytesOfFilesystem(path: string): number {
  let measuredPath = path;
  while (!existsSync(measuredPath) && dirname(measuredPath) !== measuredPath) measuredPath = dirname(measuredPath);
  const { bavail, bsize } = statfsSync(measuredPath);
  return Number(bavail) * Number(bsize);
}
