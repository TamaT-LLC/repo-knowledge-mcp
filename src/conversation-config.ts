import { link, rename, unlink } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

import { z } from "zod";

import { RepositoryNameSchema } from "./domain-schemas.js";
import { formatConfigIssues, resolveStorageRoot } from "./config.js";
import { ProjectPathSchema } from "./conversation-paths.js";
import { MAX_UTTERANCE_TEXT_CHARACTERS } from "./conversation-records.js";
import {
  fsyncDirectory,
  openRegularFileNoFollow,
  writeDurable,
} from "./durable-fs.js";
import type { EnabledLlmProviderMode } from "./llm-provider-config.js";

/** Separate from `config.json`, which old versions validate strictly. */
export const CONVERSATION_CONFIG_FILE_NAME = "conversation-distillation.json";

export type ConversationConfigErrorCode =
  | "CONVERSATION_CONFIG_INVALID"
  | "CONVERSATION_CONFIG_IO_ERROR"
  | "CONVERSATION_CONFIG_PATH_UNSAFE";

export class ConversationConfigError extends Error {
  constructor(
    readonly code: ConversationConfigErrorCode,
    readonly path: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(`${code}: ${path}: ${message}`, options);
    this.name = "ConversationConfigError";
  }
}

const NonEmptyTrimmedStringSchema = z
  .string()
  .refine((value) => value.trim().length > 0, "must not be blank");

/**
 * `/…` is a path-component prefix; anything else is an exact `owner/name`
 * (design: config). A relative path such as `clients/secret` therefore reads
 * as a repository name; write paths in absolute form.
 */
const ExcludedProjectSchema = z.string().transform((value, context) => {
  // Chosen by the leading `/`, so an error names the form that was meant.
  const parsed = (
    value.startsWith("/") ? ProjectPathSchema : RepositoryNameSchema
  ).safeParse(value);
  if (parsed.success) return parsed.data;
  for (const issue of parsed.error.issues) {
    context.addIssue({ code: "custom", message: issue.message });
  }
  return z.NEVER;
});

const SourceSchema = (home: string) =>
  z
    .strictObject({
      enabled: z.boolean().default(false),
      home: NonEmptyTrimmedStringSchema.default(home),
    })
    .prefault({});

const SdkAllowlistEntrySchema = z
  .strictObject({
    cwdPrefix: ProjectPathSchema.optional(),
    entrypoint: NonEmptyTrimmedStringSchema.optional(),
  })
  .refine(
    (entry) => entry.cwdPrefix !== undefined || entry.entrypoint !== undefined,
    "must set entrypoint or cwdPrefix",
  );

const RegularExpressionSchema = z.string().refine((value) => {
  try {
    new RegExp(value, "u");
    return true;
  } catch {
    return false;
  }
}, "must be a valid regular expression");

const PositiveIntegerSchema = z.number().int().positive();

const ConversationDistillationConfigSchema = z.strictObject({
  schemaVersion: z.literal(1),
  enabled: z.boolean().default(false),
  sources: z
    .strictObject({
      claudeCode: SourceSchema("~/.claude"),
      codex: SourceSchema("~/.codex"),
    })
    .prefault({}),
  provider: z
    .strictObject({
      allowConversationContentTransmission: z.boolean().default(false),
      consentedMode: NonEmptyTrimmedStringSchema.nullable().default(null),
    })
    .prefault({}),
  hostAssisted: z
    .strictObject({
      allowConversationContentTransmission: z.boolean().default(false),
      allowGlobalStore: z.boolean().default(false),
      enabled: z.boolean().default(false),
    })
    .prefault({}),
  assistantContext: z
    .strictObject({
      enabled: z.boolean().default(true),
      maxCharacters: PositiveIntegerSchema.max(
        MAX_UTTERANCE_TEXT_CHARACTERS,
      ).default(500),
    })
    .prefault({}),
  /** `null` keeps utterances indefinitely. */
  retentionDays: PositiveIntegerSchema.max(36_500).nullable().default(null),
  redactTerms: z.array(NonEmptyTrimmedStringSchema).default([]),
  sdkAllowlist: z.array(SdkAllowlistEntrySchema).default([]),
  automationPatterns: z.array(RegularExpressionSchema).default([]),
  correctionKeywords: z.array(NonEmptyTrimmedStringSchema).default([]),
  excludeProjects: z.array(ExcludedProjectSchema).default([]),
  thresholds: z
    .strictObject({
      global: z
        .strictObject({
          minProjects: PositiveIntegerSchema.default(2),
          minSessions: PositiveIntegerSchema.default(3),
        })
        .prefault({}),
      noRepository: z
        .strictObject({ minSessions: PositiveIntegerSchema.default(3) })
        .prefault({}),
      repository: z
        .strictObject({ minSessions: PositiveIntegerSchema.default(2) })
        .prefault({}),
    })
    .prefault({}),
});

