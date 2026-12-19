import { readdirSync } from 'node:fs';
import { probePtyUsage, readPtyLimit, type PtyUsageProbe, type PtyUsageReads } from './ptyUsage.js';

const WARNING_THRESHOLD_PERCENT = 80;

/** The pty usage of this machine, with the limit read once. */
export const probeSystemPtyUsage = (): PtyUsageProbe =>
  probePtyUsageReadingLimitOnce({ platform: process.platform, readLimit: readPtyLimit, listDevices: () => readdirSync('/dev') });

/** Probes the pty usage reading the limit from the system once; a failed read is not remembered and is attempted again. */
export function probePtyUsageReadingLimitOnce(reads: PtyUsageReads): PtyUsageProbe {
  let limitText: string | undefined;
  const readLimitOnce = () => (limitText ??= reads.readLimit());
  return () => probePtyUsage({ ...reads, readLimit: readLimitOnce });
}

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
