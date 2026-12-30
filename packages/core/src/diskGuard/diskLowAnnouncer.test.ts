import type { ServerEvent } from '@openfleet/shared';
import { describe, expect, it } from 'vitest';
import { EventBus } from '../events/eventBus.js';
import { recentLogLines } from '../logger.js';
import { diskLowAlertText } from './diskGuard.js';
import { announceDiskLow } from './diskLowAnnouncer.js';

function announce(alert: { freeGiB: number; minGiB: number }) {
  const bus = new EventBus();
  const frames: ServerEvent[] = [];
  bus.subscribe((event) => frames.push(event));
  let journaledLines = 0;
  const logLinesBefore = recentLogLines().length;
  announceDiskLow({ bus, activity: { diskLow: () => { journaledLines += 1; } }, alert, alertId: 'a1', isLoggedByCaller: false });
  return { frames, journaledLines: () => journaledLines, logged: recentLogLines().slice(logLinesBefore).join('\n') };
}

describe('the alert to the human when the disk guard refuses', () => {
  it('sends one notification frame carrying only the free GiB, the threshold and the alert id', () => {
    const { frames } = announce({ freeGiB: 19.9, minGiB: 20 });

    expect(frames).toEqual([{ type: 'notification.trigger', category: 'diskLow', freeGiB: 19.9, minGiB: 20, alertId: 'a1' }]);
  });

  it('words the text with digits only: the free GiB and the threshold', () => {
    expect(diskLowAlertText({ freeGiB: 12.3, minGiB: 20 })).toBe('Disk space low: 12.3 GiB free, the threshold is 20 GiB.');
  });

  it('journals one system activity line and logs the text with digits only', () => {
    const { journaledLines, logged } = announce({ freeGiB: 7, minGiB: 20 });

    expect(journaledLines()).toBe(1);
    expect(logged).toContain('Disk space low: 7 GiB free, the threshold is 20 GiB.');
  });
});
