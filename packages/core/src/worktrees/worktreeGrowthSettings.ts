import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { readableConfigReason } from '../configReason.js';
import { log } from '../logger.js';

export const DEFAULT_WORKTREE_GROWTH_LIMIT = 5;
const MIN_LIMIT = 1;
const MAX_LIMIT = 1000;

const SectionSchema = z.record(z.string(), z.unknown());
const LimitSchema = z.number().int().min(MIN_LIMIT).max(MAX_LIMIT);

/**
 * Reads `worktreeGrowth.maxRemovable` of config.json: a whole number from 1 to 1000, 5 when absent. An invalid value or a section that is not an object
 * keeps 5 with a warning naming the key. A file that is missing, unreadable or not valid JSON keeps 5 without a line: the main config check refuses that boot.
 */
export function loadWorktreeGrowthLimit(configPath: string): number {
  try {
    const rawSection = JSON.parse(readFileSync(configPath, 'utf8'))?.worktreeGrowth;
    if (rawSection === undefined) return DEFAULT_WORKTREE_GROWTH_LIMIT;
    const section = SectionSchema.safeParse(rawSection);
    if (!section.success) return defaultWithWarning({ key: 'worktreeGrowth', configPath, reason: readableConfigReason(section.error) });
    if (section.data.maxRemovable === undefined) return DEFAULT_WORKTREE_GROWTH_LIMIT;
    const limit = LimitSchema.safeParse(section.data.maxRemovable);
    return limit.success ? limit.data : defaultWithWarning({ key: 'worktreeGrowth.maxRemovable', configPath, reason: readableConfigReason(limit.error) });
  } catch {
    return DEFAULT_WORKTREE_GROWTH_LIMIT;
  }
}

function defaultWithWarning({ key, configPath, reason }: { key: string; configPath: string; reason: string }): number {
  log('warn', `${key} at ${configPath} is ignored, the default ${DEFAULT_WORKTREE_GROWTH_LIMIT} stays: ${reason}`);
  return DEFAULT_WORKTREE_GROWTH_LIMIT;
}
