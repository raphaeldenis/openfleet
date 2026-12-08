import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { readableConfigReason } from '../configReason.js';
import { log } from '../logger.js';
import type { DiskGuardThresholds } from './diskGuard.js';

const DEFAULT_MIN_FREE_GIB = 20;
const DEFAULT_REARM_MARGIN_GIB = 5;
const DEFAULT_THRESHOLDS: DiskGuardThresholds = { minFreeGiB: DEFAULT_MIN_FREE_GIB, rearmFreeGiB: DEFAULT_MIN_FREE_GIB + DEFAULT_REARM_MARGIN_GIB };

const SectionSchema = z.record(z.string(), z.unknown());
const MIN_OPERATIONAL_GIB = 1;
const MAX_OPERATIONAL_GIB = 100_000;
const OperationalGiBSchema = z.number().min(MIN_OPERATIONAL_GIB).max(MAX_OPERATIONAL_GIB);

/**
 * Reads the `diskGuard` key of config.json: `minFreeGiB` (default 20) and `rearmFreeGiB` (default 25, or the threshold plus 5 when only the threshold is set).
 * A value that is not a number from 1 to 100000, a rearm level under the threshold or a section that is not an object is ignored with a warning naming the key. A file that is
 * missing, unreadable or not valid JSON keeps the defaults without a line: the main config check refuses that boot.
 */
export function loadDiskGuardSettings(configPath: string): DiskGuardThresholds {
  try {
    const rawSection = JSON.parse(readFileSync(configPath, 'utf8'))?.diskGuard;
    if (rawSection === undefined) return DEFAULT_THRESHOLDS;
    const section = SectionSchema.safeParse(rawSection);
    if (!section.success) {
      log('warn', `diskGuard config at ${configPath} is ignored, the defaults stay: ${readableConfigReason(section.error)}`);
      return DEFAULT_THRESHOLDS;
    }
    return thresholdsFrom(section.data, configPath);
  } catch {
    return DEFAULT_THRESHOLDS;
  }
}

function thresholdsFrom(section: Record<string, unknown>, configPath: string): DiskGuardThresholds {
  const minFreeGiB = optionalOperationalGiB({ section, key: 'minFreeGiB', configPath }) ?? DEFAULT_MIN_FREE_GIB;
  const defaultRearmFreeGiB = minFreeGiB === DEFAULT_MIN_FREE_GIB ? DEFAULT_THRESHOLDS.rearmFreeGiB : minFreeGiB + DEFAULT_REARM_MARGIN_GIB;
  const requestedRearmFreeGiB = optionalOperationalGiB({ section, key: 'rearmFreeGiB', configPath });
  if (requestedRearmFreeGiB === undefined) return { minFreeGiB, rearmFreeGiB: defaultRearmFreeGiB };
  const isRearmUnderThreshold = requestedRearmFreeGiB < minFreeGiB;
  if (!isRearmUnderThreshold) return { minFreeGiB, rearmFreeGiB: requestedRearmFreeGiB };
  log('warn', `diskGuard.rearmFreeGiB at ${configPath} is ignored, it is under minFreeGiB: ${defaultRearmFreeGiB} stays`);
  return { minFreeGiB, rearmFreeGiB: defaultRearmFreeGiB };
}

function optionalOperationalGiB({ section, key, configPath }: { section: Record<string, unknown>; key: string; configPath: string }): number | undefined {
  if (section[key] === undefined) return undefined;
  const parsed = OperationalGiBSchema.safeParse(section[key]);
  if (parsed.success) return parsed.data;
  log('warn', `diskGuard.${key} at ${configPath} is ignored, the default stays: ${readableConfigReason(parsed.error)}`);
  return undefined;
}
