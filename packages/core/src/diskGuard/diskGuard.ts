import { randomUUID } from 'node:crypto';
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

/** An alert that was raised: the id tells one crossing under the threshold from the next. */
export type RaisedDiskAlert = DiskLowAlert & { alertId: string };

export interface RefusalContext {
  /** True when the refused caller writes its own log line for the refusal. */
  isLoggedByCaller: boolean;
}

/** Answers the free bytes of the filesystem holding `path`; throws or rejects when it cannot measure. */
export type FreeBytesProbe = (path: string) => number | Promise<number>;

export interface DiskGuardDeps {
  probe: FreeBytesProbe;
  thresholds: DiskGuardThresholds;
  /** The paths whose filesystems are measured: the data home and the worktrees root. */
  watchedPaths: readonly string[];
  /** Called once per crossing under the threshold, until the free space reaches the rearm level. */
  onLow: (alert: DiskLowAlert, context: RefusalContext & { alertId: string }) => void;
}

/** The text of the alert: digits only, no path, no project, no user. */
export function diskLowAlertText({ freeGiB, minGiB }: DiskLowAlert): string {
  return `Disk space low: ${freeGiB} GiB free, the threshold is ${minGiB} GiB.`;
}

const roundedDownToTenth = (gib: number): number => Math.floor(gib * TENTHS_PER_GIB) / TENTHS_PER_GIB;

/** Refuses the calls that put more data on a disk running out of space; a probe that fails never blocks. */
export class DiskGuard {
  private raisedAlert: RaisedDiskAlert | undefined;
  private startedMeasurements = 0;
  private newestAppliedMeasurement = 0;

  constructor(private readonly deps: DiskGuardDeps) {}

  /** Rejects with `disk_space_low` when the fullest watched filesystem is under the threshold. Allows when the free space cannot be measured or a measurement is not a finite number of bytes, zero or more. */
  async assertEnoughDiskSpace({ isLoggedByCaller }: RefusalContext = { isLoggedByCaller: false }): Promise<void> {
    const { freeBytes, isNewest } = await this.measure();
    if (freeBytes === undefined) return;
    const freeGiB = freeBytes / GIB;
    const { minFreeGiB, rearmFreeGiB } = this.deps.thresholds;
    if (isNewest && freeGiB >= rearmFreeGiB) this.raisedAlert = undefined;
    if (freeGiB >= minFreeGiB) return;
    const alert = { freeGiB: roundedDownToTenth(freeGiB), minGiB: minFreeGiB };
    if (isNewest && !this.raisedAlert) {
      this.raisedAlert = { ...alert, alertId: randomUUID() };
      this.deps.onLow(alert, { alertId: this.raisedAlert.alertId, isLoggedByCaller });
    }
    throw new OpenFleetError('disk_space_low', diskLowAlertText(alert), {
      hint: 'free disk space (remove worktrees you no longer need), then retry',
      detail: alert,
    });
  }

  /** The raised alert, with the last free space measured under the threshold, while the free space stays under it or cannot be measured. The rearm level stays as it is. */
  async activeAlert(): Promise<RaisedDiskAlert | undefined> {
    if (!this.raisedAlert) return undefined;
    const freeBytes = await this.fullestFreeBytes();
    const hasRecovered = freeBytes !== undefined && freeBytes / GIB >= this.deps.thresholds.minFreeGiB;
    return hasRecovered ? undefined : this.raisedAlert;
  }

  /** The free bytes of the fullest watched filesystem; undefined when it cannot be measured. */
  async fullestFreeBytes(): Promise<number | undefined> {
    const { freeBytes } = await this.measure();
    return freeBytes;
  }

  /** `isNewest` is false for a reading that answers after a reading started later: it leaves the raised alert as it is. */
  private async measure(): Promise<{ freeBytes: number | undefined; isNewest: boolean }> {
    const measurement = ++this.startedMeasurements;
    const measurements = await this.measurementsOrFailureCode();
    if (typeof measurements === 'string') {
      log('warn', `disk guard: the free space could not be measured, the call is allowed (reason: ${measurements})`);
      return { freeBytes: undefined, isNewest: false };
    }
    const freeBytes = Math.min(...measurements);
    const isNewest = measurement > this.newestAppliedMeasurement;
    if (isNewest) {
      this.newestAppliedMeasurement = measurement;
      this.refreshRaisedAlert(freeBytes / GIB);
    }
    return { freeBytes, isNewest };
  }

  private refreshRaisedAlert(freeGiB: number): void {
    const isUnderThreshold = freeGiB < this.deps.thresholds.minFreeGiB;
    if (!this.raisedAlert || !isUnderThreshold) return;
    this.raisedAlert = { ...this.raisedAlert, freeGiB: roundedDownToTenth(freeGiB) };
  }

  /** The free bytes of each watched filesystem, or a safe failure code (never the text of an exception or a path). */
  private async measurementsOrFailureCode(): Promise<number[] | 'probe_threw' | 'probe_returned_invalid_value'> {
    let measurements: unknown[];
    try {
      measurements = await Promise.all(this.deps.watchedPaths.map(async (path) => this.deps.probe(path)));
    } catch {
      return 'probe_threw';
    }
    const isFiniteNonNegativeNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
    return measurements.every(isFiniteNonNegativeNumber) ? measurements : 'probe_returned_invalid_value';
  }
}
