import { join } from 'node:path';
import { isSameOrInside, resolveThroughSymlinks } from './geminiHome.js';

const LAUNCH_DIRECTORY_NAME = 'workspace';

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
