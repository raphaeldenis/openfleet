import { OpenFleetError } from '@openfleet/shared';
import type { PtyUsage, PtyUsageProbe } from '../process/ptyUsage.js';

const PTY_EXHAUSTION_ERRNOS = ['ENXIO', 'EAGAIN'];

const errnoOf = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
};

const messageOf = ({ usage, errno }: { usage: PtyUsage | undefined; errno: string | undefined }): string => {
  const usageSentence = usage ? `no pty available: ${usage.inUse} of ${usage.limit} in use` : 'no pty available';
  return errno ? `${usageSentence} (${errno})` : usageSentence;
};

/** Returns a `pty_exhausted` error when the spawn failed for want of a pty (ENXIO/EAGAIN, or every pty in use); any other failure comes back untouched. */
export function classifyPtySpawnFailure(error: unknown, probeUsage: PtyUsageProbe): unknown {
  const errno = errnoOf(error);
  const hasExhaustionErrno = errno !== undefined && PTY_EXHAUSTION_ERRNOS.includes(errno);
  const usage = probeUsage();
  const isEveryPtyInUse = usage !== undefined && usage.inUse >= usage.limit;
  if (!hasExhaustionErrno && !isEveryPtyInUse) return error;
  const detail = { ...usage, ...(hasExhaustionErrno && { errno }) };
  return new OpenFleetError('pty_exhausted', messageOf({ usage, errno: hasExhaustionErrno ? errno : undefined }), { detail, cause: error });
}
