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

// Three digits or more: macOS also keeps ttys0 to ttys9 in /dev, which are not ptys.
const SLAVE_DEVICE_NAME = /^ttys\d{3,}$/;

const SYSCTL_TIMEOUT_MS = 1000;
const DECIMAL_INTEGER = /^\d+$/;

/** The text of `sysctl -n kern.tty.ptmx_max`; the absolute path is used because the daemon PATH may lack /usr/sbin. */
export const readPtyLimit = (): string =>
  execFileSync('/usr/sbin/sysctl', ['-n', 'kern.tty.ptmx_max'], { encoding: 'utf8', timeout: SYSCTL_TIMEOUT_MS, killSignal: 'SIGKILL' });

const systemReads: PtyUsageReads = {
  platform: process.platform,
  readLimit: readPtyLimit,
  listDevices: () => readdirSync('/dev'),
};

/** Counts the pty slave devices (/dev/ttysNNN) against kern.tty.ptmx_max; macOS only, undefined elsewhere or on any failed read. */
export function probePtyUsage(reads: PtyUsageReads = systemReads): PtyUsage | undefined {
  if (reads.platform !== 'darwin') return undefined;
  try {
    const limitText = reads.readLimit().trim();
    if (!DECIMAL_INTEGER.test(limitText)) return undefined;
    const limit = Number(limitText);
    if (limit === 0) return undefined;
    const inUse = reads.listDevices().filter((name) => SLAVE_DEVICE_NAME.test(name)).length;
    return { inUse, limit };
  } catch {
    return undefined;
  }
}
