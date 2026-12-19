import type { PtyUsageProbe } from './ptyUsage.js';

const WARNING_THRESHOLD_PERCENT = 80;

export interface PtyUsageWarning {
  /** Warns once each time usage rises to the threshold; warns again only after usage has fallen back under it. */
  checkBeforeSpawn(): void;
}

export function createPtyUsageWarning({ probe, warn }: { probe: PtyUsageProbe; warn: (line: string) => void }): PtyUsageWarning {
  let isAboveThreshold = false;
  return {
    checkBeforeSpawn() {
      const usage = probe();
      if (!usage) return;
      const wasAboveThreshold = isAboveThreshold;
      isAboveThreshold = usage.inUse * 100 >= usage.limit * WARNING_THRESHOLD_PERCENT;
      const hasJustCrossedThreshold = isAboveThreshold && !wasAboveThreshold;
      if (hasJustCrossedThreshold) warn(`pty usage is high: ${usage.inUse} of ${usage.limit} in use (${WARNING_THRESHOLD_PERCENT} % warning threshold)`);
    },
  };
}
