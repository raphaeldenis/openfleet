import { mkdtempSync } from 'node:fs';
import { chmod, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const RUN_TEMP_DIRECTORY_VARIABLE = 'OPENFLEET_TEST_RUN_TEMP_DIRECTORY';

// As short as can be: some tests build Unix socket paths under tmpdir(), and macOS limits those to 104 bytes.
const FOLDER_PREFIX = 'of-';

// A folder without owner rights keeps its entries from being removed. Links are not followed.
async function makeFoldersRemovable(folder: string): Promise<void> {
  await chmod(folder, 0o700);
  const entries = await readdir(folder, { withFileTypes: true });
  const subfolders = entries.filter((entry) => entry.isDirectory());
  for (const subfolder of subfolders) await makeFoldersRemovable(join(folder, subfolder.name));
}

// Asynchronous: Vitest runs teardown while it stops the last workers, and a blocked event loop leaves their replies unread.
async function removeRunDirectory(runDirectory: string): Promise<void> {
  try {
    await makeFoldersRemovable(runDirectory);
    await rm(runDirectory, { recursive: true, force: true });
  } catch (error) {
    console.warn(`The temp folder of the test run stays in place: ${runDirectory} (${String(error)})`);
  }
}

function restoreTmpdirVariable(formerValue: string | undefined): void {
  if (formerValue === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = formerValue;
}

// Vitest runs this once for the root config and once for each project listing it: only the first call owns the folder.
export default function setup(): () => Promise<void> {
  const isAlreadySetUp = process.env[RUN_TEMP_DIRECTORY_VARIABLE] !== undefined;
  if (isAlreadySetUp) return async () => {};

  const formerTmpdir = process.env.TMPDIR;
  const runDirectory = mkdtempSync(join(tmpdir(), FOLDER_PREFIX));
  process.env.TMPDIR = runDirectory;
  process.env[RUN_TEMP_DIRECTORY_VARIABLE] = runDirectory;

  return async () => {
    delete process.env[RUN_TEMP_DIRECTORY_VARIABLE];
    restoreTmpdirVariable(formerTmpdir);
    await removeRunDirectory(runDirectory);
  };
}
