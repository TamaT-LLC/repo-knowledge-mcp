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
  optionalField,
  optionalString,
  parseJsonObject,
  parseSourceLines,
  safeEntry,
  sortedEntries,
  type ListingGapHandler,
  sourceFile,
  type ConversationSourceAdapter,
  type SourceFile,
  type ParsedLine,
} from "./conversation-source.js";

/** Rollout record types that hold no user turn. */
const IGNORED_TYPES = ["compacted"] as const;
/** What Codex writes in a tool output the user declined. */
const REJECTION_MARKERS = ["rejected by user", "declined by user"] as const;
const TOOL_OUTPUT_TYPES = [
  "function_call_output",
  "custom_tool_call_output",
] as const;

/**
 * Codex: `~/.codex/history.jsonl` and `~/.codex/sessions/**\/*.jsonl`
 * (rollout files under year/month/day directories).
 */
export const codexSourceAdapter: ConversationSourceAdapter = {
  source: "codex",
  async *listFiles(home, userHome, onGap) {
    const roots = await listingRoots(home, userHome);
    const history = join(home, "history.jsonl");
    const historyReal = await safeEntry(history, "file", roots, onGap);
    if (historyReal !== null)
      yield file(history, historyReal, "history", roots);
    const sessions = join(home, "sessions");
    if ((await safeEntry(sessions, "directory", roots, onGap)) === null) {
      return;
    }
    yield* walk(sessions, roots, 0, onGap);
  },
  read(source, from) {
    return parseSourceLines(source, from, {
      history: parseHistoryLine,
      transcript: parseRolloutLine,
    });
  },
};

/** Rollouts sit at `sessions/YYYY/MM/DD`; deeper trees are not walked. */
const MAX_DEPTH = 4;

async function* walk(
  directory: string,
  roots: readonly string[],
  depth: number,
  onGap: ListingGapHandler | undefined,
): AsyncGenerator<SourceFile> {
  for await (const entry of jsonlFilesIn(directory, roots, onGap)) {
    yield file(entry.path, entry.realPath, "transcript", roots);
  }
  if (depth >= MAX_DEPTH) return;
  for (const name of await sortedEntries(directory, roots, onGap)) {
    if (name === SUBAGENT_DIRECTORY || name.endsWith(".jsonl")) continue;
    const child = join(directory, name);
    if ((await safeEntry(child, "directory", roots, onGap)) !== null) {
      yield* walk(child, roots, depth + 1, onGap);
    }
  }
}

function file(
  path: string,
  realPath: string,
  origin: SourceFile["origin"],
  roots: readonly string[],
): SourceFile {
  return sourceFile("codex", path, realPath, origin, roots);
}

/** `{ session_id, ts (seconds), text }`: no cwd, so history is unresolved. */
function parseHistoryLine(line: Buffer): ParsedLine {
  if (!line.includes('"session_id"')) return UNKNOWN_LINE;
  const value = parseJsonObject(line);
  const timestamp = isoTimestamp(value?.ts, "seconds");
  if (value === null || typeof value.text !== "string" || timestamp === null)
    return UNKNOWN_LINE;
  return {
    events: [
      {
        cwd: null,
        fields: {},
        message_id: null,
        session_id: optionalString(value.session_id) ?? null,
        text: value.text,
        timestamp,
        type: "user",
      },
    ],
    status: "read",
  };
}

function parseRolloutLine(line: Buffer): ParsedLine {
  if (hasField(line, "type", "event_msg")) {
    return hasField(line, "type", "turn_aborted")
      ? { events: [{ type: "interrupt" }], status: "read" }
      : IGNORED_LINE;
  }
  const known =
    hasField(line, "type", "session_meta") ||
    hasField(line, "type", "turn_context") ||
    hasField(line, "type", "response_item");
  if (!known) {
    return IGNORED_TYPES.some((type) => hasField(line, "type", type))
      ? IGNORED_LINE
      : UNKNOWN_LINE;
  }
  const value = parseJsonObject(line);
  const payload = asRecord(value?.payload);
  if (value === null || payload === null) return UNKNOWN_LINE;
  switch (value.type) {
    case "session_meta":
      return {
        events: [
          {
            ...optionalField("cwd", optionalString(payload.cwd)),
            ...optionalField("entrypoint", optionalString(payload.originator)),
            ...optionalField("session_id", optionalString(payload.id)),
            type: "meta",
          },
        ],
        status: "read",
      };
    case "turn_context": {
      const cwd = optionalString(payload.cwd);
      return cwd === undefined
        ? IGNORED_LINE
        : { events: [{ cwd, type: "meta" }], status: "read" };
    }
    case "response_item":
      return parseResponseItem(payload, isoTimestamp(value.timestamp), line);
    default:
      return UNKNOWN_LINE;
  }
}

function parseResponseItem(
  payload: Readonly<Record<string, unknown>>,
  timestamp: string | null,
  line: Buffer,
): ParsedLine {
  if (
    TOOL_OUTPUT_TYPES.includes(
      payload.type as (typeof TOOL_OUTPUT_TYPES)[number],
    )
  ) {
    // Read the output only when the raw line holds a marker at all.
    const output = REJECTION_MARKERS.some((marker) => line.includes(marker))
      ? typeof payload.output === "string"
        ? payload.output
        : JSON.stringify(payload.output ?? "")
      : "";
    return {
      events: [
        {
          rejected: REJECTION_MARKERS.some((marker) => output.includes(marker)),
          type: "tool_result",
        },
      ],
      status: "read",
    };
  }
  if (payload.type !== "message") return IGNORED_LINE;
  if (payload.role === "assistant") {
    return {
      events: [
        {
          text: blockText(payload.content, ["output_text"]),
          timestamp,
          type: "assistant",
        },
      ],
      status: "read",
    };
  }
  if (payload.role !== "user") return IGNORED_LINE;
  const text = blockText(payload.content, ["input_text"]);
  if (text === null || timestamp === null) return UNKNOWN_LINE;
  return {
    events: [
      {
        cwd: null,
        fields: {},
        message_id: null,
        session_id: null,
        text,
        timestamp,
        type: "user",
      },
    ],
    status: "read",
  };
}
