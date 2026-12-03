/* eslint-disable local/no-sync-fs-methods -- this module runs only on the history index worker, which owns its thread: blocking reads keep each catch-up one plain SQLite transaction. */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { isErrnoWithCode } from "@/node/utils/fs";
import { ARCHIVE_ANCHOR_BYTES, type FileStat } from "./catchUp";

/**
 * Synchronous reads of a session's transcript files. They run on the history index worker,
 * which owns its thread, so blocking reads keep each catch-up one plain transaction.
 */

const READ_CHUNK_BYTES = 1024 * 1024;

function toFileStat(stat: fs.Stats): FileStat {
  return { ino: stat.ino, size: stat.size, mtimeMs: Math.floor(stat.mtimeMs) };
}

function isMissing(error: unknown): boolean {
  return isErrnoWithCode(error, "ENOENT") || isErrnoWithCode(error, "ENOTDIR");
}

export function statIfPresent(filePath: string): FileStat | undefined {
  try {
    return toFileStat(fs.statSync(filePath));
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

/**
 * An open file and the stat of that very descriptor: an atomic rename between a path stat and a
 * read cannot mix one file's size with another file's bytes.
 */
export interface OpenHistoryFile extends Disposable {
  fd: number;
  stat: FileStat;
}

export function openIfPresent(filePath: string): OpenHistoryFile | undefined {
  let fd: number;
  try {
    fd = fs.openSync(filePath, "r");
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
  try {
    return { fd, stat: toFileStat(fs.fstatSync(fd)), [Symbol.dispose]: () => fs.closeSync(fd) };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

/** Digest of the ARCHIVE_ANCHOR_BYTES that end at `end`. */
export function readAnchor(fd: number, end: number): string {
  const start = Math.max(0, end - ARCHIVE_ANCHOR_BYTES);
  const bytes = Buffer.alloc(end - start);
  const read = fs.readSync(fd, bytes, 0, bytes.length, start);
  return createHash("sha256").update(bytes.subarray(0, read)).digest("hex");
}

/**
 * sha256 of an open file's first bytes, kept running: each call reads only the bytes past the
 * last one, so checking a stored digest and then computing the next one read the file once.
 */
export class PrefixDigest {
  private hash = createHash("sha256");
  private hashed = 0;

  constructor(private readonly fd: number) {}

  /** The digest of [0, end). */
  through(end: number): string {
    if (end < this.hashed) {
      this.hash = createHash("sha256");
      this.hashed = 0;
    }
    const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, Math.max(1, end - this.hashed)));
    while (this.hashed < end) {
      const read = fs.readSync(
        this.fd,
        chunk,
        0,
        Math.min(chunk.length, end - this.hashed),
        this.hashed
      );
      if (read === 0) throw new Error("history file ended inside its indexed bytes");
      this.hash.update(chunk.subarray(0, read));
      this.hashed += read;
    }
    return this.hash.copy().digest("hex");
  }
}

/** Joins read chunks into rows. A row longer than maxRowBytes is reported as null, unkept. */
class RowAssembler {
  private pending: Buffer[] = [];
  private pendingBytes = 0;

  constructor(
    private readonly maxRowBytes: number,
    private readonly onRow: (row: Buffer | null, end: number) => void
  ) {}

  /** Consumes `view`, read at file offset `at`; returns how many of its bytes ended rows. */
  push(view: Buffer, at: number): number {
    let start = 0;
    for (let newline = view.indexOf(10); newline !== -1; newline = view.indexOf(10, start)) {
      this.emit(view.subarray(start, newline), at + newline + 1);
      start = newline + 1;
    }
    this.keep(view.subarray(start));
    return start;
  }

  private emit(tail: Buffer, end: number): void {
    const oversized = this.pendingBytes + tail.length > this.maxRowBytes;
    const row = this.pending.length === 0 ? tail : Buffer.concat([...this.pending, tail]);
    this.pending = [];
    this.pendingBytes = 0;
    this.onRow(oversized ? null : row, end);
  }

  private keep(rest: Buffer): void {
    this.pendingBytes += rest.length;
    // The read chunk is reused, so a kept piece is copied; an oversized row keeps nothing.
    this.pending = this.pendingBytes > this.maxRowBytes ? [] : [...this.pending, Buffer.from(rest)];
  }
}

/**
 * Calls `onRow` for each complete row in [from, to) (without its newline, with the offset just
 * after it) and returns the offset just after the last newline. A final row with no newline is a
 * torn write in progress, left for a later read. A row longer than `maxRowBytes` is passed as
 * null, unread. The buffer passed to `onRow` is valid only during the call.
 */
export function forEachRow(
  fd: number,
  from: number,
  to: number,
  maxRowBytes: number,
  onRow: (row: Buffer | null, end: number) => void
): number {
  const chunk = Buffer.alloc(READ_CHUNK_BYTES);
  const rows = new RowAssembler(maxRowBytes, onRow);
  let position = from;
  let consumed = from;
  while (position < to) {
    const read = fs.readSync(fd, chunk, 0, Math.min(chunk.length, to - position), position);
    if (read === 0) break;
    const complete = rows.push(chunk.subarray(0, read), position);
    if (complete > 0) consumed = position + complete;
    position += read;
  }
  return consumed;
}
