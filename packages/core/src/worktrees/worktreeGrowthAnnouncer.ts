import type { EventBus } from '../events/eventBus.js';
import { log } from '../logger.js';
import type { SystemActivity } from '../activity/systemActivity.js';
import { worktreeGrowthActivityLineOf, worktreeGrowthLogLineOf, type WorktreeGrowthWarning } from './worktreeGrowthGuard.js';

interface WorktreeGrowthAnnouncement {
  bus: Pick<EventBus, 'emit'>;
  activity: Pick<SystemActivity, 'worktreeGc'>;
  warning: WorktreeGrowthWarning;
}

/** Tells the human removable worktrees reach the limit: one log line, one system activity line and one notification frame. */
export function announceWorktreeGrowth({ bus, activity, warning }: WorktreeGrowthAnnouncement): void {
  const { removableCount, limit, repo } = warning;
  log('warn', worktreeGrowthLogLineOf(warning));
  activity.worktreeGc(worktreeGrowthActivityLineOf(warning));
  bus.emit({ type: 'notification.trigger', category: 'worktreeGrowth', removableCount, limit, repo });
}
