import { z } from "zod";

import { compareCodeUnits } from "./canonical.js";
import {
  ConversationProjectKindSchema,
  ConversationSourceSchema,
} from "./conversation-records.js";
import { IsoDateTimeSchema, NonEmptyStringSchema } from "./domain-schemas.js";

/**
 * The ingest's operational state in the conversation data area: where each
 * source file was read to (`checkpoints.json`), what each cwd resolved to
 * (`route-cache.json`), and when MCP last ran an ingest
 * (`mcp-ingest-state.json`). These files may hold raw source paths and cwds
 * (design: M4-NFR-001); utterance records never do. Context carried between
 * runs is masked before it is written here.
 */

const CountSchema = z.number().int().nonnegative();

/** Per-session state a file read stops in the middle of. */
const FileCarrySchema = z.strictObject({
  /** Codex `session_meta`: a later read starts below it. */
  session_id: NonEmptyStringSchema.nullable().default(null),
  cwd: NonEmptyStringSchema.nullable().default(null),
  entrypoint: NonEmptyStringSchema.nullable().default(null),
  /** Preceding assistant text, already masked and cut to the context cap. */
  context: z.string().nullable().default(null),
  last_assistant_at: IsoDateTimeSchema.nullable().default(null),
  /** Signals waiting for the next user utterance (interrupt, reject). */
  pending: z.array(NonEmptyStringSchema).default([]),
  /** Whether the session's first utterance looked agent-written. */
  agent_start: z.boolean().nullable().default(null),
  utterances: CountSchema.default(0),
});
export type FileCarry = z.infer<typeof FileCarrySchema>;

export function emptyCarry(): FileCarry {
  return FileCarrySchema.parse({});
}

const FileCheckpointSchema = z.strictObject({
  source: ConversationSourceSchema,
  origin: z.enum(["history", "transcript"]),
  dev: CountSchema,
  ino: CountSchema,
  size: CountSchema,
  mtime_ms: z.number().nonnegative(),
  /** End of the last complete line read; a torn last line is read later. */
  offset: CountSchema,
  /** Digest of the first `head_length` bytes, to notice a rewritten file. */
  head_digest: z.string(),
  head_length: CountSchema,
  lines: CountSchema,
  /** Lines in no known format, or broken JSON. */
  unknown_lines: CountSchema,
  oversized_lines: CountSchema,
  carry: FileCarrySchema.prefault({}),
});
export type FileCheckpoint = z.infer<typeof FileCheckpointSchema>;

const CountsByKeySchema = z.record(z.string(), CountSchema);

/** Cumulative ingest counts, by source; never text, paths, or names. */
const SourceTotalsSchema = z.strictObject({
  files_read: CountSchema.default(0),
  lines_read: CountSchema.default(0),
  utterances: CountSchema.default(0),
  stored: CountSchema.default(0),
  no_signal: CountSchema.default(0),
  excluded_by_reason: CountsByKeySchema.default({}),
  by_confidence: CountsByKeySchema.default({}),
  by_signal: CountsByKeySchema.default({}),
});
export type SourceTotals = z.infer<typeof SourceTotalsSchema>;

export function emptySourceTotals(): SourceTotals {
  return SourceTotalsSchema.parse({});
}

export const CheckpointsFileSchema = z.strictObject({
  schema_version: z.literal(1),
  last_run_at: IsoDateTimeSchema.nullable().default(null),
  files: z.record(z.string(), FileCheckpointSchema).default({}),
  /** Last pseudo session per project key (design: 擬似セッション). */
  pseudo_sessions: z
    .record(
      z.string(),
      z.strictObject({
        session_id: NonEmptyStringSchema,
        last_timestamp: IsoDateTimeSchema,
      }),
    )
    .default({}),
  /** Keyed IDs of stored transcript messages (dedupe rule 1). */
  message_keys: z.array(z.string()).default([]),
  totals: z
    .strictObject({
      "claude-code": SourceTotalsSchema.prefault({}),
      codex: SourceTotalsSchema.prefault({}),
    })
    .prefault({}),
});
export type CheckpointsFile = z.infer<typeof CheckpointsFileSchema>;

export function emptyCheckpoints(): CheckpointsFile {
  return CheckpointsFileSchema.parse({ schema_version: 1 });
}

const RouteCacheEntrySchema = z.strictObject({
  kind: ConversationProjectKindSchema,
  name_with_owner: NonEmptyStringSchema.nullable(),
  resolved_at: IsoDateTimeSchema,
});
export type RouteCacheEntry = z.infer<typeof RouteCacheEntrySchema>;

export const RouteCacheFileSchema = z.strictObject({
  schema_version: z.literal(1),
  /** Keyed by the raw cwd as read from the source. */
  entries: z.record(z.string(), RouteCacheEntrySchema).default({}),
});
export type RouteCacheFile = z.infer<typeof RouteCacheFileSchema>;

export const McpIngestStateSchema = z.strictObject({
  schema_version: z.literal(1),
  last_run_at: IsoDateTimeSchema,
});

