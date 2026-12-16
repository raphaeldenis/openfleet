import { OpenFleetError } from '@openfleet/shared';
import type { PtyUsage, PtyUsageProbe } from '../process/ptyUsage.js';

const PTY_EXHAUSTION_ERRNOS = ['ENXIO', 'EAGAIN'];
// The messages node-pty throws, with no errno, when posix_openpt / forkpty fails: the failure may or may not be a lack of pty.
const AMBIGUOUS_NODE_PTY_MESSAGES = ['posix_spawnp failed.', 'forkpty(3) failed.'];

const errnoOf = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
};

const messageOf = ({ usage, errno }: { usage: PtyUsage | undefined; errno: string | undefined }): string => {
  const usageSentence = usage ? `no pty available: ${usage.inUse} of ${usage.limit} in use` : 'no pty available';
  return errno ? `${usageSentence} (${errno})` : usageSentence;
};

const isAmbiguousNodePtyFailure = (error: unknown): boolean =>
  error instanceof Error && errnoOf(error) === undefined && AMBIGUOUS_NODE_PTY_MESSAGES.includes(error.message);

/** Returns a `pty_exhausted` error when the spawn failed for want of a pty (ENXIO/EAGAIN, or node-pty's errno-less spawn failure while every pty is in use); any other failure comes back untouched. */
export function classifyPtySpawnFailure(error: unknown, probeUsage: PtyUsageProbe): unknown {
  const errno = errnoOf(error);
  const hasExhaustionErrno = errno !== undefined && PTY_EXHAUSTION_ERRNOS.includes(errno);
  const usage = probeUsage();
  const isEveryPtyInUse = usage !== undefined && usage.inUse >= usage.limit;
  const isAmbiguousFailureWithEveryPtyInUse = isEveryPtyInUse && isAmbiguousNodePtyFailure(error);
  if (!hasExhaustionErrno && !isAmbiguousFailureWithEveryPtyInUse) return error;
  const detail = { ...usage, ...(hasExhaustionErrno && { errno }) };
  return new OpenFleetError('pty_exhausted', messageOf({ usage, errno: hasExhaustionErrno ? errno : undefined }), { detail, cause: error });
}