export type ConversationDistillationConfig = z.infer<
  typeof ConversationDistillationConfigSchema
>;

export interface LoadedConversationConfig {
  readonly config: ConversationDistillationConfig;
  /** False when group or others can access the file and it was left so. */
  readonly private: boolean;
  /** False when the file is absent: every conversation feature is off. */
  readonly present: boolean;
}

/** Defaults with everything disabled, used when the file is absent. */
export function disabledConversationConfig(): ConversationDistillationConfig {
  // The schema defaults assistantContext to on; without a file it is off.
  return ConversationDistillationConfigSchema.parse({
    assistantContext: { enabled: false },
    schemaVersion: 1,
  });
}

export function parseConversationDistillationConfig(
  value: unknown,
  path = "<conversation-config>",
): ConversationDistillationConfig {
  const result = ConversationDistillationConfigSchema.safeParse(value);
  if (result.success) return result.data;
  // Locations and messages only: values may be dictionary terms.
  throw new ConversationConfigError(
    "CONVERSATION_CONFIG_INVALID",
    path,
    formatConfigIssues(
      result.error.issues.map((issue) =>
        // Zod names the unknown keys, and a dictionary term typed as a key
        // would be printed: report where, not which.
        issue.code === "unrecognized_keys"
          ? { message: "unrecognized key", path: issue.path }
          : issue,
      ),
    ),
  );
}

/**
 * Loads `conversation-distillation.json` from the storage root. A missing
 * file disables every conversation feature. The file holds the user
 * dictionary, so it is kept at `0600` like `config.json`.
 */
export async function loadConversationDistillationConfig(
  storageRoot: string,
  options: {
    /** Read-only callers (status) report loose permissions, not fix them. */
    readonly tightenPermissions?: boolean;
  } = {},
): Promise<LoadedConversationConfig> {
  let isPrivate = true;
  const path = join(storageRoot, CONVERSATION_CONFIG_FILE_NAME);
  let bytes: Buffer;
  try {
    // One handle opened without following links: the mode check, chmod
    // and read all apply to the same file.
    const opened = await openRegularFileNoFollow(
      path,
      () =>
        new ConversationConfigError(
          "CONVERSATION_CONFIG_PATH_UNSAFE",
          path,
          "must be a regular file, not a symlink",
        ),
    );
    if (opened === null) {
      return {
        config: disabledConversationConfig(),
        present: false,
        private: true,
      };
    }
    try {
      if ((opened.status.mode & 0o077) !== 0) {
        if (options.tightenPermissions === false) isPrivate = false;
        else await opened.handle.chmod(0o600);
      }
      bytes = await opened.handle.readFile();
    } finally {
      await opened.handle.close();
    }
  } catch (error) {
    if (error instanceof ConversationConfigError) throw error;
    throw new ConversationConfigError(
      "CONVERSATION_CONFIG_IO_ERROR",
      path,
      error instanceof Error ? error.message : String(error),
      { cause: error },
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    ) as unknown;
  } catch {
    // The parser's message can quote file content; keep it out.
    throw new ConversationConfigError(
      "CONVERSATION_CONFIG_INVALID",
      path,
      "file is not valid UTF-8 JSON",
    );
  }
  return {
    config: parseConversationDistillationConfig(value, path),
    present: true,
    private: isPrivate,
  };
}

/**
 * The thresholds now in force, for a command that only reads: the defaults
 * without a settings file, whose mode is left as it is.
 */
export async function loadConversationThresholds(
  storageRoot: string,
): Promise<ConversationDistillationConfig["thresholds"]> {
  const { config } = await loadConversationDistillationConfig(storageRoot, {
    tightenPermissions: false,
  });
  return config.thresholds;
}

