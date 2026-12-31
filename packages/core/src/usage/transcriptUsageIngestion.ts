import { log } from '../logger.js';
import { readTranscriptChunk, readTranscriptChunkAsync, type ChunkRead, type ChunkRequest } from '../todos/transcriptChunkReader.js';
import type { UsageLedgerService } from './usageLedgerService.js';

/** The most bytes of a transcript read at once; a larger backlog is caught up over several reads. */
export const USAGE_INGESTION_CHUNK_BYTES = 1024 * 1024;

/** The most chunks of a backlog read from the cursor when the session releases its transcript, before the read jumps to the last lines. */
export const USAGE_INGESTION_RELEASE_MAX_CHUNKS = 8;

/** A read of a released transcript that lasts longer than this is logged when it ends. */
const SLOW_RELEASE_INGESTION_MS = 2000;

const WHOLE_FILE_FROM_THE_START = Number.MAX_SAFE_INTEGER;

const INGESTION_FAILED_MESSAGE = 'usage ingestion: the transcript could not be ingested, recording nothing';

/** A message may be dated this long before its session was created or after now. */
const TIMESTAMP_TOLERANCE_MS = 24 * 60 * 60 * 1000;

export interface TranscriptUsageIngestionDeps {
  ledger: Pick<UsageLedgerService, 'ingestTranscript'>;
  /** The path of the session's own transcript when it passed the daemon's trust checks, else undefined. */
  trustedTranscriptFileOf: (sessionId: string) => string | undefined;
  parentOf: (sessionId: string) => string | undefined;
  /** The ISO creation date of the session, or undefined for an unknown session, whose transcript is then not read. */
  createdAtOf: (sessionId: string) => string | undefined;
  /** Epoch milliseconds; defaults to Date.now. */
  clock?: () => number;
  readChunk?: typeof readTranscriptChunk;
  /** The read of a released transcript; defaults to readTranscriptChunkAsync. */
  readChunkAtRelease?: typeof readTranscriptChunkAsync;
  /** Defaults to USAGE_INGESTION_CHUNK_BYTES. */
  chunkBytes?: number;
}

interface Cursor {
  path: string;
  inode: number;
  offset: number;
  /** True while the cursor sits inside a skipped oversized line, whose remaining bytes up to the next line break are not a line. */
  insideSkippedLine: boolean;
}

/** What the reading of one session's transcript needs to know about the session. */
interface TranscriptSource {
  sessionId: string;
  path: string;
  createdAt: string;
  billingCode: string;
}

interface Release {
  source: TranscriptSource;
  cursor: Cursor | undefined;
}

interface AfterChunk {
  cursor: Cursor | undefined;
  transcriptText: string;
  /** True when another read may find more lines. */
  hasAdvanced: boolean;
}

/** Drops the end of an oversized line: everything up to and including the first line break. */
const withoutLineTail = (text: string): string => {
  const lineBreak = text.indexOf('\n');
  return lineBreak === -1 ? '' : text.slice(lineBreak + 1);
};

const afterChunk = (path: string, cursor: Cursor | undefined, read: ChunkRead): AfterChunk => {
  if (read.kind === 'nothing') return { cursor, transcriptText: '', hasAdvanced: false };
  if (read.kind === 'reset') return { cursor: undefined, transcriptText: '', hasAdvanced: true };
  const startedInsideSkippedLine = cursor?.insideSkippedLine === true;
  const hasAdvanced = read.nextOffset > (cursor?.offset ?? 0);
  const readNoLine = read.text === '';
  const insideSkippedLine = readNoLine && (hasAdvanced || startedInsideSkippedLine);
  const transcriptText = startedInsideSkippedLine ? withoutLineTail(read.text) : read.text;
  return { cursor: { path, inode: read.inode, offset: read.nextOffset, insideSkippedLine }, transcriptText, hasAdvanced };
};

