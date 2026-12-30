import { chmodSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const RUN_TEMP_DIRECTORY_VARIABLE = 'OPENFLEET_TEST_RUN_TEMP_DIRECTORY';

// As short as can be: some tests build Unix socket paths under tmpdir(), and macOS limits those to 104 bytes.
const FOLDER_PREFIX = 'of-';

// A folder without owner rights keeps its entries from being removed. Links are not followed.
function makeFoldersRemovable(folder: string): void {
  chmodSync(folder, 0o700);
  const subfolders = readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  for (const subfolder of subfolders) makeFoldersRemovable(join(folder, subfolder.name));
}

function removeRunDirectory(runDirectory: string): void {
  try {
    makeFoldersRemovable(runDirectory);
    rmSync(runDirectory, { recursive: true, force: true });
  } catch (error) {
    console.warn(`The temp folder of the test run stays in place: ${runDirectory} (${String(error)})`);
  }
}

function restoreTmpdirVariable(formerValue: string | undefined): void {
  if (formerValue === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = formerValue;
}

// Vitest runs this once for the root config and once for each project listing it: only the first call owns the folder.
export default function setup(): () => void {
  const isAlreadySetUp = process.env[RUN_TEMP_DIRECTORY_VARIABLE] !== undefined;
  if (isAlreadySetUp) return () => {};

  const formerTmpdir = process.env.TMPDIR;
  const runDirectory = mkdtempSync(join(tmpdir(), FOLDER_PREFIX));
  process.env.TMPDIR = runDirectory;
  process.env[RUN_TEMP_DIRECTORY_VARIABLE] = runDirectory;

  return () => {
    delete process.env[RUN_TEMP_DIRECTORY_VARIABLE];
    restoreTmpdirVariable(formerTmpdir);
    removeRunDirectory(runDirectory);
  };
}
