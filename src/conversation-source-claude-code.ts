import { join } from "node:path";

import { asRecord } from "./is-record.js";
import {
  IGNORED_LINE,
  SUBAGENT_DIRECTORY,
  UNKNOWN_LINE,
  blockText,
  hasField,
  isoTimestamp,
  jsonlFilesIn,
  listingRoots,
  optionalBoolean,
  optionalField,
  optionalString,
  parseJsonObject,
  parseSourceLines,
  safeEntry,
  sortedEntries,
  sourceFile,
  type ConversationSourceAdapter,
  type RawConversationEvent,
  type SourceFile,
  type ParsedLine,
} from "./conversation-source.js";

/** Top-level record types that hold no user turn; the most common first. */
const IGNORED_TYPES = [
  "progress",
  "system",
  "file-history-snapshot",
  "summary",
  "queue-operation",
  "attachment",
  "custom-title",
  "tag",
] as const;

/** What Claude Code writes in a tool result the user rejected. */
const REJECTION_MARKERS = [
  "The user doesn't want to proceed with this tool use",
  "tool use was rejected",
] as const;
const INTERRUPT_MARKER = "[Request interrupted by user";
/** User content blocks that carry no typed text. */
const NON_TEXT_BLOCKS = ["image", "document"] as const;

/**
 * Claude Code: `~/.claude/history.jsonl` and
 * `~/.claude/projects/<project>/<session>.jsonl`. Subagent transcripts live
 * one level deeper (`<session>/subagents/*.jsonl`) and are never listed.
 */
export const claudeCodeSourceAdapter: ConversationSourceAdapter = {
  source: "claude-code",
  async *listFiles(home, userHome, onGap) {
    const roots = await listingRoots(home, userHome);
    const history = join(home, "history.jsonl");
    const historyReal = await safeEntry(history, "file", roots, onGap);
    if (historyReal !== null) {
      yield file(history, historyReal, "history", roots);
    }
    const projects = join(home, "projects");
    if ((await safeEntry(projects, "directory", roots, onGap)) === null) {
      return;
    }
    for (const name of await sortedEntries(projects, roots, onGap)) {
      if (name === SUBAGENT_DIRECTORY) continue;
      const directory = join(projects, name);
      if ((await safeEntry(directory, "directory", roots, onGap)) === null) {
        continue;
      }
      for await (const entry of jsonlFilesIn(directory, roots, onGap)) {
        yield file(entry.path, entry.realPath, "transcript", roots);
      }
    }
  },
  read(source, from) {
    return parseSourceLines(source, from, {
      history: parseHistoryLine,
      transcript: parseTranscriptLine,
    });
  },
};

function file(
  path: string,
  realPath: string,
  origin: SourceFile["origin"],
  roots: readonly string[],
): SourceFile {
  return sourceFile("claude-code", path, realPath, origin, roots);
}

/** `{ display, timestamp (ms), project, sessionId? }`; no origin fields. */
function parseHistoryLine(line: Buffer): ParsedLine {
  if (!line.includes('"display"')) return UNKNOWN_LINE;
  const value = parseJsonObject(line);
  const timestamp = isoTimestamp(value?.timestamp);
  if (value === null || typeof value.display !== "string" || timestamp === null)
    return UNKNOWN_LINE;
  return {
    events: [
      {
        cwd: optionalString(value.project) ?? null,
        fields: {},
        message_id: null,
        session_id: optionalString(value.sessionId) ?? null,
        text: value.display,
        timestamp,
        type: "user",
      },
    ],
    status: "read",
  };
}

function parseTranscriptLine(line: Buffer): ParsedLine {
  // Substring checks first: most lines are tool traffic or metadata.
  const relevant =
    hasField(line, "type", "user") || hasField(line, "type", "assistant");
  if (!relevant) {
    return IGNORED_TYPES.some((type) => hasField(line, "type", type))
      ? IGNORED_LINE
      : UNKNOWN_LINE;
  }
  const value = parseJsonObject(line);
  if (value === null) return UNKNOWN_LINE;
  if (value.type === "assistant") return parseAssistant(value);
  if (value.type === "user") return parseUser(value, line);
  return IGNORED_TYPES.includes(value.type as (typeof IGNORED_TYPES)[number])
    ? IGNORED_LINE
    : UNKNOWN_LINE;
}

function parseAssistant(value: Readonly<Record<string, unknown>>): ParsedLine {
  const message = asRecord(value.message);
  if (message === null) return UNKNOWN_LINE;
  // Text blocks only: tool_use and thinking are never context.
  return {
    events: [
      {
        text: blockText(message.content, ["text"]),
        timestamp: isoTimestamp(value.timestamp),
        type: "assistant",
      },
    ],
    status: "read",
  };
}

function toolResultEvents(
  content: unknown,
  line: Buffer,
): readonly RawConversationEvent[] {
  if (!Array.isArray(content)) return [];
  const results = content.filter(
    (block) => asRecord(block)?.type === "tool_result",
  );
  // Tool output is most of the bytes: re-serialize it only when the raw
  // line holds a marker at all.
  const mayReject = REJECTION_MARKERS.some((marker) => line.includes(marker));
  return results.map((block) => ({
    rejected:
      mayReject &&
      REJECTION_MARKERS.some((marker) =>
        JSON.stringify(asRecord(block)?.content ?? "").includes(marker),
      ),
    type: "tool_result",
  }));
}

function userFields(value: Readonly<Record<string, unknown>>) {
  return {
    ...optionalField("entrypoint", optionalString(value.entrypoint)),
    ...optionalField(
      "isCompactSummary",
      optionalBoolean(value.isCompactSummary),
    ),
    ...optionalField("isMeta", optionalBoolean(value.isMeta)),
    ...optionalField("isSidechain", optionalBoolean(value.isSidechain)),
    ...optionalField(
      "isVisibleInTranscriptOnly",
      optionalBoolean(value.isVisibleInTranscriptOnly),
    ),
    ...optionalField(
      "originKind",
      optionalString(asRecord(value.origin)?.kind),
    ),
    ...optionalField("userType", optionalString(value.userType)),
  };
}

function parseUser(
  value: Readonly<Record<string, unknown>>,
  line: Buffer,
): ParsedLine {
  const message = asRecord(value.message);
  const timestamp = isoTimestamp(value.timestamp);
  if (message === null || timestamp === null) return UNKNOWN_LINE;
  const { content } = message;
  const results = toolResultEvents(content, line);
  // Rejection is read from the tool result before X-TOOL-RESULT drops it.
  if (results.length > 0) return { events: results, status: "read" };
  const text = blockText(content, ["text"]);
  if (text === null) {
    // Only images or documents: a known shape with nothing to read.
    return Array.isArray(content) &&
      content.length > 0 &&
      content.every((block) =>
        NON_TEXT_BLOCKS.includes(
          asRecord(block)?.type as (typeof NON_TEXT_BLOCKS)[number],
        ),
      )
      ? IGNORED_LINE
      : UNKNOWN_LINE;
  }
  if (text.trimStart().startsWith(INTERRUPT_MARKER)) {
    return { events: [{ type: "interrupt" }], status: "read" };
  }
  const event: RawConversationEvent = {
    cwd: optionalString(value.cwd) ?? null,
    fields: userFields(value),
    message_id: optionalString(value.uuid) ?? null,
    session_id: optionalString(value.sessionId) ?? null,
    text,
    timestamp,
    type: "user",
  };
  return { events: [event], status: "read" };
}
