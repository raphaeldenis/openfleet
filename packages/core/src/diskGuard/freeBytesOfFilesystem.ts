import { stat, statfs } from 'node:fs/promises';
import { dirname } from 'node:path';

const PROBE_DEADLINE_MS = 5000;

const measurementsInFlight = new Map<string, Promise<number>>();

const exists = async (path: string): Promise<boolean> => {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
};

async function measureFreeBytes(path: string): Promise<number> {
  let measuredPath = path;
  while (dirname(measuredPath) !== measuredPath && !(await exists(measuredPath))) measuredPath = dirname(measuredPath);
  const { bavail, bsize } = await statfs(measuredPath);
  return Number(bavail) * Number(bsize);
}

/** A mount that stopped answering keeps its thread of the libuv pool: one measurement per path is all it can hold. */
function sharedMeasurementOf(path: string): Promise<number> {
  const inFlight = measurementsInFlight.get(path);
  if (inFlight) return inFlight;
  const measurement = measureFreeBytes(path).finally(() => measurementsInFlight.delete(path));
  measurementsInFlight.set(path, measurement);
  return measurement;
}

/**
 * The free bytes available to the daemon on the filesystem holding `path`, or on its nearest existing ancestor when `path` is not created yet.
 * Measures off the event loop and rejects when the filesystem does not answer within the deadline.
 */
export function freeBytesOfFilesystem(path: string, { deadlineMs = PROBE_DEADLINE_MS }: { deadlineMs?: number } = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('the free-space probe did not answer in time')), deadlineMs);
    void sharedMeasurementOf(path).then(resolve, reject).finally(() => clearTimeout(deadline));
  });
}
