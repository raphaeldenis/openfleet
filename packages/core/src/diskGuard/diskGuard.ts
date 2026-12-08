import { OpenFleetError } from '@openfleet/shared';
import { log } from '../logger.js';

export const GIB = 1024 ** 3;
const TENTHS_PER_GIB = 10;

export interface DiskGuardThresholds {
  /** Under this many free GiB, a spawn, a worktree creation or a resume is refused. */
  minFreeGiB: number;
  /** The alert is allowed again once the free space reaches this many GiB. */
  rearmFreeGiB: number;
}

export interface DiskLowAlert {
  freeGiB: number;
  minGiB: number;
}

/** Returns the free bytes of the filesystem holding `path`; throws when it cannot measure. */
export type FreeBytesProbe = (path: string) => number;

export interface DiskGuardDeps {
  probe: FreeBytesProbe;
  thresholds: DiskGuardThresholds;
  /** The paths whose filesystems are measured: the data home and the worktrees root. */
  watchedPaths: readonly string[];
  /** Called once per crossing under the threshold, until the free space reaches the rearm level. */
  onLow: (alert: DiskLowAlert) => void;
}

/** The text of the alert: digits only, no path, no project, no user. */
export function diskLowAlertText({ freeGiB, minGiB }: DiskLowAlert): string {
  return `Disk space low: ${freeGiB} GiB free, the threshold is ${minGiB} GiB.`;
}

const roundedDownToTenth = (gib: number): number => Math.floor(gib * TENTHS_PER_GIB) / TENTHS_PER_GIB;

/** Refuses the calls that put more data on a disk running out of space; a probe that fails never blocks. */
export class DiskGuard {
  private isAlertArmed = true;

  constructor(private readonly deps: DiskGuardDeps) {}

  /** Throws `disk_space_low` when the fullest watched filesystem is under the threshold. Allows when the free space cannot be measured. */
  assertEnoughDiskSpace(): void {
    const freeBytes = this.fullestFreeBytes();
    if (freeBytes === undefined) return;
    const { minFreeGiB, rearmFreeGiB } = this.deps.thresholds;
    if (freeBytes >= rearmFreeGiB * GIB) this.isAlertArmed = true;
    if (freeBytes >= minFreeGiB * GIB) return;
    const alert = { freeGiB: roundedDownToTenth(freeBytes / GIB), minGiB: minFreeGiB };
    if (this.isAlertArmed) {
      this.isAlertArmed = false;
      this.deps.onLow(alert);
    }
    throw new OpenFleetError('disk_space_low', diskLowAlertText(alert), {
      hint: 'free disk space (remove worktrees you no longer need), then retry',
      detail: alert,
    });
  }

  private fullestFreeBytes(): number | undefined {
    try {
      return Math.min(...this.deps.watchedPaths.map((path) => this.deps.probe(path)));
    } catch (error) {
      log('warn', `disk guard: the free space could not be measured, the call is allowed: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }
}
