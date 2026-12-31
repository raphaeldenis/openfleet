import { createHash } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, type Stats } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

// Assumption: no process of the same account replaces a managed folder or a login source while a turn runs.
// The checks and the operations resolve a path by name one after the other, so a parent swapped between two of
// them is not detected; the guarantee against that belongs to the OS boundary the runner puts around a turn.
// Open window: the launch check of the settings file and the read of that file by Gemini are two steps; a file
// removed or replaced between them is not detected, and Gemini would then start without its exclusions and token.
// A filesystem may hand the inode of a removed file to the next one, so the ownership of the settings file also rests
// on the preparation counter and the content digest this process holds in memory (never logged, never written).
// A process that restarted holds none of them and has no turn of the previous process to clean: at boot the daemon
// sweeps every entry of the sessions root (`sweepStaleSessions` in harness/claudeCli/tokenFiles.ts, called by
// `startDaemon` in daemon.ts before `resumeAll`), which removes the settings file of an interrupted turn; that
// guarantee holds for a start that reaches `resumeAll`: an error of `rmSync` interrupts the sweep.
// Limits: (1) the proof without digest (a write that failed) assumes every write goes through this service; an
// external rewrite of the same inode is not detected. (2) A file that a closing handle cannot remove, or a failed
// preparation with no identity, stays on disk until the sweep of the next start; the registry forgets it.
// (3) A failed `close` may leave the complete JSON on disk, and a partial write may stop before the token or after it:
// the code treats every failed write as a file that may hold the token.
// What the module does check: links and hard links present before a write, the identity of the settings file
// (taken from the descriptor that wrote it) and of the `.gemini` folder before a delete.

const GEMINI_DIR_NAME = '.gemini';
const SETTINGS_FILE_NAME = 'settings.json';
const ADMIN_POLICY_FILE_NAME = 'openfleet-deny-shell.toml';
const CONVERSATIONS_DIR_NAME = 'tmp';
const LAUNCH_DIR_NAME = 'workspace';
const LOGIN_FILE_NAMES = ['gemini-credentials.json', 'google_accounts.json', 'installation_id', 'projects.json', 'state.json', 'trustedFolders.json'];
const ALLOWED_GEMINI_DIR_ENTRIES: ReadonlySet<string> = new Set([SETTINGS_FILE_NAME, ADMIN_POLICY_FILE_NAME, CONVERSATIONS_DIR_NAME, ...LOGIN_FILE_NAMES]);

const OWNER_ONLY_DIRECTORY = 0o700;
const OWNER_ONLY_FILE = 0o600;
const SINGLE_FOLDER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const EXCLUDED_TOOLS = ['write_file', 'replace', 'run_shell_command', 'web_fetch', 'google_web_search'];
const DENY_SHELL_POLICY = ['[[rule]]', 'toolName = "run_shell_command"', 'decision = "deny"', 'priority = 999', ''].join('\n');

export interface GeminiHomeInput {
  sessionHome: string;
  /** Holds the login files the session home links to; a folder of the login root. */
  repositoryHome: string;
  /** The folder every repository home sits in; never the sessions root, nor inside it, nor around it. */
  loginRoot: string;
  /** The folder the boot sweep empties. */
  sessionsRoot: string;
  /** The home of the user: its `.gemini` folder is never touched. */
  userHome: string;
  repositoryDirectory: string;
  mcpUrl: string;
  mcpToken: string;
}

export interface FileIdentity {
  device: number;
  inode: number;
}

/** What `removeSettingsAfterTurn` needs to find the settings file of a turn again. */
export type SettingsFileToRemove = Pick<PreparedGeminiHome, 'geminiDir' | 'geminiDirIdentity' | 'settingsPath' | 'settingsIdentity' | 'settingsOwnership'>;

/** What the process knows about the settings file it wrote: which preparation of the path wrote it, and the digest of its content. */
export interface SettingsOwnership {
  generation: number;
  /** Digest of the whole settings JSON; absent once a write failed, because the file then holds an unknown prefix of it and (dev, ino) with the generation alone prove it is ours. */
  contentDigest: string | undefined;
}

