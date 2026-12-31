import { closeSync, constants, fstatSync, openSync, readSync, type Stats } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';

const NEWLINE_BYTE = 0x0a;

export interface ChunkRequest {
  /** Where the previous chunk ended: a line boundary, or 0 for the first read. */
  offset: number;
  /** The inode the previous chunk was read from. A different inode means the file was replaced. */
  inode?: number;
  maxBytes: number;
  /** A first read (offset 0) of a file larger than this starts at the last line boundary inside its final `windowBytes`. */
  windowBytes: number;
}

export type ChunkRead =
  | { kind: 'nothing' }
  | { kind: 'reset' }
  | { kind: 'chunk'; text: string; nextOffset: number; inode: number; size: number };

const WITHOUT_FOLLOWING_OR_BLOCKING = constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0);

const isMissingFile = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';

const openWithoutFollowingOrBlocking = (path: string): number | undefined => {
  try {
    return openSync(path, WITHOUT_FOLLOWING_OR_BLOCKING);
  } catch (error) {
    if (isMissingFile(error)) return undefined;
    throw error;
  }
};

const readBytes = (descriptor: number, from: number, length: number): Buffer => {
  const buffer = Buffer.alloc(length);
  const bytesRead = readSync(descriptor, buffer, 0, length, from);
  return buffer.subarray(0, bytesRead);
};

/**
 * Reads the complete lines of a transcript written since `offset`, at most `maxBytes` of them. A partial last line stays for the next read.
 * A missing file or anything that is not a regular file (a named pipe, a directory) reads as nothing; the open never blocks on a pipe without a writer.
 * A file shorter than `offset`, or with another inode, reads as a reset: the caller starts over from offset 0.
 * A line longer than `maxBytes` is skipped. Any other read error throws.
 */
export function readTranscriptChunk(path: string, request: ChunkRequest): ChunkRead {
  const descriptor = openWithoutFollowingOrBlocking(path);
  if (descriptor === undefined) return { kind: 'nothing' };
  try {
    const plan = planRead(fstatSync(descriptor), request);
    if (plan.kind !== 'read') return plan;
    return chunkOf(readBytes(descriptor, plan.readStart, plan.length), plan, request);
  } finally {
    closeSync(descriptor);
  }
}

/** The same read as readTranscriptChunk, without holding the event loop while the file system answers. */
export async function readTranscriptChunkAsync(path: string, request: ChunkRequest): Promise<ChunkRead> {
  let file: FileHandle;
  try {
    file = await open(path, WITHOUT_FOLLOWING_OR_BLOCKING);
  } catch (error) {
    if (isMissingFile(error)) return { kind: 'nothing' };
    throw error;
  }
  try {
    const plan = planRead(await file.stat(), request);
    if (plan.kind !== 'read') return plan;
    const { bytesRead, buffer } = await file.read(Buffer.alloc(plan.length), 0, plan.length, plan.readStart);
    return chunkOf(buffer.subarray(0, bytesRead), plan, request);
  } finally {
    await file.close();
  }
}

interface ReadPlan {
  kind: 'read';
  readStart: number;
  length: number;
  startsInsideALine: boolean;
  inode: number;
  size: number;
}

const planRead = (stats: Stats, { offset, inode, maxBytes, windowBytes }: ChunkRequest): ReadPlan | { kind: 'nothing' } | { kind: 'reset' } => {
  if (!stats.isFile()) return { kind: 'nothing' };
  const wasReplaced = inode !== undefined && stats.ino !== inode;
  if (wasReplaced || stats.size < offset) return { kind: 'reset' };
  const startsInsideALine = offset === 0 && stats.size > windowBytes;
  const readStart = startsInsideALine ? stats.size - windowBytes - 1 : offset;
  return { kind: 'read', readStart, length: Math.min(maxBytes, stats.size - readStart), startsInsideALine, inode: stats.ino, size: stats.size };
};

const chunkOf = (bytes: Buffer, { readStart, startsInsideALine, inode, size }: ReadPlan, { maxBytes }: ChunkRequest): ChunkRead => {
  const firstWholeLine = startsInsideALine ? bytes.indexOf(NEWLINE_BYTE) + 1 : 0;
  const hasNoWholeLine = startsInsideALine && firstWholeLine === 0;
  const lineStart = readStart + firstWholeLine;
  if (hasNoWholeLine) return { kind: 'chunk', text: '', nextOffset: readStart + bytes.length, inode, size };

  const wholeLines = bytes.subarray(firstWholeLine);
  const lastLineBreak = wholeLines.lastIndexOf(NEWLINE_BYTE);
  const isLineLongerThanTheChunk = lastLineBreak === -1 && wholeLines.length >= maxBytes;
  if (isLineLongerThanTheChunk) return { kind: 'chunk', text: '', nextOffset: lineStart + wholeLines.length, inode, size };
  const text = wholeLines.subarray(0, lastLineBreak + 1).toString('utf8');
  return { kind: 'chunk', text, nextOffset: lineStart + lastLineBreak + 1, inode, size };
};
