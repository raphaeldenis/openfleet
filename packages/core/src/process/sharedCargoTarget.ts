import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { log } from '../logger.js';
import { childEnvironmentForGit } from './childEnvironment.js';

const GIT_TIMEOUT_MS = 5000;
const REPOSITORY_ID_HEX_LENGTH = 16;
const PRIVATE_DIRECTORY_MODE = 0o700;
const CARGO_CONFIG_FILE_NAMES = ['config.toml', 'config'];
const TARGET_DIRECTORY_VARIABLES = ['CARGO_TARGET_DIR', 'CARGO_BUILD_TARGET_DIR'];
const MAX_CARGO_CONFIG_BYTES = 256 * 1024;
const TARGET_DIRECTORY_KEY = 'target-dir';
const BACKSLASH = '\\';

interface GitDirectories { gitDirectory: string; commonDirectory: string }

function gitDirectoriesOf(directory: string): GitDirectories | undefined {
  try {
    const output = execFileSync('git', ['rev-parse', '--git-dir', '--git-common-dir'], {
      cwd: directory, encoding: 'utf8', env: childEnvironmentForGit(process.env), timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const [gitDirectory, commonDirectory] = output.trim().split('\n').map((line) => realpathSync(resolve(directory, line)));
    return { gitDirectory: gitDirectory!, commonDirectory: commonDirectory! };
  } catch {
    return undefined;
  }
}

export const repositoryIdOf =(commonDirectory: string): string => createHash('sha256').update(commonDirectory).digest('hex').slice(0, REPOSITORY_ID_HEX_LENGTH);

function tauriManifestDirectoriesOf(directory: string): string[] {
  try {
    return readdirSync(join(directory, 'apps'))
      .map((app) => join(directory, 'apps', app, 'src-tauri'))
      .filter((tauriDirectory) => existsSync(join(tauriDirectory, 'Cargo.toml')));
  } catch {
    return [];
  }
}

/** The directories Cargo can be started in for this repository: the session directory (where the CLI starts) and each src-tauri that holds a manifest. */
function cargoStartDirectoriesOf(sessionDirectory: string): string[] {
  const rootManifestDirectories = existsSync(join(sessionDirectory, 'Cargo.toml')) ? [sessionDirectory] : [];
  const tauriDirectories = tauriManifestDirectoriesOf(sessionDirectory);
  const isCargoRepository = rootManifestDirectories.length + tauriDirectories.length > 0;
  return isCargoRepository ? [sessionDirectory, ...tauriDirectories] : [];
}

function cargoConfigDirectoriesFrom(startDirectory: string, parentEnv: NodeJS.ProcessEnv): string[] {
  const ancestorConfigDirectories: string[] = [];
  for (let current = resolve(startDirectory); ; current = dirname(current)) {
    ancestorConfigDirectories.push(join(current, '.cargo'));
    if (dirname(current) === current) break;
  }
  const cargoHome = resolve(startDirectory, parentEnv.CARGO_HOME ?? join(homedir(), '.cargo'));
  return [...ancestorConfigDirectories, cargoHome];
}

const isMissingFile = (error: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');

/** True when the text may set build.target-dir: any mention of the key (any case, table, quoting or comment) or any backslash, since an escape can spell the key. */
export function mayMentionTargetDirectory(cargoConfigText: string): boolean {
  const mentionsKey = cargoConfigText.toLowerCase().includes(TARGET_DIRECTORY_KEY);
  return mentionsKey || cargoConfigText.includes(BACKSLASH);
}

/** A Cargo config file that is present but too big, not UTF-8, unreadable or mentioning the key makes the reader abstain; a missing file does not. */
function isCargoConfigFileAbstaining(path: string): boolean {
  try {
    const status = statSync(path);
    const isRegularFileWithinBound = status.isFile() && status.size <= MAX_CARGO_CONFIG_BYTES;
    if (!isRegularFileWithinBound) return true;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path));
    return mayMentionTargetDirectory(text);
  } catch (error) {
    return !isMissingFile(error);
  }
}

function cargoConfigsAbstain(startDirectories: string[], parentEnv: NodeJS.ProcessEnv): boolean {
  const configDirectories = startDirectories.flatMap((startDirectory) => cargoConfigDirectoriesFrom(startDirectory, parentEnv));
  const configFiles = [...new Set(configDirectories)].flatMap((configDirectory) => CARGO_CONFIG_FILE_NAMES.map((fileName) => join(configDirectory, fileName)));
  return configFiles.some(isCargoConfigFileAbstaining);
}

const isPlainDirectory = (path: string): boolean => {
  const entry = lstatSync(path);
  return entry.isDirectory() && !entry.isSymbolicLink();
};

/** Creates `<root>/<repositoryId>`, refusing a root that resolves outside its own parent (a symlinked cargo-target) and any non-directory in the way. */
function ensureRepositoryTargetDirectory(input: { cargoTargetRoot: string; repositoryId: string }): string {
  const openfleetHome = dirname(input.cargoTargetRoot);
  mkdirSync(openfleetHome, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
  mkdirSync(input.cargoTargetRoot, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
  const expectedRoot = join(realpathSync(openfleetHome), basename(input.cargoTargetRoot));
  const isRootInsideHome = isPlainDirectory(input.cargoTargetRoot) && realpathSync(input.cargoTargetRoot) === expectedRoot;
  if (!isRootInsideHome) throw new Error('the cargo-target root is not a plain directory inside OPENFLEET_HOME');
  const target = join(input.cargoTargetRoot, input.repositoryId);
  try {
    mkdirSync(target, { mode: PRIVATE_DIRECTORY_MODE });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  if (!isPlainDirectory(target)) throw new Error('the repository target path is not a plain directory');
  return target;
}

/**
 * Returns the Cargo target directory every linked worktree of a Cargo repository shares, created on demand under `cargoTargetRoot`,
 * or undefined when none applies: a target variable is present in the environment (even empty), the directory is not a linked
 * worktree, holds no Cargo.toml (root or apps/*\/src-tauri), a Cargo config file of the hierarchy may set build.target-dir
 * (conservative: see `mayMentionTargetDirectory`), or the cache directory cannot be created safely (logged, never thrown).
 */
export function sharedCargoTargetFor(input: { directory: string; cargoTargetRoot: string; parentEnv: NodeJS.ProcessEnv }): string | undefined {
  const isTargetAlreadyChosenByEnvironment = TARGET_DIRECTORY_VARIABLES.some((name) => input.parentEnv[name] !== undefined);
  if (isTargetAlreadyChosenByEnvironment) return undefined;
  const directories = gitDirectoriesOf(input.directory);
  if (directories === undefined) return undefined;
  const isLinkedWorktree = directories.gitDirectory !== directories.commonDirectory;
  if (!isLinkedWorktree) return undefined;
  const startDirectories = cargoStartDirectoriesOf(input.directory);
  const isCargoRepository = startDirectories.length > 0;
  if (!isCargoRepository) return undefined;
  if (cargoConfigsAbstain(startDirectories, input.parentEnv)) return undefined;
  try {
    return ensureRepositoryTargetDirectory({ cargoTargetRoot: input.cargoTargetRoot, repositoryId: repositoryIdOf(directories.commonDirectory) });
  } catch (error) {
    log('warn', 'sharedCargoTarget: the shared Cargo target directory is unavailable, the child keeps its own per-worktree target', error, { code: 'cargo_target_unavailable' });
    return undefined;
  }
}
