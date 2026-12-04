import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { readableConfigReason } from '../../configReason.js';
import { log } from '../../logger.js';

export interface GeminiCliSettings {
  /** Origin names (`example-app.git`) of the repositories reserved for Gemini; none by default. */
  reservedRepositories: string[];
  /** The pinned Gemini executable; absent when the config does not name one. */
  binaryPath?: string;
}

const GeminiCliObjectSchema = z.record(z.string(), z.unknown());
const ReservedRepositoryNameSchema = z.string().min(1).refine((name) => !name.includes('/') && !name.includes(':'), 'a name holds no slash and no colon');
const ReservedRepositoriesSchema = z.array(z.unknown());
const BinaryPathSchema = z.string().min(1).refine(isAbsolute, 'the path is absolute');

/**
 * Reads the `geminiCli` key of config.json. Each field is validated on its own: an invalid field is ignored with a
 * warning and the other keeps its valid value. An unreadable file or a section that is not an object reserves nothing.
 */
export function loadGeminiCliSettings(configPath: string): GeminiCliSettings {
  const nothingReserved: GeminiCliSettings = { reservedRepositories: [] };
  if (!existsSync(configPath)) return nothingReserved;
  try {
    const rawSection = JSON.parse(readFileSync(configPath, 'utf8'))?.geminiCli;
    if (rawSection === undefined) return nothingReserved;
    const section = GeminiCliObjectSchema.safeParse(rawSection);
    if (section.success) return settingsFrom(section.data, configPath);
    log('warn', `geminiCli config at ${configPath} is ignored, nothing is reserved: ${readableConfigReason(section.error)}`);
  } catch (error) {
    log('warn', `geminiCli config at ${configPath} is ignored, nothing is reserved: ${readableConfigReason(error)}`);
  }
  return nothingReserved;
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
  const name = ReservedRepositoryNameSchema.safeParse(entry);
  if (name.success) return [name.data];
  log('warn', `a geminiCli.reservedRepositories entry at ${configPath} is ignored: ${readableConfigReason(name.error)}`);
  return [];
}

function validBinaryPath(rawValue: unknown, configPath: string): string | undefined {
  if (rawValue === undefined) return undefined;
  const path = BinaryPathSchema.safeParse(rawValue);
  if (path.success) return path.data;
  log('warn', `geminiCli.binaryPath at ${configPath} is ignored, no Gemini binary is pinned: ${readableConfigReason(path.error)}`);
  return undefined;
}
