import type { EventBus } from '../events/eventBus.js';
import { log } from '../logger.js';
import type { SystemActivity } from '../activity/systemActivity.js';
import { diskLowAlertText, type DiskLowAlert } from './diskGuard.js';

/** Tells the human the disk is under the threshold: one notification frame, one system activity line, one log line. Each carries the free GiB and the threshold only. */
export function announceDiskLow({ bus, activity, alert }: { bus: Pick<EventBus, 'emit'>; activity: Pick<SystemActivity, 'diskLow'>; alert: DiskLowAlert }): void {
  log('warn', diskLowAlertText(alert));
  activity.diskLow();
  bus.emit({ type: 'notification.trigger', category: 'diskLow', freeGiB: alert.freeGiB, minGiB: alert.minGiB });
}