/** Share of unknown lines above which status and doctor warn (M4-FR-002). */
const UNKNOWN_LINE_WARNING_RATIO = 0.05;

/** Files whose unknown-format share exceeds the warning ratio. */
export function filesWithUnknownFormat(checkpoints: CheckpointsFile): {
  readonly path: string;
  readonly source: string;
  readonly ratio: number;
}[] {
  return Object.entries(checkpoints.files)
    .filter(
      ([, file]) =>
        file.lines > 0 &&
        file.unknown_lines / file.lines > UNKNOWN_LINE_WARNING_RATIO,
    )
    .map(([path, file]) => ({
      path,
      ratio: file.unknown_lines / file.lines,
      source: file.source,
    }));
}

export function emptyRouteCache(): RouteCacheFile {
  return RouteCacheFileSchema.parse({ schema_version: 1 });
}

/** `conversations status`: what ingest has read, by source. Counts only. */
export interface IngestStatus {
  readonly last_run_at: string | null;
  readonly sources: Readonly<
    Record<
      "claude-code" | "codex",
      SourceTotals & {
        /** Files with a checkpoint, and bytes read up to them. */
        readonly checkpoints: {
          readonly bytes: number;
          readonly files: number;
        };
      }
    >
  >;
}

export function summarizeIngest(checkpoints: CheckpointsFile): IngestStatus {
  const checkpointsBySource = {
    "claude-code": { bytes: 0, files: 0 },
    codex: { bytes: 0, files: 0 },
  };
  for (const file of Object.values(checkpoints.files)) {
    checkpointsBySource[file.source].files += 1;
    checkpointsBySource[file.source].bytes += file.offset;
  }
  return {
    last_run_at: checkpoints.last_run_at,
    sources: {
      "claude-code": {
        ...checkpoints.totals["claude-code"],
        checkpoints: checkpointsBySource["claude-code"],
      },
      codex: {
        ...checkpoints.totals.codex,
        checkpoints: checkpointsBySource.codex,
      },
    },
  };
}

/** How many prefixes of unresolved paths status shows. */
const UNRESOLVED_PREFIX_LIMIT = 5;
/** Components of a masked path kept in a representative prefix. */
const UNRESOLVED_PREFIX_DEPTH = 3;

/**
 * Stored utterances by project, for status (M4-AC-036, M4-AC-048):
 * unregistered repositories with their pending counts, and unresolved
 * counts with representative masked path prefixes. Never text.
 */
export class ProjectTally {
  #unresolved = 0;
  readonly #unregistered = new Map<string, number>();
  readonly #unresolvedPrefixes = new Map<string, number>();

  add(project: {
    readonly kind: string;
    readonly name_with_owner: string | null;
    readonly path: string | null;
  }): void {
    if (project.kind === "unregistered" && project.name_with_owner !== null) {
      const name = project.name_with_owner;
      this.#unregistered.set(name, (this.#unregistered.get(name) ?? 0) + 1);
    }
    if (project.kind === "unresolved") {
      this.#unresolved += 1;
      const prefix =
        project.path === null
          ? "(no cwd)"
          : project.path
              .split("/")
              .slice(0, UNRESOLVED_PREFIX_DEPTH + 1)
              .join("/");
      this.#unresolvedPrefixes.set(
        prefix,
        (this.#unresolvedPrefixes.get(prefix) ?? 0) + 1,
      );
    }
  }

  summary(): ProjectStatus {
    const sorted = (map: Map<string, number>) =>
      [...map.entries()].sort(
        ([leftName, left], [rightName, right]) =>
          right - left || compareCodeUnits(leftName, rightName),
      );
    const unresolved = this.#unresolved;
    return {
      unregistered: sorted(this.#unregistered).map(([name, count]) => ({
        name_with_owner: name,
        pending_utterances: count,
      })),
      unresolved: {
        path_prefixes: sorted(this.#unresolvedPrefixes)
          .slice(0, UNRESOLVED_PREFIX_LIMIT)
          .map(([prefix]) => prefix),
        utterances: unresolved,
      },
      guidance: [
        ...(this.#unregistered.size > 0
          ? [
              "Utterances from unregistered repositories are held: run repo-knowledge setup in each repository to distill them.",
            ]
          : []),
        ...(unresolved > 0
          ? [
              "Utterances whose working directory is gone are held as unresolved: add its path to workspaceMappings in config.json to resolve them on the next ingest.",
            ]
          : []),
      ],
    };
  }
}

export interface ProjectStatus {
  readonly guidance: readonly string[];
  readonly unregistered: readonly {
    /**
     * Set when the name is the current name or an alias of more than one
     * registered repository, so it is held instead of guessed.
     */
    readonly ambiguous?: true;
    readonly name_with_owner: string;
    readonly pending_utterances: number;
  }[];
  readonly unresolved: {
    readonly path_prefixes: readonly string[];
    readonly utterances: number;
  };
}
