import { OpenFleetError } from '@openfleet/shared';
import type { PtyUsage, PtyUsageProbe } from '../process/ptyUsage.js';

const PTY_EXHAUSTION_ERRNOS = ['ENXIO', 'EAGAIN'];
// The messages node-pty throws, with no errno, when posix_openpt / forkpty fails: the failure may or may not be a lack of pty.
const AMBIGUOUS_NODE_PTY_MESSAGES = ['posix_spawnp failed.', 'forkpty(3) failed.'];
// The macOS messages of node-pty 1.2 end with ": <strerror>", so each one is known by its start.
const AMBIGUOUS_NODE_PTY_MESSAGE_PREFIXES = [
  'posix_openpt failed:',
  'grantpt failed:',
  'unlockpt failed:',
  'ioctl(TIOCPTYGNAME) failed:',
  'open slave pty failed:',
  'tcsetattr failed:',
  'ioctl(TIOCSWINSZ) failed:',
  'posix_spawnattr_setflags failed:',
  'posix_spawnattr_setsigdefault failed:',
  'posix_spawnattr_setsigmask failed:',
  'posix_spawn failed:',
];

const errnoOf = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
};

const messageOf = ({ usage, errno }: { usage: PtyUsage | undefined; errno: string | undefined }): string => {
  const usageSentence = usage ? `no pty available: ${usage.inUse} of ${usage.limit} in use` : 'no pty available';
  return errno ? `${usageSentence} (${errno})` : usageSentence;
};

const isAmbiguousNodePtyMessage = (message: string): boolean =>
  AMBIGUOUS_NODE_PTY_MESSAGES.includes(message) || AMBIGUOUS_NODE_PTY_MESSAGE_PREFIXES.some((prefix) => message.startsWith(prefix));

const isAmbiguousNodePtyFailure = (error: unknown): boolean =>
  error instanceof Error && errnoOf(error) === undefined && isAmbiguousNodePtyMessage(error.message);

const MIN_FREE_PTYS = 8;

/**
 * Throws `pty_exhausted` on macOS when fewer than MIN_FREE_PTYS ptys are free or the usage cannot be read, because node-pty writes out of bounds when no pty is free.
 * Ptys can still run out between this check and the spawn.
 */
export function assertPtyHeadroom({ platform, probeUsage }: { platform: NodeJS.Platform; probeUsage: PtyUsageProbe }): void {
  if (platform !== 'darwin') return;
  const usage = probeUsage();
  const hasHeadroom = usage !== undefined && usage.limit - usage.inUse >= MIN_FREE_PTYS;
  if (hasHeadroom) return;
  throw new OpenFleetError('pty_exhausted', messageOf({ usage, errno: undefined }), { detail: { ...usage } });
}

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
