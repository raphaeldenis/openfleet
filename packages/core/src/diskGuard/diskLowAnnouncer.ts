import type { ServerEvent } from '@openfleet/shared';
import type { EventBus } from '../events/eventBus.js';
import { log } from '../logger.js';
import type { SystemActivity } from '../activity/systemActivity.js';
import { diskLowAlertText, type DiskLowAlert, type RaisedDiskAlert, type RefusalContext } from './diskGuard.js';

/** The notification frame of an alert: the free GiB, the threshold and the alert id only. */
export const diskLowEventOf = ({ freeGiB, minGiB, alertId }: RaisedDiskAlert): ServerEvent => ({ type: 'notification.trigger', category: 'diskLow', freeGiB, minGiB, alertId });

type DiskLowAnnouncement = RefusalContext & {
  bus: Pick<EventBus, 'emit'>;
  activity: Pick<SystemActivity, 'diskLow'>;
  alert: DiskLowAlert;
  alertId: string;
};

/** Tells the human the disk is under the threshold: one notification frame, one system activity line, and one log line unless the refused caller writes it. */
export function announceDiskLow({ bus, activity, alert, alertId, isLoggedByCaller }: DiskLowAnnouncement): void {
  if (!isLoggedByCaller) log('warn', diskLowAlertText(alert));
  activity.diskLow();
  bus.emit(diskLowEventOf({ ...alert, alertId }));
}
