import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

export interface PtyUsage {
  inUse: number;
  limit: number;
}

/** Returns the pty usage of the machine, or undefined when it cannot be known. Never throws. */
export type PtyUsageProbe = () => PtyUsage | undefined;

export interface PtyUsageReads {
  platform: NodeJS.Platform;
  /** The text of `sysctl -n kern.tty.ptmx_max`. */
  readLimit: () => string;
  /** The entry names of /dev. */
  listDevices: () => string[];
}

const SLAVE_DEVICE_NAME = /^ttys\d+$/;

const systemReads: PtyUsageReads = {
  platform: process.platform,
  readLimit: () => execFileSync('sysctl', ['-n', 'kern.tty.ptmx_max'], { encoding: 'utf8', timeout: 1000 }),
  listDevices: () => readdirSync('/dev'),
};

/** Counts the pty slave devices (/dev/ttysNNN) against kern.tty.ptmx_max; macOS only, undefined elsewhere or on any failed read. */
export function probePtyUsage(reads: PtyUsageReads = systemReads): PtyUsage | undefined {
  if (reads.platform !== 'darwin') return undefined;
  try {
    const limit = Number.parseInt(reads.readLimit(), 10);
    const isLimitUsable = Number.isInteger(limit) && limit > 0;
    if (!isLimitUsable) return undefined;
    const inUse = reads.listDevices().filter((name) => SLAVE_DEVICE_NAME.test(name)).length;
    return { inUse, limit };
  } catch {
    return undefined;
  }
}