// The most recent preparation of each settings path, held by this process only. A filesystem may hand the inode
// of a removed file to the next file created, so (dev, ino) alone cannot tell two turns apart.
const latestGenerationBySettingsPath = new Map<string, number>();
let lastGeneration = 0;

/** How many settings paths this process still tracks; a turn that is over or failed to prepare leaves none. */
export function countTrackedSettingsPaths(): number {
  return latestGenerationBySettingsPath.size;
}

function digestOf(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

/** Thrown when a preparation failed after the token was written and the file could not be removed: it names the file that stays. */
export class SettingsFileNotRemovedError extends AggregateError {
  constructor({ errors, settingsPath, remaining }: { errors: unknown[]; settingsPath: string; remaining: SettingsFileToRemove }) {
    super(errors, `the Gemini settings file could not be prepared cleanly and stays on disk: "${settingsPath}"`);
    this.remaining = remaining;
  }

  /** The file left on disk, for a later removal. */
  readonly remaining: SettingsFileToRemove;
}

export interface PreparedGeminiHome {
  geminiDir: string;
  /** Tells the `.gemini` folder of this turn from a folder that replaced it. */
  geminiDirIdentity: FileIdentity;
  settingsPath: string;
  /** Tells the settings file of this turn from the one a later turn writes at the same path. */
  settingsIdentity: FileIdentity;
  /** Tells the settings file of this turn from a file with the same (dev, ino) that a later turn or someone else wrote. */
  settingsOwnership: SettingsOwnership;
  adminPolicyPath: string;
}

/** The login of a repository lives under the login root, outside the sessions root the daemon sweeps at every boot. */
export function repositoryHomeFor({ loginRoot, repositoryName }: { loginRoot: string; repositoryName: string }): string {
  requireAbsolutePath(loginRoot, 'login root');
  requireSingleFolderName(repositoryName, 'repository name');
  return join(loginRoot, repositoryName);
}

export function sessionHomeFor({ sessionsRoot, repositoryName, sessionId }: { sessionsRoot: string; repositoryName: string; sessionId: string }): string {
  requireAbsolutePath(sessionsRoot, 'sessions root');
  requireSingleFolderName(repositoryName, 'repository name');
  requireSingleFolderName(sessionId, 'session id');
  return join(sessionsRoot, 'gemini', repositoryName, 'sessions', sessionId);
}

/** Refuses an unsafe home, then writes the settings, the deny policy and the login links the next Gemini turn reads. */
export function prepareGeminiHome(input: GeminiHomeInput): PreparedGeminiHome {
  requireAbsolutePaths(input);
  refuseASessionHomeThatIsUnsafe(input);
  refuseARepositoryHomeThatIsUnsafe(input);

  const geminiDir = join(input.sessionHome, GEMINI_DIR_NAME);
  refuseSymbolicLinksOnManagedPaths(input.sessionHome);
  refuseASessionHomeThatLeavesTheSessionsRoot(input);
  assertGeminiDirHoldsOnlyAllowedEntries(geminiDir);

  createOwnerOnlyDirectory(input.sessionHome);
  createOwnerOnlyDirectory(geminiDir);
  const geminiDirIdentity = identityOfFolderAt(geminiDir);
  const adminPolicyPath = writeOwnerOnlyFile(join(geminiDir, ADMIN_POLICY_FILE_NAME), DENY_SHELL_POLICY);
  linkLoginFiles({ repositoryGeminiDir: join(input.repositoryHome, GEMINI_DIR_NAME), geminiDir });
  assertGeminiDirHoldsOnlyAllowedEntries(geminiDir);

  const { settingsPath, settingsIdentity, settingsOwnership } = writeSettingsHoldingTheToken({ geminiDir, geminiDirIdentity, input });
  return { geminiDir, geminiDirIdentity, settingsPath, settingsIdentity, settingsOwnership, adminPolicyPath };
}

/** Deletes the settings file this turn wrote, the only file that holds the MCP token; a file or folder another turn put there since stays. */
export function removeSettingsAfterTurn(settings: SettingsFileToRemove): void {
  if (isTheSettingsFileInPlaceOfThisTurn(settings)) rmSync(settings.settingsPath, { force: true });
  forgetTheTurnIfStillTheLatest({ settingsPath: settings.settingsPath, generation: settings.settingsOwnership.generation });
}

/** Stops tracking a file nobody retries to remove: it stays on disk until the boot sweep of the sessions root. */
export function forgetSettingsFileLeftOnDisk({ settingsPath, settingsOwnership }: SettingsFileToRemove): void {
  forgetTheTurnIfStillTheLatest({ settingsPath, generation: settingsOwnership.generation });
}

function forgetTheTurnIfStillTheLatest({ settingsPath, generation }: { settingsPath: string; generation: number }): void {
  if (latestGenerationBySettingsPath.get(settingsPath) === generation) latestGenerationBySettingsPath.delete(settingsPath);
}

/** Thrown before a launch when the settings file in place is not the one this turn prepared. It is internal to the harness: it has no wire error code. */
export class SettingsFileNotInPlaceError extends Error {
  constructor(settingsPath: string) {
    super(`the Gemini settings file in place is not the one this turn prepared: "${settingsPath}"`);
    this.name = 'SettingsFileNotInPlaceError';
  }
}

/** Refuses a launch whose settings file (token, excluded tools) is missing or is not the file this turn wrote. */
export function assertSettingsFileIsInPlace(settings: SettingsFileToRemove): void {
  if (isTheSettingsFileInPlaceOfThisTurn(settings)) return;
  throw new SettingsFileNotInPlaceError(settings.settingsPath);
}

// The proof shared by the cleanup and the launch check: the folder, the (dev, ino), the latest preparation known to this process, the content.
function isTheSettingsFileInPlaceOfThisTurn({ geminiDir, geminiDirIdentity, settingsPath, settingsIdentity, settingsOwnership }: SettingsFileToRemove): boolean {
  const geminiDirEntry = lstatOrUndefined(geminiDir);
  const isTheFolderOfThisTurn = geminiDirEntry?.isDirectory() === true && hasIdentity(geminiDirEntry, geminiDirIdentity);
  if (!isTheFolderOfThisTurn) return false;

  const settingsEntry = lstatOrUndefined(settingsPath);
  const hasTheIdentityOfThisTurn = settingsEntry?.isFile() === true && hasIdentity(settingsEntry, settingsIdentity);
  if (!hasTheIdentityOfThisTurn) return false;

  const isTheLatestPreparationOfThePath = isLatestGeneration({ settingsPath, generation: settingsOwnership.generation });
  if (!isTheLatestPreparationOfThePath) return false;

  const isAnUnfinishedWrite = settingsOwnership.contentDigest === undefined;
  if (isAnUnfinishedWrite) return true;
  return digestOf(readFileSync(settingsPath, 'utf8')) === settingsOwnership.contentDigest;
}

/** A path with no entry has no later turn to protect: this process never prepared it, or its entry was forgotten in this same process (turn over, or removal done). */
function isLatestGeneration({ settingsPath, generation }: { settingsPath: string; generation: number }): boolean {
  const latestGeneration = latestGenerationBySettingsPath.get(settingsPath);
  return latestGeneration === undefined || latestGeneration === generation;
}

function hasIdentity(entry: Stats, identity: FileIdentity): boolean {
  return entry.dev === identity.device && entry.ino === identity.inode;
}

function identityOfFolderAt(path: string): FileIdentity {
  const { dev, ino } = lstatSync(path);
  return { device: dev, inode: ino };
}

// The token is the last thing written, so a failure before this point leaves no file that holds it; a failure
// inside removes the file before the error leaves, or names the file that stays. The identity comes from the descriptor
// and is taken before the token is written, so a file that holds the token is always one the caller can find again.
function writeSettingsHoldingTheToken({ geminiDir, geminiDirIdentity, input }: { geminiDir: string; geminiDirIdentity: FileIdentity; input: GeminiHomeInput }): { settingsPath: string; settingsIdentity: FileIdentity; settingsOwnership: SettingsOwnership } {
  const settingsPath = join(geminiDir, SETTINGS_FILE_NAME);
  const settingsContent = JSON.stringify(settingsFor(input));
  const settingsOwnership: SettingsOwnership = { generation: ++lastGeneration, contentDigest: digestOf(settingsContent) };
  rmSync(settingsPath, { force: true });
  const descriptor = openSync(settingsPath, 'wx', OWNER_ONLY_FILE);
  latestGenerationBySettingsPath.set(settingsPath, settingsOwnership.generation);
  const preparationErrors: unknown[] = [];
  let settingsIdentity: FileIdentity | undefined;
  try {
    const { dev, ino } = fstatSync(descriptor);
    settingsIdentity = { device: dev, inode: ino };
    writeFileSync(descriptor, settingsContent);
  } catch (writeError) {
    preparationErrors.push(writeError);
  }
  try {
    closeSync(descriptor);
  } catch (closeError) {
    preparationErrors.push(closeError);
  }
  const hasNoPreparationError = preparationErrors.length === 0;
  if (hasNoPreparationError && settingsIdentity !== undefined) return { settingsPath, settingsIdentity, settingsOwnership };
  const ownershipOfAnUnfinishedWrite: SettingsOwnership = { generation: settingsOwnership.generation, contentDigest: undefined };
  const remaining = settingsIdentity === undefined ? undefined : { geminiDir, geminiDirIdentity, settingsPath, settingsIdentity, settingsOwnership: ownershipOfAnUnfinishedWrite };
  return throwAfterRemovingTheSettingsFile({ settingsPath, generation: settingsOwnership.generation, preparationErrors, remaining });
}

// The write, the close and the removal each report their own error: one error leaves as it is, several leave together.
// A file that could not be removed leaves as a SettingsFileNotRemovedError; with no identity (the descriptor was never read) no token was written.
function throwAfterRemovingTheSettingsFile({ settingsPath, generation, preparationErrors, remaining }: { settingsPath: string; generation: number; preparationErrors: unknown[]; remaining: SettingsFileToRemove | undefined }): never {
  const errors = [...preparationErrors];
  try {
    rmSync(settingsPath, { force: true });
    forgetTheTurnIfStillTheLatest({ settingsPath, generation });
  } catch (removalError) {
    errors.push(removalError);
    if (remaining !== undefined) throw new SettingsFileNotRemovedError({ errors, settingsPath, remaining });
    forgetTheTurnIfStillTheLatest({ settingsPath, generation });
  }
  const hasASingleError = errors.length === 1;
  if (hasASingleError) throw errors[0];
  throw new AggregateError(errors, `the Gemini settings file could not be prepared cleanly: "${settingsPath}"`);
}

/** Throws on the first entry of the Gemini folder that is not on the closed list; an absent folder holds nothing. */
export function assertGeminiDirHoldsOnlyAllowedEntries(geminiDir: string): void {
  if (!existsSync(geminiDir)) return;
  const intruder = readdirSync(geminiDir).find((entryName) => !ALLOWED_GEMINI_DIR_ENTRIES.has(entryName));
  if (intruder === undefined) return;
  throw new Error(`the Gemini folder ${geminiDir} holds an entry that is not allowed: "${intruder}"`);
}

function settingsFor({ mcpUrl, mcpToken }: GeminiHomeInput): Record<string, unknown> {
  return {
    advanced: { ignoreLocalEnv: true },
    general: { checkpointing: { enabled: false } },
    privacy: { usageStatisticsEnabled: false },
    telemetry: { enabled: false },
    tools: { exclude: EXCLUDED_TOOLS },
    mcpServers: { openfleet: { type: 'http', url: mcpUrl, headers: { Authorization: `Bearer ${mcpToken}` } } },
  };
}

function requireAbsolutePaths({ sessionHome, repositoryHome, loginRoot, sessionsRoot, userHome, repositoryDirectory }: GeminiHomeInput): void {
  requireAbsolutePath(sessionHome, 'session home');
  requireAbsolutePath(repositoryHome, 'repository home');
  requireAbsolutePath(loginRoot, 'login root');
  requireAbsolutePath(sessionsRoot, 'sessions root');
  requireAbsolutePath(userHome, 'user home');
  requireAbsolutePath(repositoryDirectory, 'repository directory');
}

function requireAbsolutePath(path: string, label: string): void {
  if (isAbsolute(path)) return;
  throw new Error(`refusing a ${label} that is not an absolute path: "${path}"`);
}

function refuseASessionHomeThatLeavesTheSessionsRoot({ sessionHome, sessionsRoot }: GeminiHomeInput): void {
  const realSessionHome = resolveThroughSymlinks(sessionHome);
  const realSessionsRoot = resolveThroughSymlinks(sessionsRoot);
  const isStrictlyInsideSessionsRoot = realSessionHome !== realSessionsRoot && isSameOrInside({ path: realSessionHome, folder: realSessionsRoot });
  if (!isStrictlyInsideSessionsRoot) throw new Error(`refusing a Gemini session home that resolves outside the sessions root: "${sessionHome}"`);
}

function refuseASessionHomeThatIsUnsafe({ sessionHome, userHome, repositoryDirectory }: GeminiHomeInput): void {
  const realSessionHome = resolveThroughSymlinks(sessionHome);
  const realUserGeminiDir = resolveThroughSymlinks(join(userHome, GEMINI_DIR_NAME));
  const realRepositoryDirectory = resolveThroughSymlinks(repositoryDirectory);

  const isInsideUserGeminiDir = isSameOrInside({ path: realSessionHome, folder: realUserGeminiDir });
  const containsUserGeminiDir = isSameOrInside({ path: realUserGeminiDir, folder: realSessionHome });
  if (isInsideUserGeminiDir || containsUserGeminiDir) {
    throw new Error(`refusing a Gemini session home that is, contains or sits inside the user gemini folder: "${sessionHome}"`);
  }

  const isInsideRepository = isSameOrInside({ path: realSessionHome, folder: realRepositoryDirectory });
  if (isInsideRepository) throw new Error(`refusing a Gemini session home inside the repository: "${sessionHome}"`);
}

/** Refuses a login root that the boot sweep of the sessions root reaches or that contains the sessions root; both paths are compared by real path. */
export function refuseASessionsRootThatOverlapsTheLoginRoot({ loginRoot, sessionsRoot }: { loginRoot: string; sessionsRoot: string }): void {
  const realLoginRoot = resolveThroughSymlinks(loginRoot);
  const realSessionsRoot = resolveThroughSymlinks(sessionsRoot);
  const isSweptWithTheSessionsRoot = isSameOrInside({ path: realLoginRoot, folder: realSessionsRoot });
  const containsTheSessionsRoot = isSameOrInside({ path: realSessionsRoot, folder: realLoginRoot });
  if (isSweptWithTheSessionsRoot || containsTheSessionsRoot) {
    throw new Error(`refusing a login root that is, contains or sits inside the sessions root: "${loginRoot}"`);
  }
}

function refuseARepositoryHomeThatIsUnsafe(input: GeminiHomeInput): void {
  refuseASessionsRootThatOverlapsTheLoginRoot(input);
  const { repositoryHome, loginRoot, userHome, repositoryDirectory } = input;
  const realRepositoryHome = resolveThroughSymlinks(repositoryHome);
  const isInsideLoginRoot = isSameOrInside({ path: realRepositoryHome, folder: resolveThroughSymlinks(loginRoot) });
  if (!isInsideLoginRoot) throw new Error(`refusing a repository home that resolves outside the login root: "${repositoryHome}"`);
  const realUserGeminiDir = resolveThroughSymlinks(join(userHome, GEMINI_DIR_NAME));
  const realRepositoryDirectory = resolveThroughSymlinks(repositoryDirectory);

  const containsUserGeminiDir = isSameOrInside({ path: realUserGeminiDir, folder: realRepositoryHome });
  const isInsideUserGeminiDir = isSameOrInside({ path: realRepositoryHome, folder: realUserGeminiDir });
  const isInsideRepository = isSameOrInside({ path: realRepositoryHome, folder: realRepositoryDirectory });
  if (containsUserGeminiDir || isInsideUserGeminiDir || isInsideRepository) {
    throw new Error(`refusing a repository home that is, contains or sits inside the user gemini folder or the repository: "${repositoryHome}"`);
  }

  refuseASymbolicLinkAt(join(repositoryHome, GEMINI_DIR_NAME));
}

function refuseSymbolicLinksOnManagedPaths(sessionHome: string): void {
  const geminiDir = join(sessionHome, GEMINI_DIR_NAME);
  const managedPaths = [sessionHome, join(sessionHome, LAUNCH_DIR_NAME), geminiDir, join(geminiDir, CONVERSATIONS_DIR_NAME), join(geminiDir, SETTINGS_FILE_NAME), join(geminiDir, ADMIN_POLICY_FILE_NAME)];
  managedPaths.forEach(refuseASymbolicLinkAt);
}

function refuseASymbolicLinkAt(path: string): void {
  const entry = lstatOrUndefined(path);
  const isSymbolicLink = entry?.isSymbolicLink() === true;
  if (isSymbolicLink) throw new Error(`refusing a symbolic link at a path the Gemini home manages: "${path}"`);
}

function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    const isAbsent = (error as NodeJS.ErrnoException).code === 'ENOENT';
    if (isAbsent) return undefined;
    throw error;
  }
}

