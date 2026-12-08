import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { childEnvironmentForGit } from './childEnvironment.js';

const GIT_TIMEOUT_MS = 5000;
const REPOSITORY_ID_HEX_LENGTH = 16;
const PRIVATE_DIRECTORY_MODE = 0o700;
const CARGO_CONFIG_FILE_NAMES = ['config.toml', 'config'];
const TARGET_DIRECTORY_VARIABLES = ['CARGO_TARGET_DIR', 'CARGO_BUILD_TARGET_DIR'];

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

const repositoryIdOf = (commonDirectory: string): string => createHash('sha256').update(commonDirectory).digest('hex').slice(0, REPOSITORY_ID_HEX_LENGTH);

function containsCargoManifest(directory: string): boolean {
  if (existsSync(join(directory, 'Cargo.toml'))) return true;
  try {
    return readdirSync(join(directory, 'apps')).some((app) => existsSync(join(directory, 'apps', app, 'src-tauri', 'Cargo.toml')));
  } catch {
    return false;
  }
}

const TABLE_HEADER = /^\s*\[/;
const BUILD_TABLE_HEADER = /^\s*\[\s*build\s*\]\s*(#.*)?$/;
const TARGET_DIR_ASSIGNMENT = /^\s*target-dir\s*=/;
const DOTTED_TARGET_DIR_ASSIGNMENT = /^\s*build\s*\.\s*target-dir\s*=/;
const INLINE_BUILD_TABLE_WITH_TARGET_DIR = /^\s*build\s*=\s*\{[^}]*target-dir/;

/** A conservative line reader, not a TOML parser: it recognizes the three spellings of build.target-dir and ignores multi-line values and quoted keys. */
export function setsBuildTargetDirectory(cargoConfigText: string): boolean {
  let isInsideBuildTable = false;
  for (const line of cargoConfigText.split('\n')) {
    const isHeader = TABLE_HEADER.test(line);
    if (isHeader) isInsideBuildTable = BUILD_TABLE_HEADER.test(line);
    const isBuildTargetDirectory = isInsideBuildTable && TARGET_DIR_ASSIGNMENT.test(line);
    if (isBuildTargetDirectory || DOTTED_TARGET_DIR_ASSIGNMENT.test(line) || INLINE_BUILD_TABLE_WITH_TARGET_DIR.test(line)) return true;
  }
  return false;
}

function cargoConfigDirectoriesOf(directory: string, parentEnv: NodeJS.ProcessEnv): string[] {
  const directoriesUpToRoot: string[] = [];
  for (let current = resolve(directory); ; current = dirname(current)) {
    directoriesUpToRoot.push(join(current, '.cargo'));
    if (dirname(current) === current) break;
  }
  return [...directoriesUpToRoot, parentEnv.CARGO_HOME ?? join(homedir(), '.cargo')];
}

function isReadableFileSettingBuildTarget(path: string): boolean {
  try {
    return setsBuildTargetDirectory(readFileSync(path, 'utf8'));
  } catch {
    return false;
  }
}

function cargoConfigSetsBuildTarget(directory: string, parentEnv: NodeJS.ProcessEnv): boolean {
  return cargoConfigDirectoriesOf(directory, parentEnv).some((configDirectory) =>
    CARGO_CONFIG_FILE_NAMES.some((fileName) => isReadableFileSettingBuildTarget(join(configDirectory, fileName))));
}

function ensurePrivateDirectory(path: string): boolean {
  mkdirSync(path, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
  const entry = lstatSync(path);
  return entry.isDirectory() && !entry.isSymbolicLink();
}

/**
 * Returns the Cargo target directory every linked worktree of a Cargo repository shares, created on demand under `cargoTargetRoot`,
 * or undefined when none applies: the directory is not a linked worktree, holds no Cargo.toml (root or apps/*\/src-tauri), or the
 * target is already chosen by the environment or by a Cargo config file of the hierarchy (see `setsBuildTargetDirectory` for what is recognized).
 */
export function sharedCargoTargetFor(input: { directory: string; cargoTargetRoot: string; parentEnv: NodeJS.ProcessEnv }): string | undefined {
  const isTargetAlreadyChosenByEnvironment = TARGET_DIRECTORY_VARIABLES.some((name) => (input.parentEnv[name] ?? '') !== '');
  if (isTargetAlreadyChosenByEnvironment) return undefined;
  const directories = gitDirectoriesOf(input.directory);
  if (directories === undefined) return undefined;
  const isLinkedWorktree = directories.gitDirectory !== directories.commonDirectory;
  if (!isLinkedWorktree) return undefined;
  if (!containsCargoManifest(input.directory)) return undefined;
  if (cargoConfigSetsBuildTarget(input.directory, input.parentEnv)) return undefined;
  const target = join(input.cargoTargetRoot, repositoryIdOf(directories.commonDirectory));
  return ensurePrivateDirectory(target) ? target : undefined;
}
