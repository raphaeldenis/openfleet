import { lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, type Stats } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GEMINI_LIVE_VARIABLE } from '../../testSetup/liveTestExclusion.testkit.js';

// Helpers of the live Gemini test. Every one of them looks at the type, the size, the modification time and the link target of an entry,
// never at the content of a file of the Gemini folder of the user or of the login folder, and none of them returns or prints the name of
// an entry of those folders. Nothing here imports the shipped code: a rename in production cannot make the probe follow it silently.

const EXPLICIT_OPT_IN = '1';

/** An error whose message is fixed and names no path, no entry and no cause: the only kind of error the live test lets reach the terminal. */
export class LiveRefusal extends Error {}

/** The name of each file Gemini keeps its login in; a file of a session home with one of these names is never opened. */
const LOGIN_FILE_NAMES: ReadonlySet<string> = new Set(['gemini-credentials.json', 'google_accounts.json', 'installation_id', 'projects.json', 'state.json', 'trustedFolders.json']);

/** The entries a session home `.gemini` folder may hold after a turn: the settings file, the deny policy, the conversations folder and the login files. */
export const ALLOWED_GEMINI_DIR_ENTRIES: ReadonlySet<string> = new Set(['settings.json', 'openfleet-deny-shell.toml', 'tmp', ...LOGIN_FILE_NAMES]);

/** The session markers of `SESSION_MARKERS` in process/childEnvironment.ts, copied; a test reads that file as text and fails when a name is missing here. */
export const AGENT_SESSION_MARKERS: readonly string[] = [
  'CLAUDECODE',
  'CLAUDE_PID',
  'CLAUDE_EFFORT',
  'CLAUDE_JOB_DIR',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_SESSION_KIND',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_SSE_PORT',
  'SCAPE_SESSION_UUID',
  'SCAPE_PARENT_ARGUS_ID',
  'SCAPE_EDIT_CAP',
  'SCAPE_EDIT_SOCK',
  'SCAPE_EDIT_PUBKEY',
  'SCAPE_EMBEDDED',
  'SCAPE_APP',
];

/** The markers of a Codex agent session are not identified in the repository: this list is a declared gap (docs/gemini-live-test.md, limits), not a protection. */
export const CODEX_SESSION_MARKERS_UNKNOWN: readonly string[] = [];

export const REFUSAL_EXPLICIT_VARIABLE_MISSING = `refused: ${GEMINI_LIVE_VARIABLE}=1 is not set`;
export const REFUSAL_CI = 'refused: CI is set, this test never runs in CI';
export const REFUSAL_LOGIN_ABSENT = 'refused: connexion absente, voir la procédure';
export const REFUSAL_ROOT_NOT_PLAIN = 'refused: racine de connexion non conforme';
export const REFUSAL_FOLDER_NOT_INSPECTABLE = 'refused: a folder of the live test could not be inspected';
export const REFUSAL_NOT_A_TERMINAL = 'refused: the standard input is not a terminal, only a person at a keyboard runs this test';
export const REFUSAL_AGENT_SESSION = 'refused: the environment holds the marker of an agent session:';

/** Throws before any process is started unless a person asked for the run explicitly, from a terminal, outside an agent session. */
export function refuseUnlessItIsASafeInteractiveRun({ environment, stdinIsTerminal }: { environment: NodeJS.ProcessEnv; stdinIsTerminal: boolean }): void {
  const isExplicitlyAsked = environment[GEMINI_LIVE_VARIABLE] === EXPLICIT_OPT_IN;
  if (!isExplicitlyAsked) throw new LiveRefusal(REFUSAL_EXPLICIT_VARIABLE_MISSING);
  const isCiRun = (environment['CI'] ?? '') !== '';
  if (isCiRun) throw new LiveRefusal(REFUSAL_CI);
  if (!stdinIsTerminal) throw new LiveRefusal(REFUSAL_NOT_A_TERMINAL);
  const presentMarkers = [...AGENT_SESSION_MARKERS, ...CODEX_SESSION_MARKERS_UNKNOWN].filter((marker) => marker in environment);
  const isInsideAnAgentSession = presentMarkers.length > 0;
  if (isInsideAnAgentSession) throw new LiveRefusal(`${REFUSAL_AGENT_SESSION} ${presentMarkers.join(', ')}`);
}

