import { closeSync, existsSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const CONFIG_MAXIMUM_BYTES = 1024 * 1024;
const POINTER_FILE_MAXIMUM_BYTES = 4_096;
const GITDIR_POINTER = /^gitdir: (?<path>.+)$/;
const SECTION_HEADER = /^\[\s*(?<name>[A-Za-z0-9.-]+)(?:\s+"(?<subsection>[^"\\]*)")?\s*\](?<rest>.*)$/;
const KEY_VALUE = /^(?<key>[A-Za-z][A-Za-z0-9-]*)\s*=\s*(?<value>.*)$/;
const UNSAFE_IN_VALUE = /["\\;#\u0000-\u0008\u000a-\u001f\u007f]/;
const INCLUDE_SECTIONS = new Set(['include', 'includeif']);

/** Reads a whole file of at most `maximumBytes` through one descriptor; undefined when it is missing, not a file, larger or unreadable. */
function readSmallFile({ path, maximumBytes }: { path: string; maximumBytes: number }): string | undefined {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, 'r');
    const status = fstatSync(descriptor);
    if (!status.isFile() || status.size > maximumBytes) return undefined;
    const buffer = Buffer.alloc(status.size);
    const bytesRead = readSync(descriptor, buffer, 0, status.size, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } catch {
    return undefined;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

/** The Git directory of the repository `directory` belongs to: a `.git` folder, or the target of a `.git` file (linked worktree, submodule). */
function gitDirectoryOf(directory: string): string | undefined {
  for (let current = directory; ; current = dirname(current)) {
    const dotGit = join(current, '.git');
    const entry = existsSync(dotGit) ? lstatSync(dotGit) : undefined;
    if (entry?.isDirectory()) return dotGit;
    if (entry?.isFile()) {
      const pointer = readSmallFile({ path: dotGit, maximumBytes: POINTER_FILE_MAXIMUM_BYTES })?.trim();
      const target = pointer === undefined ? undefined : GITDIR_POINTER.exec(pointer)?.groups?.['path'];
      return target === undefined ? undefined : resolve(current, target);
    }
    const isRoot = dirname(current) === current;
    if (isRoot) return undefined;
  }
}

/** The directory that holds the shared `config`: the `commondir` of a linked worktree, otherwise the Git directory itself. */
function commonDirectoryOf(gitDirectory: string): string | undefined {
  const commondirFile = join(gitDirectory, 'commondir');
  if (!existsSync(commondirFile)) return gitDirectory;
  const target = readSmallFile({ path: commondirFile, maximumBytes: POINTER_FILE_MAXIMUM_BYTES })?.trim();
  if (target === undefined || target === '') return undefined;
  return isAbsolute(target) ? target : resolve(gitDirectory, target);
}

/**
 * The first `url` of `[remote "origin"]` in the text of a config file, or undefined when the file holds anything this reader does not read
 * the way Git does: an include, a per-worktree config switch, a legacy `[remote.x]` section, a quote, a backslash, a comment sign or a
 * control character in the value, a continued line.
 */
function originUrlOfConfig(configText: string): string | undefined {
  let isInOrigin = false;
  let originUrl: string | undefined;
  for (const rawLine of configText.split('\n')) {
    const line = rawLine.trim();
    const isBlankOrComment = line === '' || line.startsWith('#') || line.startsWith(';');
    if (isBlankOrComment) continue;
    if (line.endsWith('\\')) return undefined;
    const section = SECTION_HEADER.exec(line)?.groups;
    if (section !== undefined) {
      const name = section['name']!.toLowerCase();
      const rest = section['rest']!.trim();
      const hasEntryAfterHeader = rest !== '' && !rest.startsWith('#') && !rest.startsWith(';');
      const isUnreadableSection = INCLUDE_SECTIONS.has(name) || name.startsWith('remote.') || hasEntryAfterHeader;
      if (isUnreadableSection) return undefined;
      isInOrigin = name === 'remote' && section['subsection'] === 'origin';
      continue;
    }
    const entry = KEY_VALUE.exec(line)?.groups;
    const key = entry?.['key']?.toLowerCase();
    if (key === 'worktreeconfig') return undefined;
    const isFirstOriginUrl = isInOrigin && key === 'url' && originUrl === undefined;
    if (!isFirstOriginUrl) continue;
    const value = entry!['value']!.trim();
    if (UNSAFE_IN_VALUE.test(value)) return undefined;
    originUrl = value;
  }
  return originUrl === '' ? undefined : originUrl;
}

/**
 * Returns the `url` of the `origin` remote declared in the Git config file of the repository `directory` belongs to, as written there, or
 * undefined when it cannot be read with certainty. No process runs and no `url.<base>.insteadOf` rewrite applies. A per-worktree
 * `config.worktree` makes the answer undefined: Git would read it after the shared config.
 */
export function readOriginUrl(directory: string): string | undefined {
  try {
    const gitDirectory = gitDirectoryOf(realpathSync.native(directory));
    const commonDirectory = gitDirectory === undefined ? undefined : commonDirectoryOf(gitDirectory);
    if (gitDirectory === undefined || commonDirectory === undefined) return undefined;
    const hasPerWorktreeConfig = [gitDirectory, commonDirectory].some((folder) => existsSync(join(folder, 'config.worktree')));
    if (hasPerWorktreeConfig) return undefined;
    const configText = readSmallFile({ path: join(commonDirectory, 'config'), maximumBytes: CONFIG_MAXIMUM_BYTES });
    return configText === undefined ? undefined : originUrlOfConfig(configText);
  } catch {
    return undefined;
  }
}
