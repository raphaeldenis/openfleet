import { execFileSync } from 'node:child_process';
import { createServer } from 'node:net';

const LOOPBACK_HOST = '127.0.0.1';
const ANY_FREE_PORT = 0;
/** A throwaway `node -e` that binds and prints ports answers in well under a second; ten seconds only absorbs a loaded machine. */
const PORT_PROBE_TIMEOUT_MILLISECONDS = 10_000;

/** Resolves with the port the OS hands out on loopback, released again before returning. */
export function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen({ port: ANY_FREE_PORT, host: LOOPBACK_HOST }, () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : undefined;
      probe.close(() => (port === undefined ? reject(new Error('no port was assigned')) : resolve(port)));
    });
  });
}

const HOLD_THEN_PRINT_PORTS_SCRIPT = `
const { createServer } = require('node:net');
const count = Number(process.argv[1]);
const holders = Array.from({ length: count }, () => createServer());
Promise.all(holders.map((holder) => new Promise((resolve) => holder.listen({ port: 0, host: '127.0.0.1' }, resolve))))
  .then(() => { console.log(JSON.stringify(holders.map((holder) => holder.address().port))); holders.forEach((holder) => holder.close()); });
`;

interface PortProbeOptions {
  readonly timeoutMilliseconds?: number;
}

function hasTimedOut(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
}

/** Returns `count` distinct free loopback ports; synchronous because Playwright evaluates its config synchronously. Throws a readable error when the probe outlives `timeoutMilliseconds`. */
export function findFreePortsSync(count: number, { timeoutMilliseconds = PORT_PROBE_TIMEOUT_MILLISECONDS }: PortProbeOptions = {}): number[] {
  try {
    const printedPorts = execFileSync(process.execPath, ['-e', HOLD_THEN_PRINT_PORTS_SCRIPT, String(count)], { encoding: 'utf8', timeout: timeoutMilliseconds });
    return JSON.parse(printedPorts) as number[];
  } catch (error) {
    if (hasTimedOut(error)) throw new Error(`node timed out after ${timeoutMilliseconds} ms while probing free ports`);
    throw error;
  }
}

/** True when nothing listens on `port` at loopback or on any interface. */
export function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen({ port }, () => probe.close(() => resolve(true)));
  });
}

/** Resolves with the preferred port when free, otherwise with a free one. */
export async function preferPortOrFindFree(preferredPort: number): Promise<number> {
  const isPreferredFree = await isPortFree(preferredPort);
  return isPreferredFree ? preferredPort : findFreePort();
}