/**
 * Hands the new complete lines of a session's transcript to the usage ledger when the operator has enabled the ingestion.
 * A read takes at most USAGE_INGESTION_CHUNK_BYTES past the session's cursor, which lives in memory: after a restart the
 * transcript is read again from its start (the ledger upsert is idempotent).
 * The ledger keeps the token counts of the assistant lines and nothing else; this class stores, returns and logs no text of the file.
 */
export class TranscriptUsageIngestion {
  private readonly cursors = new Map<string, Cursor>();
  private readonly fullSessions = new Set<string>();
  /** The sessions whose released transcripts are being read, one at a time for each. */
  private readonly releaseIngestions = new Map<string, Promise<void>>();
  /** The release each of those sessions reads next; a later one takes its place. */
  private readonly waitingReleases = new Map<string, Release>();
  private isAbandoningReleaseIngestions = false;

  constructor(private readonly deps: TranscriptUsageIngestionDeps) {}

  /** Throws an error with a fixed message when the ingestion fails; the caller decides what a failure counts for. */
  ingestAtStop(sessionId: string): void {
    try {
      this.ingestNextChunk(sessionId);
    } catch {
      throw new Error(INGESTION_FAILED_MESSAGE);
    }
  }

  /**
   * Starts recording what the transcript still holds when its session is about to release it (close, relaunch, new conversation), and returns without waiting for the file.
   * Never throws: a failed or slow read is logged.
   */
  ingestAtRelease(sessionId: string): void {
    try {
      if (this.fullSessions.has(sessionId)) return;
      const source = this.sourceOf(sessionId);
      if (!source) return;
      this.waitingReleases.set(sessionId, { source, cursor: this.cursorFor(sessionId, source.path) });
      if (!this.releaseIngestions.has(sessionId)) this.releaseIngestions.set(sessionId, this.readWaitingReleases(sessionId));
    } catch {
      this.logFailure(sessionId);
    }
  }

  /** Resolves when every reading asked of ingestAtRelease has ended. Never rejects. */
  async releaseIngestionsSettled(): Promise<void> {
    await Promise.all(this.releaseIngestions.values());
  }

  /** Logs the sessions whose reading is still running and records nothing more from any of them. */
  abandonReleaseIngestions(): void {
    this.isAbandoningReleaseIngestions = true;
    this.releaseIngestions.forEach((_reading, sessionId) => log('warn', 'usage ingestion: the daemon stops before a released transcript is read, the rest of it is not recorded', undefined, { code: 'usage_close_abandoned', sessionId }));
  }

  forget(sessionId: string): void {
    this.cursors.delete(sessionId);
    this.fullSessions.delete(sessionId);
  }

  private ingestNextChunk(sessionId: string): void {
    if (this.fullSessions.has(sessionId)) return;
    const source = this.sourceOf(sessionId);
    if (!source) return;
    const cursor = this.cursorFor(sessionId, source.path);
    const readChunk = this.deps.readChunk ?? readTranscriptChunk;
    const after = afterChunk(source.path, cursor, readChunk(source.path, this.requestFrom(cursor)));
    if (after.cursor) this.cursors.set(sessionId, after.cursor);
    else this.cursors.delete(sessionId);
    const sessionIsFull = this.record(source, after.transcriptText);
    if (sessionIsFull) this.stopIngestingFullSession(sessionId);
  }

  private async readWaitingReleases(sessionId: string): Promise<void> {
    let release = this.waitingReleases.get(sessionId);
    while (release) {
      this.waitingReleases.delete(sessionId);
      await this.readRelease(release);
      release = this.waitingReleases.get(sessionId);
    }
    this.releaseIngestions.delete(sessionId);
  }

  private async readRelease({ source, cursor }: Release): Promise<void> {
    const { sessionId } = source;
    const startedAt = performance.now();
    try {
      await this.ingestRemainder(source, cursor);
    } catch {
      this.logFailure(sessionId);
    }
    const durationMs = Math.round(performance.now() - startedAt);
    if (durationMs > SLOW_RELEASE_INGESTION_MS) log('warn', 'usage ingestion: reading a released transcript was slow', undefined, { code: 'usage_close_slow', sessionId, durationMs });
  }

