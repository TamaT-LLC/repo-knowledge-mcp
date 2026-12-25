import { constants } from "node:fs";
import {
  lstat,
  open,
  readdir,
  readlink,
  realpath,
  type FileHandle,
} from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";

import type { ConversationSource } from "./conversation-records.js";
import { openRegularFileNoFollow } from "./durable-fs.js";
import { computeByteSha256 } from "./knowledge-document.js";

/** One log file a source adapter reads (design: 1. 収集). */
export interface SourceFile {
  readonly origin: "history" | "transcript";
  /** The path as listed under the source home; checkpoints key on it. */
  readonly path: string;
  /** The file actually read: `path`, or a symlink's target inside home. */
  readonly realPath: string;
  /** Realpaths the file must still lie under when it is opened. */
  readonly roots: readonly string[];
  readonly source: ConversationSource;
}

/** Source fields a rule reads; absent from a source means `undefined`. */
export interface UtteranceFields {
  readonly entrypoint?: string;
  readonly isCompactSummary?: boolean;
  readonly isMeta?: boolean;
  readonly isSidechain?: boolean;
  readonly isVisibleInTranscriptOnly?: boolean;
  readonly originKind?: string;
  readonly userType?: string;
}

export type RawConversationEvent =
  /** Session facts: Codex states them once, at the top of a file. */
  | {
      readonly type: "meta";
      readonly cwd?: string;
      readonly entrypoint?: string;
      readonly session_id?: string;
    }
  | {
      readonly type: "user";
      readonly cwd: string | null;
      readonly fields: UtteranceFields;
      readonly message_id: string | null;
      readonly session_id: string | null;
      readonly text: string;
      readonly timestamp: string;
    }
  | {
      readonly type: "assistant";
      readonly text: string | null;
      readonly timestamp: string | null;
    }
  | { readonly type: "interrupt" }
  /** A tool result; `rejected` when it carries a user's rejection. */
  | { readonly type: "tool_result"; readonly rejected: boolean };

/** How one line was classified; `end` is the byte after its newline. */
export interface SourceLine {
  readonly end: number;
  readonly events: readonly RawConversationEvent[];
  readonly status: "ignored" | "oversized" | "read" | "unknown";
}

/** A line as a parser classified it, before its byte offset is known. */
export type ParsedLine = Omit<SourceLine, "end">;
export const UNKNOWN_LINE: ParsedLine = { events: [], status: "unknown" };
export const IGNORED_LINE: ParsedLine = { events: [], status: "ignored" };

export function sourceFile(
  source: ConversationSource,
  path: string,
  realPath: string,
  origin: SourceFile["origin"],
  roots: readonly string[],
): SourceFile {
  return { origin, path, realPath, roots, source };
}

/** `read` for an adapter: each complete line through its origin's parser. */
export async function* parseSourceLines(
  file: SourceFile,
  from: number,
  parsers: Readonly<Record<SourceFile["origin"], (line: Buffer) => ParsedLine>>,
): AsyncGenerator<SourceLine> {
  const parse = parsers[file.origin];
  for await (const { end, line } of readSourceLines(file, from)) {
    yield line === null
      ? { end, events: [], status: "oversized" }
      : { end, ...parse(line) };
  }
}

/**
 * Whether a listing saw everything it looked for. A directory or entry that
 * exists but cannot be read clears `complete`; a missing one does not, since
 * its logs are gone.
 */
export interface ListingStatus {
  complete: boolean;
}

/** Clears `complete` unless the error says the path does not exist. */
function noteListingError(status: ListingStatus | undefined, error: unknown) {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (status !== undefined && code !== "ENOENT" && code !== "ENOTDIR") {
    status.complete = false;
  }
}

export interface ConversationSourceAdapter {
  readonly source: ConversationSource;
  /**
   * Files under `home`; subagent files are dropped by path, never opened.
   * A directory that cannot be read clears `status.complete`.
   */
  listFiles(
    home: string,
    userHome: string,
    status?: ListingStatus,
  ): AsyncIterable<SourceFile>;
  /** Complete lines from `from` on; a torn last line is left for later. */
  read(file: SourceFile, from: number): AsyncIterable<SourceLine>;
}

/** Lines longer than this are skipped unparsed (M4-NFR-003). */
const MAX_LINE_BYTES = 1 << 20;
/** Bytes digested to notice a file rewritten in place. */
export const HEAD_BYTES = 4_096;

/**
 * Streams complete lines from `from`, split on the raw bytes so offsets stay
 * byte offsets. A line over `MAX_LINE_BYTES` is reported as oversized
 * without being kept in memory; a last line with no newline is not read.
 */
