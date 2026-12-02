import { lstatSync, mkdirSync, readdirSync, type Stats } from 'node:fs';
import { dirname, join } from 'node:path';
import { isSameOrInside, resolveThroughSymlinks } from './geminiHome.js';

const LAUNCH_DIRECTORY_NAME = 'workspace';
const OWNER_ONLY_DIRECTORY = 0o700;
const ENVIRONMENT_FILE_PATHS_RELATIVE_TO_AN_ANCESTOR = ['.env', join('.gemini', '.env')];

/**
 * The folder Gemini starts in: a folder of the launcher inside the session home, never the repository, a folder inside it
 * or one of its parents. The CLI reads the settings and the `.env` files of its working folder and of that folder's ancestors:
 * starting outside the repository keeps those of the repository out of reach, and the repository is given only through
 * `--include-directories`. NOT VERIFIED: the real CLI behaviour (that it reads no `.env` of an included directory, and that
 * its search of the ancestors stops at HOME, which is the session home); only the fake binary shows the folder it was started in.
 * Throws, before anything is written, when the folder would touch the repository.
 */
export function launchDirectoryFor({ sessionHome, repositoryDirectory }: { sessionHome: string; repositoryDirectory: string }): string {
  const launchDirectory = join(sessionHome, LAUNCH_DIRECTORY_NAME);
  const realLaunchDirectory = resolveThroughSymlinks(launchDirectory);
  const realRepository = resolveThroughSymlinks(repositoryDirectory);
  const isTheRepositoryOrInsideIt = isSameOrInside({ path: realLaunchDirectory, folder: realRepository });
  const isAParentOfTheRepository = isSameOrInside({ path: realRepository, folder: realLaunchDirectory });
  if (isTheRepositoryOrInsideIt || isAParentOfTheRepository) {
    throw new Error(`refusing a launch folder that is the repository, inside it or one of its parents: "${launchDirectory}"`);
  }
  return launchDirectory;
}

/**
 * Returns the launch folder, ready for a spawn: a real folder that belongs to this account, private (0700) and empty, created
 * when absent. Refuses, before any spawn, a link, a file, a folder with other permissions or one that already holds an entry
 * (a planted `.gemini` or `.env` among them), and a chain of ancestors where the CLI would load an environment file: the CLI
 * climbs from its working folder to the root, loading `.gemini/.env` and `.env` on the way. The entries are looked at with
 * `lstat` and `readdir`; no file content is ever read.
 * Limit: a process of the same account that replaces a managed folder during a turn is out of scope (see `geminiHome.ts`).
 */
export function prepareLaunchDirectory({ sessionHome, repositoryDirectory }: { sessionHome: string; repositoryDirectory: string }): string {
  const launchDirectory = launchDirectoryFor({ sessionHome, repositoryDirectory });
  const existingEntry = lstatOrUndefined(launchDirectory);
  if (existingEntry === undefined) mkdirSync(launchDirectory, { recursive: true, mode: OWNER_ONLY_DIRECTORY });
  else refuseALaunchDirectoryThatIsNotAnEmptyPrivateFolder({ launchDirectory, entry: existingEntry });
  refuseAnAncestorThatHoldsAnEnvironmentFile(resolveThroughSymlinks(launchDirectory));
  return launchDirectory;
}

function refuseALaunchDirectoryThatIsNotAnEmptyPrivateFolder({ launchDirectory, entry }: { launchDirectory: string; entry: Stats }): void {
  if (entry.isSymbolicLink()) throw new Error(`refusing a launch folder that is a symbolic link: "${launchDirectory}"`);
  if (!entry.isDirectory()) throw new Error(`refusing a launch folder that is not a folder: "${launchDirectory}"`);
  const belongsToAnotherAccount = entry.uid !== process.getuid?.();
  if (belongsToAnotherAccount) throw new Error(`refusing a launch folder that belongs to another account: "${launchDirectory}"`);
  const isPrivate = (entry.mode & 0o777) === OWNER_ONLY_DIRECTORY;
  if (!isPrivate) throw new Error(`refusing a launch folder that is not private (0700): "${launchDirectory}"`);
  const firstEntryName = readdirSync(launchDirectory)[0];
  if (firstEntryName !== undefined) throw new Error(`refusing a launch folder that is not empty, it holds "${firstEntryName}": "${launchDirectory}"`);
}

function refuseAnAncestorThatHoldsAnEnvironmentFile(realLaunchDirectory: string): void {
  for (let ancestor = dirname(realLaunchDirectory); ; ancestor = dirname(ancestor)) {
    for (const relativePath of ENVIRONMENT_FILE_PATHS_RELATIVE_TO_AN_ANCESTOR) {
      const environmentFile = join(ancestor, relativePath);
      if (lstatOrUndefined(environmentFile) !== undefined) throw new Error(`refusing a launch folder whose ancestor holds an environment file the CLI would load: "${environmentFile}"`);
    }
    const isRoot = dirname(ancestor) === ancestor;
    if (isRoot) return;
  }
}

function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