  private async ingestRemainder(source: TranscriptSource, startCursor: Cursor | undefined): Promise<void> {
    const readChunk = this.deps.readChunkAtRelease ?? readTranscriptChunkAsync;
    let cursor = startCursor;
    for (let chunk = 0; chunk < USAGE_INGESTION_RELEASE_MAX_CHUNKS; chunk += 1) {
      const read = await readChunk(source.path, this.requestFrom(cursor));
      if (this.isAbandoningReleaseIngestions) return;
      const after = afterChunk(source.path, cursor, read);
      const sessionIsFull = this.record(source, after.transcriptText);
      if (sessionIsFull || !after.hasAdvanced) return;
      cursor = after.cursor;
    }
    const lastLines = await readChunk(source.path, this.requestOfLastLines());
    if (this.isAbandoningReleaseIngestions || lastLines.kind !== 'chunk') return;
    this.record(source, lastLines.text);
  }

  /** Returns true when the session holds as many messages as the ledger stores for one. */
  private record({ sessionId, createdAt, billingCode }: TranscriptSource, transcriptText: string): boolean {
    if (transcriptText === '') return false;
    const timestampWindow = { earliestMs: Date.parse(createdAt) - TIMESTAMP_TOLERANCE_MS, latestMs: (this.deps.clock ?? Date.now)() + TIMESTAMP_TOLERANCE_MS };
    const { rejectedLineCount, sessionIsFull } = this.deps.ledger.ingestTranscript({ sessionId, biller: 'subscription', transcriptText, billingCodeOf: () => billingCode, timestampWindow });
    if (rejectedLineCount > 0) log('warn', 'usage ingestion: lines that no honest transcript writes were rejected', undefined, { code: 'usage_lines_rejected', sessionId, rejectedLineCount });
    return sessionIsFull;
  }

  private sourceOf(sessionId: string): TranscriptSource | undefined {
    const path = this.deps.trustedTranscriptFileOf(sessionId);
    const createdAt = this.deps.createdAtOf(sessionId);
    if (path === undefined || createdAt === undefined) return undefined;
    return { sessionId, path, createdAt, billingCode: this.rootOf(sessionId) };
  }

  private requestFrom(cursor: Cursor | undefined): ChunkRequest {
    return { offset: cursor?.offset ?? 0, inode: cursor?.inode, maxBytes: this.chunkBytes(), windowBytes: WHOLE_FILE_FROM_THE_START };
  }

  /** The window is one byte short of the chunk: the reader starts one byte before it, and the chunk must reach the end of the file. */
  private requestOfLastLines(): ChunkRequest {
    return { offset: 0, maxBytes: this.chunkBytes(), windowBytes: this.chunkBytes() - 1 };
  }

  private chunkBytes(): number {
    return this.deps.chunkBytes ?? USAGE_INGESTION_CHUNK_BYTES;
  }

  private logFailure(sessionId: string): void {
    log('warn', 'usage ingestion: a released transcript could not be ingested', undefined, { code: 'usage_ingestion_failed', sessionId });
  }

  private stopIngestingFullSession(sessionId: string): void {
    this.fullSessions.add(sessionId);
    log('warn', 'usage ingestion: the session reached its message limit, ingesting nothing more for it', undefined, { code: 'usage_session_full', sessionId });
  }

  private cursorFor(sessionId: string, transcriptFile: string): Cursor | undefined {
    const cursor = this.cursors.get(sessionId);
    const followsAnotherFile = cursor !== undefined && cursor.path !== transcriptFile;
    return followsAnotherFile ? undefined : cursor;
  }

  private rootOf(sessionId: string): string {
    const visited = new Set<string>();
    let current = sessionId;
    while (!visited.has(current)) {
      visited.add(current);
      const parent = this.deps.parentOf(current);
      if (parent === undefined) return current;
      current = parent;
    }
    return current;
  }
}