async function* readSourceLines(
  file: SourceFile,
  from: number,
): AsyncGenerator<{ readonly end: number; readonly line: Buffer | null }> {
  const handle = await openSourceFile(file);
  const stream = handle.createReadStream({ start: from });
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let oversized = false;
  let position = from;
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      let start = 0;
      for (
        let newline = chunk.indexOf(10);
        newline >= 0;
        newline = chunk.indexOf(10, start)
      ) {
        const piece = chunk.subarray(start, newline);
        const length = pendingBytes + piece.length;
        position += newline + 1 - start;
        start = newline + 1;
        if (oversized || length > MAX_LINE_BYTES) {
          yield { end: position, line: null };
        } else {
          yield {
            end: position,
            line:
              pending.length === 0
                ? piece
                : Buffer.concat([...pending, piece], length),
          };
        }
        pending = [];
        pendingBytes = 0;
        oversized = false;
      }
      const rest = chunk.subarray(start);
      // Bytes of a line still open count once its newline comes.
      position += rest.length;
      if (!oversized) {
        pendingBytes += rest.length;
        if (pendingBytes > MAX_LINE_BYTES) {
          oversized = true;
          pending = [];
        } else {
          // Copied: the stream may reuse the chunk's memory.
          pending.push(Buffer.from(rest));
        }
      }
    }
  } finally {
    stream.destroy();
    await handle.close().catch(() => undefined);
  }
}

/**
 * Opens a log without following a final link and without blocking (a FIFO
 * swapped in after listing would otherwise wait forever), then lets only a
 * regular file through, checked on the same handle. A directory above it
 * may have been swapped for a link since listing, which `O_NOFOLLOW` does
 * not see, so the opened file must lie under the roots (design:
 * セキュリティ). Where the kernel names the handle's file (`/proc` on
 * Linux) that name is checked, which no later swap can change; if `/proc`
 * is there but cannot name it, the file is refused. Without `/proc` (macOS,
 * or Linux with it unmounted) the file now at the realpath must be the
 * opened one: a swap timed between those two lookups is not caught there.
 */
async function openSourceFile(file: SourceFile): Promise<FileHandle> {
  const unsafe = () =>
    Object.assign(new Error("not a regular file"), { code: "EINVAL" });
  const opened = await openRegularFileNoFollow(file.realPath, unsafe);
  if (opened === null) {
    throw Object.assign(new Error("source file vanished"), { code: "ENOENT" });
  }
  try {
    const held = await handlePath(opened.handle);
    const real =
      held === NO_PROC
        ? await pathOfSameFile(file.realPath, opened.status)
        : held;
    if (real === null || !file.roots.some((root) => isInside(root, real))) {
      throw Object.assign(new Error("source file left its home"), {
        code: "EACCES",
      });
    }
  } catch (error) {
    await opened.handle.close();
    throw error;
  }
  return opened.handle;
}

/** `handlePath` when there is no `/proc` to ask. */
const NO_PROC = Symbol("no /proc");

/**
 * The path the kernel holds for an open file descriptor: `NO_PROC` when
 * this system has no `/proc` to ask, `null` when it cannot name it.
 */
async function handlePath(
  handle: FileHandle,
): Promise<string | typeof NO_PROC | null> {
  if (process.platform !== "linux") return NO_PROC;
  try {
    return await readlink(procPath(handle));
  } catch (error) {
    // Only a missing `/proc` falls back to path checks; a `/proc` that is
    // there but will not name the handle refuses the file.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
    return (await procMounted()) ? null : NO_PROC;
  }
}