export interface ConversationSourceSelection {
  readonly claudeCode: boolean;
  readonly codex: boolean;
}

/**
 * Turns conversation ingest on for the chosen sources (setup's optional
 * stage). Other settings in an existing file are kept as written; the
 * result is validated before it replaces the file, at `0600`. With
 * `createOnly`, a file that exists (or appears meanwhile) is left as it
 * is; returns whether the selection was written.
 */
export async function enableConversationSources(
  storageRoot: string,
  selection: ConversationSourceSelection,
  options: { readonly createOnly?: boolean } = {},
): Promise<boolean> {
  // Refuses a blank or broad root before anything is written under it.
  const root = resolveStorageRoot(storageRoot);
  const path = insideRoot(root, CONVERSATION_CONFIG_FILE_NAME);
  const existing = await readRawConfig(path);
  if (existing !== null && options.createOnly === true) return false;
  const raw = existing ?? { schemaVersion: 1 };
  // What is there must already be valid: never rewrite a broken file.
  parseConversationDistillationConfig(raw, path);
  const sources = { ...asObject(raw.sources) };
  for (const [key, enabled] of Object.entries(selection)) {
    sources[key] = { ...asObject(sources[key]), enabled };
  }
  const next = {
    ...raw,
    enabled: selection.claudeCode || selection.codex,
    sources,
  };
  return replaceRawConfig(root, path, next, options.createOnly === true);
}

/**
 * Records the consent to send conversation content to the provider of
 * `mode` (setup's optional stage). Every other setting is kept as written.
 * Returns false when there is no enabled config to add it to any more.
 */
export async function consentToConversationProvider(
  storageRoot: string,
  mode: EnabledLlmProviderMode,
): Promise<boolean> {
  const root = resolveStorageRoot(storageRoot);
  const path = insideRoot(root, CONVERSATION_CONFIG_FILE_NAME);
  const raw = await readRawConfig(path);
  if (raw === null || !parseConversationDistillationConfig(raw, path).enabled) {
    return false;
  }
  const next = {
    ...raw,
    provider: {
      ...asObject(raw.provider),
      allowConversationContentTransmission: true,
      consentedMode: mode,
    },
  };
  return replaceRawConfig(root, path, next, false);
}

/** Validates and publishes the file whole, at `0600`. */
async function replaceRawConfig(
  root: string,
  path: string,
  next: Record<string, unknown>,
  createOnly: boolean,
): Promise<boolean> {
  parseConversationDistillationConfig(next, path);
  const temporary = insideRoot(
    root,
    `${CONVERSATION_CONFIG_FILE_NAME}.${String(process.pid)}.${String(Date.now())}.tmp`,
  );
  try {
    await writeDurable(
      temporary,
      Buffer.from(`${JSON.stringify(next, null, 2)}\n`),
      "wx",
    );
    if (createOnly) {
      // link() never replaces: a file created meanwhile wins.
      try {
        await link(temporary, path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw error;
      } finally {
        await unlink(temporary).catch(() => undefined);
      }
    } else {
      await rename(temporary, path);
    }
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
  await fsyncDirectory(root);
  return true;
}

/** `name` resolved under `root`; refused if it would land anywhere else. */
function insideRoot(root: string, name: string): string {
  const path = resolve(root, name);
  if (!path.startsWith(root.endsWith(sep) ? root : root + sep)) {
    throw new ConversationConfigError(
      "CONVERSATION_CONFIG_PATH_UNSAFE",
      path,
      "must stay inside the storage root",
    );
  }
  return path;
}

/** The file's JSON object, read through one no-follow handle, or null. */
async function readRawConfig(
  path: string,
): Promise<Record<string, unknown> | null> {
  const opened = await openRegularFileNoFollow(
    path,
    () =>
      new ConversationConfigError(
        "CONVERSATION_CONFIG_PATH_UNSAFE",
        path,
        "must be a regular file, not a symlink",
      ),
  );
  if (opened === null) return null;
  let bytes: Buffer;
  try {
    bytes = await opened.handle.readFile();
  } finally {
    await opened.handle.close();
  }
  try {
    return asObject(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
    );
  } catch {
    throw new ConversationConfigError(
      "CONVERSATION_CONFIG_INVALID",
      path,
      "file is not valid UTF-8 JSON",
    );
  }
}

function asObject(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
