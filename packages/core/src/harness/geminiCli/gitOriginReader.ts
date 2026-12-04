import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, realpathSync, type Stats } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const CONFIG_MAXIMUM_BYTES = 1024 * 1024;
const POINTER_FILE_MAXIMUM_BYTES = 4_096;
const GITDIR_POINTER = /^gitdir: (?<path>.+)$/;
const STRICT_SECTION_HEADER = /^\[(?<name>[A-Za-z][A-Za-z0-9.-]*)(?:[ \t]+"(?<subsection>[^"\\\u0000-\u001f\u007f]*)")?\][ \t]*(?:[#;].*)?$/;
const KEY_WITH_VALUE = /^(?<key>[A-Za-z][A-Za-z0-9-]*)[ \t]*=[ \t]*(?<value>.*)$/;
const KEY_WITHOUT_VALUE = /^(?<key>[A-Za-z][A-Za-z0-9-]*)$/;
const NOT_PRINTABLE_ASCII = /[^\u0020-\u007e]/;
const COMMENT_OR_QUOTE_OR_BACKSLASH = /["\\;#]/;
const INCLUDE_SECTIONS = new Set(['include', 'includeif']);
const BLANKS_GIT_TRIMS = /^[ \t]+|[ \t]+$/g;

const withoutOneFinalCarriageReturn = (line: string): string => (line.endsWith('\r') ? line.slice(0, -1) : line);
const trimLikeGit = (text: string): string => text.replace(BLANKS_GIT_TRIMS, '');

/**
 * Reads a whole file of fewer than `capBytes` through one descriptor, opened without blocking; undefined when it is missing, not a regular
 * file, at or above the cap, or read short (a file that changed while it was read).
 */
function readWholeSmallFile({ path, capBytes }: { path: string; capBytes: number }): string | undefined {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const status = fstatSync(descriptor);
    if (!status.isFile() || status.size >= capBytes) return undefined;
    const buffer = Buffer.alloc(status.size);
    const bytesRead = readSync(descriptor, buffer, 0, status.size, 0);
    return bytesRead === status.size ? buffer.toString('utf8') : undefined;
  } catch {
    return undefined;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

type GitDirectoryFound = { gitDirectory: string } | 'refused' | 'none';

/** The Git directory of the repository `directory` belongs to: a `.git` folder, or the target of a regular `.git` file (linked worktree, submodule). */
function gitDirectoryOf(directory: string): GitDirectoryFound {
  for (let current = directory; ; current = dirname(current)) {
    const dotGit = join(current, '.git');
    const entry = lstatOrUndefined(dotGit);
    if (entry?.isDirectory()) return { gitDirectory: dotGit };
    if (entry?.isFile()) {
      const pointer = readWholeSmallFile({ path: dotGit, capBytes: POINTER_FILE_MAXIMUM_BYTES })?.trim();
      const target = pointer === undefined ? undefined : GITDIR_POINTER.exec(pointer)?.groups?.['path'];
      return target === undefined ? 'refused' : { gitDirectory: resolve(current, target) };
    }
    if (entry !== undefined) return 'refused';
    const isRoot = dirname(current) === current;
    if (isRoot) return 'none';
  }
}

function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

/** The directory that holds the shared `config`: the `commondir` of a linked worktree, otherwise the Git directory itself. */
function commonDirectoryOf(gitDirectory: string): string | undefined {
  const commondirFile = join(gitDirectory, 'commondir');
  const hasCommondir = lstatOrUndefined(commondirFile) !== undefined;
  if (!hasCommondir) return gitDirectory;
  const target = readWholeSmallFile({ path: commondirFile, capBytes: POINTER_FILE_MAXIMUM_BYTES })?.trim();
  if (target === undefined || target === '') return undefined;
  return isAbsolute(target) ? target : resolve(gitDirectory, target);
}

/**
 * The first `url` of `[remote "origin"]` in the text of a config file, or undefined when the file holds anything this reader does not read
 * exactly the way Git does: a line that opens with `[` and is not a strict section header, an include, any mention of `worktreeConfig` (with
 * a value or without), a legacy `[remote.x]` section, a quote, backslash, comment sign, control, non-ASCII or edge character other than
 * a space or tab in the url, a continued line.
 */
function originUrlOfConfig(configText: string): string | undefined {
  let isInOrigin = false;
  let originUrl: string | undefined;
  for (const rawLine of configText.split('\n')) {
    const line = trimLikeGit(withoutOneFinalCarriageReturn(rawLine));
    const isBlankOrComment = line === '' || line.startsWith('#') || line.startsWith(';');
    if (isBlankOrComment) continue;
    if (line.endsWith('\\')) return undefined;
    if (line.startsWith('[')) {
      const section = STRICT_SECTION_HEADER.exec(line)?.groups;
      if (section === undefined) return undefined;
      const name = section['name']!.toLowerCase();
      const isUnreadableSection = INCLUDE_SECTIONS.has(name) || name.startsWith('remote.');
      if (isUnreadableSection) return undefined;
      isInOrigin = name === 'remote' && section['subsection'] === 'origin';
      continue;
    }
    const entry = (KEY_WITH_VALUE.exec(line) ?? KEY_WITHOUT_VALUE.exec(line))?.groups;
    if (entry === undefined) return undefined;
    const key = entry['key']!.toLowerCase();
    if (key === 'worktreeconfig') return undefined;
    const isFirstOriginUrl = isInOrigin && key === 'url' && originUrl === undefined;
    if (!isFirstOriginUrl) continue;
    const value = trimLikeGit(entry['value'] ?? '');
    const isUnsafe = value === '' || NOT_PRINTABLE_ASCII.test(value) || COMMENT_OR_QUOTE_OR_BACKSLASH.test(value);
    if (isUnsafe) return undefined;
    originUrl = value;
  }
  return originUrl;
}

/**
 * Returns the `url` of the `origin` remote declared in the Git config file of the repository `directory` belongs to, as written there, or
 * undefined when it cannot be read with certainty. No process runs and no `url.<base>.insteadOf` rewrite applies. A `.git` that is a link or
 * a special file, a `config.worktree`, or a file that is not read whole and regular makes the answer undefined.
 */
export function readOriginUrl(directory: string): string | undefined {
  try {
    const found = gitDirectoryOf(realpathSync.native(directory));
    if (found === 'refused' || found === 'none') return undefined;
    const commonDirectory = commonDirectoryOf(found.gitDirectory);
    if (commonDirectory === undefined) return undefined;
    const hasPerWorktreeConfig = [found.gitDirectory, commonDirectory].some((folder) => existsSync(join(folder, 'config.worktree')));
    if (hasPerWorktreeConfig) return undefined;
    const configText = readWholeSmallFile({ path: join(commonDirectory, 'config'), capBytes: CONFIG_MAXIMUM_BYTES });
    return configText === undefined ? undefined : originUrlOfConfig(configText);
  } catch {
    return undefined;
  }
}