/** Whether `/proc/self/fd` exists, so an unnamed handle is not a missing `/proc`. */
async function procMounted(): Promise<boolean> {
  try {
    await lstat("/proc/self/fd");
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

function procPath(handle: FileHandle): string {
  return `/proc/self/fd/${String(handle.fd)}`;
}

/** The realpath of `path` when the opened file is still found there. */
async function pathOfSameFile(
  path: string,
  opened: { readonly dev: number; readonly ino: number },
): Promise<string | null> {
  const real = await realpath(path);
  const now = await lstat(real);
  return now.dev === opened.dev && now.ino === opened.ino ? real : null;
}

/** sha256 of the first `length` bytes, or `null` when the file is shorter. */
export async function digestHead(
  file: SourceFile,
  length: number,
): Promise<string | null> {
  const head = await readHead(file, length);
  return head.length < length ? null : computeByteSha256(head);
}

/** Up to the first `length` bytes; fewer when the file is shorter. */
export async function readHead(
  file: SourceFile,
  length: number,
): Promise<Buffer> {
  const handle = await openSourceFile(file);
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * The real path of `path` when it may be read: a regular file or directory,
 * or a symlink whose target stays inside the user's home or the source
 * home. Links that leave both are not followed (design: セキュリティ).
 */
export async function safeEntry(
  path: string,
  kind: "directory" | "file",
  roots: readonly string[],
  listing?: ListingStatus,
): Promise<string | null> {
  let status: Awaited<ReturnType<typeof lstat>>;
  try {
    status = await lstat(path);
  } catch (error) {
    noteListingError(listing, error);
    return null;
  }
  let target = path;
  if (status.isSymbolicLink()) {
    try {
      target = await realpath(path);
      status = await lstat(target);
    } catch (error) {
      noteListingError(listing, error);
      return null;
    }
    if (!roots.some((root) => isInside(root, target))) return null;
  }
  return (kind === "file" ? status.isFile() : status.isDirectory())
    ? target
    : null;
}

function isInside(root: string, path: string): boolean {
  return (
    path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)
  );
}

/** Realpaths of the roots a listed symlink may point into. */
export async function listingRoots(
  home: string,
  userHome: string,
): Promise<string[]> {
  const roots: string[] = [];
  for (const root of [home, userHome]) {
    try {
      roots.push(await realpath(root));
    } catch {
      // A missing root bounds nothing.
    }
  }
  return roots;
}

/**
 * Sorted entry names of a directory, or none when it cannot be read or no
 * longer lies under the roots (a directory above it swapped for a link
 * since it was checked). On Linux the directory is opened once and listed
 * through its handle, so the names come from the directory that was
 * checked. Without `/proc` it is listed by path between two checks that
 * the path still leads, inside the roots, to the opened directory. A
 * directory swapped out and back between them can still leak names; each
 * listed file is checked again when it is opened, but that check has the
 * same window without `/proc` (see `openSourceFile`), so contents outside
 * the home can leak too. The design accepts this residual risk.
 *
 * A directory that exists but cannot be read, or that was swapped out of the
 * roots, clears `listing.complete`; one that is gone does not.
 */
export async function sortedEntries(
  directory: string,
  roots: readonly string[],
  listing?: ListingStatus,
): Promise<string[]> {
  const inside = (path: string | null) =>
    path !== null && roots.some((root) => isInside(root, path));
  try {
    const handle = await open(
      directory,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NONBLOCK,
    );
    try {
      const held = await handlePath(handle);
      const outside = () => {
        if (listing !== undefined) listing.complete = false;
        return [];
      };
      if (held !== NO_PROC) {
        return inside(held)
          ? (await readdir(procPath(handle))).sort()
          : outside();
      }
      const opened = await handle.stat();
      const leadsHere = async () =>
        inside(await pathOfSameFile(directory, opened));
      if (!(await leadsHere())) return outside();
      const names = await readdir(directory);
      return (await leadsHere()) ? names.sort() : outside();
    } finally {
      await handle.close();
    }
  } catch (error) {
    noteListingError(listing, error);
    return [];
  }
}

/**
 * `*.jsonl` files directly under `directory`. A link (or a linked directory
 * above it) that leads into a subagent directory is dropped like the
 * subagent directory itself.
 */
export async function* jsonlFilesIn(
  directory: string,
  roots: readonly string[],
  listing?: ListingStatus,
): AsyncGenerator<{ readonly path: string; readonly realPath: string }> {
  for (const name of await sortedEntries(directory, roots, listing)) {
    if (!name.endsWith(".jsonl")) continue;
    const path = join(directory, name);
    const realPath = await safeEntry(path, "file", roots, listing);
    if (realPath === null) continue;
    const real = await realpath(realPath).catch((error: unknown) => {
      noteListingError(listing, error);
      return null;
    });
    if (real === null || basename(dirname(real)) === SUBAGENT_DIRECTORY) {
      continue;
    }
    yield { path, realPath };
  }
}

/** Directory names that hold subagent transcripts; never descended into. */
export const SUBAGENT_DIRECTORY = "subagents";

/** Parses one JSON line into an object, or `null` when it is not one. */
export function parseJsonObject(
  line: Buffer,
): Readonly<Record<string, unknown>> | null {
  try {
    return asRecord(JSON.parse(line.toString("utf8")) as unknown);
  } catch {
    return null;
  }
}

/** Encoded `"key":"value"` needles, with and without a space; built once. */
const FIELD_NEEDLES = new Map<string, readonly [Buffer, Buffer]>();

/** Whether the line contains `"key":"value"` with or without a space. */
export function hasField(line: Buffer, key: string, value: string): boolean {
  const id = `${key}\0${value}`;
  let needles = FIELD_NEEDLES.get(id);
  if (needles === undefined) {
    needles = [
      Buffer.from(`"${key}":"${value}"`),
      Buffer.from(`"${key}": "${value}"`),
    ];
    FIELD_NEEDLES.set(id, needles);
  }
  return line.includes(needles[0]) || line.includes(needles[1]);
}

export function asRecord(
  value: unknown,
): Readonly<Record<string, unknown>> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function optionalBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

/** `{ [key]: value }`, or `{}` when the value is absent. */
export function optionalField<K extends string, V>(
  key: K,
  value: V | undefined,
): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}

/** ISO timestamp from an ISO string, epoch seconds, or epoch milliseconds. */
export function isoTimestamp(
  value: unknown,
  unit: "milliseconds" | "seconds" = "milliseconds",
): string | null {
  let time: number;
  if (typeof value === "string") time = Date.parse(value);
  else if (typeof value === "number")
    time = unit === "seconds" ? value * 1_000 : value;
  else return null;
  const date = new Date(time);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Text of content blocks of the given types, joined by blank lines. */
export function blockText(
  content: unknown,
  types: readonly string[],
): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const texts = content.flatMap((block) => {
    const record = asRecord(block);
    return record !== null &&
      typeof record.type === "string" &&
      types.includes(record.type) &&
      typeof record.text === "string"
      ? [record.text]
      : [];
  });
  return texts.length === 0 ? null : texts.join("\n\n");
}
