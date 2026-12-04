import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { readableConfigReason } from '../../configReason.js';
import { log } from '../../logger.js';
import { isRepositoryEntry } from './originRepository.js';

export interface GeminiCliSettings {
  /** Entries `organisation/name.git` (`acme/example-app.git`) of the repositories reserved for Gemini; none by default. */
  reservedRepositories: string[];
  /** The pinned Gemini executable; absent when the config does not name one. */
  binaryPath?: string;
}

const MAXIMUM_CONFIG_BYTES = 1024 * 1024;
const GeminiCliObjectSchema = z.record(z.string(), z.unknown());
const ReservedRepositoriesSchema = z.array(z.unknown());
const BinaryPathSchema = z.string().min(1).refine(isAbsolute, 'the path is absolute');

/**
 * Reads the `geminiCli` key of config.json. Each field is validated on its own: an invalid field is ignored with a
 * warning and the other keeps its valid value. A section that is not an object reserves nothing, with a warning. A file that is
 * unreadable, not a regular file or not valid JSON reserves nothing and writes no line: the main config check refuses that boot.
 */
export function loadGeminiCliSettings(configPath: string): GeminiCliSettings {
  const nothingReserved: GeminiCliSettings = { reservedRepositories: [] };
  try {
    const config = readConfigText(configPath);
    if (config === 'missing') return nothingReserved;
    if (config === 'too_large') {
      log('warn', `geminiCli config at ${configPath} is ignored, nothing is reserved: the file is 1 MiB or more`);
      return nothingReserved;
    }
    const rawSection = JSON.parse(config)?.geminiCli;
    if (rawSection === undefined) return nothingReserved;
    const section = GeminiCliObjectSchema.safeParse(rawSection);
    if (section.success) return settingsFrom(section.data, configPath);
    log('warn', `geminiCli config at ${configPath} is ignored, nothing is reserved: ${readableConfigReason(section.error)}`);
  } catch {
    // A file that cannot be read or parsed is refused by the main config check, which owns the single line of a refused boot.
    return nothingReserved;
  }
  return nothingReserved;
}

/** Reads the whole file through one descriptor, so a file that grows or is replaced after the size check cannot exceed the cap. */
function readConfigText(configPath: string): string | 'missing' | 'too_large' {
  let descriptor: number;
  try {
    descriptor = openSync(configPath, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
  try {
    const status = fstatSync(descriptor);
    if (!status.isFile()) throw new Error('config.json is not a regular file');
    const { size } = status;
    if (size >= MAXIMUM_CONFIG_BYTES) return 'too_large';
    const buffer = Buffer.alloc(size);
    const bytesRead = readSync(descriptor, buffer, 0, size, 0);
    if (bytesRead !== size) return 'too_large';
    return buffer.toString('utf8');
  } finally {
    closeSync(descriptor);
  }
}

function settingsFrom(section: Record<string, unknown>, configPath: string): GeminiCliSettings {
  const reservedRepositories = validReservedRepositories(section.reservedRepositories, configPath);
  const binaryPath = validBinaryPath(section.binaryPath, configPath);
  return binaryPath === undefined ? { reservedRepositories } : { reservedRepositories, binaryPath };
}

function validReservedRepositories(rawValue: unknown, configPath: string): string[] {
  if (rawValue === undefined) return [];
  const list = ReservedRepositoriesSchema.safeParse(rawValue);
  if (!list.success) {
    log('warn', `geminiCli.reservedRepositories at ${configPath} is ignored, nothing is reserved: ${readableConfigReason(list.error)}`);
    return [];
  }
  return list.data.flatMap((entry) => validReservedRepositoryName(entry, configPath));
}

function validReservedRepositoryName(entry: unknown, configPath: string): string[] {
  if (isRepositoryEntry(entry)) return [entry];
  log('warn', `an entry of geminiCli.reservedRepositories at ${configPath} is ignored: it must be organisation/name.git`);
  return [];
}

function validBinaryPath(rawValue: unknown, configPath: string): string | undefined {
  if (rawValue === undefined) return undefined;
  const path = BinaryPathSchema.safeParse(rawValue);
  if (path.success) return path.data;
  log('warn', `geminiCli.binaryPath at ${configPath} is ignored, no Gemini binary is pinned: ${readableConfigReason(path.error)}`);
  return undefined;
}