/** Follows the symlinks of the deepest existing ancestor, then appends the part that does not exist yet. */
export function resolveThroughSymlinks(path: string): string {
  const absolutePath = resolve(path);
  if (existsSync(absolutePath)) return realpathSync(absolutePath);
  const parent = dirname(absolutePath);
  const isRoot = parent === absolutePath;
  if (isRoot) return absolutePath;
  return join(resolveThroughSymlinks(parent), basename(absolutePath));
}

export function isSameOrInside({ path, folder }: { path: string; folder: string }): boolean {
  const pathFromFolder = relative(folder, path);
  const isSame = pathFromFolder === '';
  const isOutside = pathFromFolder === '..' || pathFromFolder.startsWith(`..${sep}`) || isAbsolute(pathFromFolder);
  return isSame || !isOutside;
}

function requireSingleFolderName(name: string, label: string): void {
  if (SINGLE_FOLDER_NAME_PATTERN.test(name)) return;
  throw new Error(`refusing a ${label} that is not a single folder name: "${name}"`);
}

function createOwnerOnlyDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: OWNER_ONLY_DIRECTORY });
  chmodSync(directory, OWNER_ONLY_DIRECTORY);
}

function writeOwnerOnlyFile(path: string, content: string): string {
  rmSync(path, { force: true });
  writeFileSync(path, content, { flag: 'wx', mode: OWNER_ONLY_FILE });
  return path;
}

// A regular file with a single name: a file that has another name may be the same data as a file outside the repository home.
function isTrustedLoginSource(source: string): boolean {
  const entry = lstatOrUndefined(source);
  const isRegularFile = entry?.isFile() === true;
  const hasASingleName = entry?.nlink === 1;
  return isRegularFile && hasASingleName;
}

function linkLoginFiles({ repositoryGeminiDir, geminiDir }: { repositoryGeminiDir: string; geminiDir: string }): void {
  for (const fileName of LOGIN_FILE_NAMES) {
    const source = join(repositoryGeminiDir, fileName);
    const linkPath = join(geminiDir, fileName);
    rmSync(linkPath, { force: true });
    if (isTrustedLoginSource(source)) symlinkSync(source, linkPath);
  }
}
