import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { readableConfigReason } from '../../configReason.js';
import { log } from '../../logger.js';

export interface CargoTargetSettings {
  /** True when a human turned the shared Cargo target on; off by default. */
  shared: boolean;
}

const SHARED_TARGET_OFF: CargoTargetSettings = { shared: false };
const CargoTargetObjectSchema = z.record(z.string(), z.unknown());
const SharedSchema = z.boolean();

/**
 * Reads the `cargoTarget` key of config.json. The shared target is on only when `shared` is the boolean true. An invalid `shared` or a
 * section that is not an object keeps it off with a warning. A file that is missing, unreadable or not valid JSON keeps it off
 * and writes no line: the main config check refuses that boot.
 */
export function loadCargoTargetSettings(configPath: string): CargoTargetSettings {
  try {
    const rawSection = JSON.parse(readFileSync(configPath, 'utf8'))?.cargoTarget;
    if (rawSection === undefined) return SHARED_TARGET_OFF;
    const section = CargoTargetObjectSchema.safeParse(rawSection);
    if (!section.success) {
      log('warn', `cargoTarget config at ${configPath} is ignored, the shared target stays off: ${readableConfigReason(section.error)}`);
      return SHARED_TARGET_OFF;
    }
    return settingsFrom(section.data, configPath);
  } catch {
    return SHARED_TARGET_OFF;
  }
}

function settingsFrom(section: Record<string, unknown>, configPath: string): CargoTargetSettings {
  if (section.shared === undefined) return SHARED_TARGET_OFF;
  const shared = SharedSchema.safeParse(section.shared);
  if (shared.success) return { shared: shared.data };
  log('warn', `cargoTarget.shared at ${configPath} is ignored, the shared target stays off: ${readableConfigReason(shared.error)}`);
  return SHARED_TARGET_OFF;
}