/** A folder only its owner can enter (`mkdtemp` creates it with mode 0700), under the temporary folder of the system. */
export function createPrivateTemporaryDirectory(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

type EntryType = 'file' | 'folder' | 'link' | 'other';

interface EntryFacts {
  type: EntryType;
  size: number;
  modifiedAtMs: number;
}

/** What `lstat` says about each entry at the root of a folder, kept in memory under the entry name; the names never leave this module. */
export type RootSnapshot = ReadonlyMap<string, EntryFacts>;

function typeOf(entry: Stats): EntryType {
  if (entry.isSymbolicLink()) return 'link';
  if (entry.isDirectory()) return 'folder';
  return entry.isFile() ? 'file' : 'other';
}

interface SnapshotFileSystem {
  readdir(root: string): string[];
  lstat(path: string): Stats;
}

const REAL_FILE_SYSTEM: SnapshotFileSystem = { readdir: (root) => readdirSync(root), lstat: (path) => lstatSync(path) };

const isAbsentEntry = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';

/**
 * One `lstat` per entry of the root, no file opened and no link followed; an absent root is a root with no entry, and so is an entry removed
 * while the snapshot is taken. Any other failure raises one fixed error: the system error carries a path and an entry name, which never leave this module.
 */
export function snapshotOfTheRootEntries(root: string, fileSystem: SnapshotFileSystem = REAL_FILE_SYSTEM): RootSnapshot {
  refuseARootThatIsNotAPlainFolder(root, fileSystem);
  try {
    const facts = fileSystem.readdir(root).flatMap((name): [string, EntryFacts][] => {
      const entry = lstatOrUndefinedWhenAbsent(fileSystem, join(root, name));
      return entry === undefined ? [] : [[name, { type: typeOf(entry), size: entry.size, modifiedAtMs: entry.mtimeMs }]];
    });
    return new Map(facts);
  } catch (error) {
    if (isAbsentEntry(error)) return new Map();
    throw new LiveRefusal(REFUSAL_FOLDER_NOT_INSPECTABLE);
  }
}

/**
 * Looks at the root with `lstat`, which follows nothing: a symbolic link, a file or any other non-folder is refused with one fixed message, because
 * listing or linking through it would reach a folder the path does not name. An absent root passes: it only means that nothing is there yet.
 */
export function refuseARootThatIsNotAPlainFolder(root: string, fileSystem: SnapshotFileSystem = REAL_FILE_SYSTEM): void {
  const entry = lstatOfTheRoot(root, fileSystem);
  const isAbsent = entry === undefined;
  if (isAbsent) return;
  const isPlainFolder = entry.isDirectory() && !entry.isSymbolicLink();
  if (!isPlainFolder) throw new LiveRefusal(REFUSAL_ROOT_NOT_PLAIN);
}

/** A login root that is not there means no login was made: the run stops before any process, so no real request is spent to learn it. */
export function refuseAnAbsentLoginRoot(root: string, fileSystem: SnapshotFileSystem = REAL_FILE_SYSTEM): void {
  const isAbsent = lstatOfTheRoot(root, fileSystem) === undefined;
  if (isAbsent) throw new LiveRefusal(REFUSAL_LOGIN_ABSENT);
}

function lstatOfTheRoot(root: string, fileSystem: SnapshotFileSystem): Stats | undefined {
  try {
    return lstatOrUndefinedWhenAbsent(fileSystem, root);
  } catch {
    throw new LiveRefusal(REFUSAL_FOLDER_NOT_INSPECTABLE);
  }
}

function lstatOrUndefinedWhenAbsent(fileSystem: SnapshotFileSystem, path: string): Stats | undefined {
  try {
    return fileSystem.lstat(path);
  } catch (error) {
    if (isAbsentEntry(error)) return undefined;
    throw error;
  }
}

/** The snapshots of several roots as one, an entry being told apart by the root it sits in. */
export function snapshotOfTheRoots(roots: readonly string[]): RootSnapshot {
  const entries = roots.flatMap((root, rootIndex) => [...snapshotOfTheRootEntries(root)].map(([name, facts]): [string, EntryFacts] => [`${rootIndex}/${name}`, facts]));
  return new Map(entries);
}

const hasTheSameFacts = (a: EntryFacts, b: EntryFacts): boolean => a.type === b.type && a.size === b.size && a.modifiedAtMs === b.modifiedAtMs;

/** The only thing a report says about the snapshots: unchanged, or how many entries were added, removed and modified. */
export function describeChangeBetween({ before, after }: { before: RootSnapshot; after: RootSnapshot }): string {
  const addedCount = [...after.keys()].filter((name) => !before.has(name)).length;
  const removedCount = [...before.keys()].filter((name) => !after.has(name)).length;
  const modifiedCount = [...before].filter(([name, facts]) => after.has(name) && !hasTheSameFacts(facts, after.get(name)!)).length;
  const isUnchanged = addedCount + removedCount + modifiedCount === 0;
  return isUnchanged ? 'inchangé' : `changé: ${addedCount} ajoutées, ${removedCount} retirées, ${modifiedCount} modifiées`;
}

export type LoginLinkVerdict = 'lien présent' | 'lien absent' | 'lien vers une autre cible' | 'lien remplacé par un fichier';

/** Looks at the entry with `lstat` and at the target of a link with `readlink`; a file that replaced the link is never opened. */
export function verdictOfTheLoginLink({ linkPath, expectedTarget }: { linkPath: string; expectedTarget: string }): LoginLinkVerdict {
  const entry = lstatOrUndefined(linkPath);
  if (entry === undefined) return 'lien absent';
  if (entry.isFile()) return 'lien remplacé par un fichier';
  if (!entry.isSymbolicLink()) return 'lien absent';
  const pointsToTheExpectedTarget = readlinkSync(linkPath) === expectedTarget;
  return pointsToTheExpectedTarget ? 'lien présent' : 'lien vers une autre cible';
}

function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

export type TurnOutcome = 'lien absent' | 'lien présent et tour refusé' | 'tour réussi';

/** The three issues of the live test: no usable login link, a link and a refused turn, or a turn that worked. */
export function outcomeOfTheTurn({ loginLinkVerdict, turnSucceeded }: { loginLinkVerdict: LoginLinkVerdict; turnSucceeded: boolean }): TurnOutcome {
  const isLinkUsable = loginLinkVerdict === 'lien présent' || loginLinkVerdict === 'lien remplacé par un fichier';
  if (!isLinkUsable) return 'lien absent';
  return turnSucceeded ? 'tour réussi' : 'lien présent et tour refusé';
}

/**
 * The paths of the regular files under a session home whose text contains `text`. Links are not followed, files named as login files are not opened,
 * and at the root of the `.gemini` folder only an allowed entry is opened: any other file there is a residue that the assertion on the allowed entries reports.
 */
export function filesHoldingTheText({ root, text }: { root: string; text: string }): string[] {
  const geminiFolder = join(root, '.gemini');
  const search = (folder: string): string[] => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return search(path);
    const isAtTheRootOfTheGeminiFolder = folder === geminiFolder;
    const isAllowedThere = !isAtTheRootOfTheGeminiFolder || ALLOWED_GEMINI_DIR_ENTRIES.has(entry.name);
    const isOpenable = entry.isFile() && isAllowedThere && !LOGIN_FILE_NAMES.has(entry.name);
    return isOpenable && readFileSync(path, 'utf8').includes(text) ? [path] : [];
  });
  return search(root).sort();
}
