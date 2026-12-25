import { z } from "zod";

import { DEFAULT_CONVERSATION_JOB_LIMIT } from "./conversation-job-coordinator.js";
import {
  IsoDateTimeSchema,
  KnowledgeCategorySchema,
  KnowledgeIdSchema,
  KnowledgeStatusSchema,
  NonEmptyStringSchema,
  SeveritySchema,
  type KnowledgeRevisionPatch,
} from "./domain-schemas.js";
import {
  REPO_KNOWLEDGE_CLI_EXIT,
  RepoKnowledgeCliError,
} from "./cli-errors.js";
import type {
  CliRedistillRequest,
  CliRepositorySelection,
  ParsedCliCommand,
} from "./cli-types.js";
import { ProjectPathSchema } from "./conversation-paths.js";
import {
  ConversationSourceSchema,
  purgeBoundMilliseconds,
  type PurgeCriteria,
} from "./conversation-records.js";
import { parseRepositoryName } from "./repository-resolver.js";
import { StatsBucketSchema } from "./stats-read-service.js";
import { MAX_SYNC_PULL_REQUESTS_PER_RUN } from "./sync-repo-service.js";
import {
  DEFAULT_SYNC_SCHEDULE_INTERVAL_MINUTES,
  MAX_SYNC_SCHEDULE_INTERVAL_MINUTES,
  MIN_SYNC_SCHEDULE_INTERVAL_MINUTES,
} from "./sync-schedule.js";

export function parseRepoKnowledgeCliArguments(
  argv: readonly string[],
  stdinIsTTY: boolean,
): ParsedCliCommand {
  if (argv.length === 0) {
    return stdinIsTTY ? { kind: "help" } : { kind: "serve", selection: {} };
  }
  const name = argv[0]!;
  if (name === "help" || name === "--help" || name === "-h") {
    if (argv.length !== 1) throw usage("help does not accept arguments");
    return { kind: "help" };
  }
  if (name === "record_outcome") {
    throw unavailable(`${name} is deferred to a later milestone`);
  }
  if (argv.slice(1).includes("--help") || argv.slice(1).includes("-h")) {
    return { kind: "help" };
  }

  return parseNamedCommand(name, argv.slice(1));
}

function parseNamedCommand(
  name: string,
  args: readonly string[],
): ParsedCliCommand {
  switch (name) {
    case "setup":
      return parseSetup(args);
    case "serve":
      return parseServe(args);
    case "sync":
      return parseSync(args);
    case "schedule":
      return parseSchedule(args);
    case "stats":
      return parseStats(args);
    case "doctor":
      return parseDoctor(args);
    case "ingest":
      return parseIngest(args);
    case "distill":
      return parseRepositoryOnly("distill", args);
    case "list":
      return parseList(args);
    case "review":
      if (args.length === 1 && args[0] === "--global")
        return { kind: "review-global" };
      return parseRepositoryOnly("review", args);
    case "reindex":
      if (args.length === 1 && args[0] === "--global")
        return { kind: "reindex-global" };
      return parseRepositoryOnly("reindex", args);
    case "redistill":
      return parseRedistill(args);
    case "reconcile":
      return parseReconcile(args);
    case "export":
      return parseExport(args);
    case "approve":
    case "reject":
      return parseAdminId(name, args);
    case "edit":
      return parseEdit(args);
    case "approve-revision":
      return parseApproveRevision(args);
    case "always-return":
      return parseAlwaysReturn(args);
    case "add":
      return parseAddActive(args);
    case "conversations":
      return parseConversations(args);
    case "ingest-conversations":
      return parseIngestConversations(args);
    case "distill-conversations":
      return parseDistillConversations(args);
    default:
      throw usage(`unknown command ${name}`);
  }
}

interface ParsedOptions {
  readonly booleans: ReadonlySet<string>;
  readonly positionals: readonly string[];
  readonly repeated: ReadonlyMap<string, readonly string[]>;
  readonly values: ReadonlyMap<string, string>;
}

interface OptionDefinition {
  readonly booleans?: readonly string[];
  readonly repeated?: readonly string[];
  readonly values?: readonly string[];
}

const REPOSITORY_OPTION_DEFINITION = {
  values: ["repo", "workspace"],
} as const;

function parseSetup(args: readonly string[]): ParsedCliCommand {
  const parsed = parseOptions(args, {
    booleans: ["all-history", "json"],
    values: ["repo", "workspace", "since"],
  });
  assertPositionalCount(parsed, 0, 1, "setup");
  const positionalRepo = parsed.positionals[0];
  const optionRepo = parsed.values.get("repo");
  if (positionalRepo !== undefined && optionRepo !== undefined) {
    throw usage(
      "repository must not be supplied both positionally and by --repo",
    );
  }
  const since = parsed.values.get("since");
  if (since !== undefined && parsed.booleans.has("all-history")) {
    throw usage("setup accepts only one of --since or --all-history");
  }
  const repo = positionalRepo ?? optionRepo;
  const workspacePath = parsed.values.get("workspace");
  return {
    ...(parsed.booleans.has("json") ? { json: true as const } : {}),
    kind: "setup",
    request: {
      ...(parsed.booleans.has("all-history") ? { allHistory: true } : {}),
      ...(repo === undefined ? {} : { repo: parseCliRepository(repo) }),
      ...(since === undefined
        ? {}
        : { since: parseSchema(IsoDateTimeSchema, since, "since") }),
      ...(workspacePath === undefined
        ? {}
        : { workspacePath: parseNonEmpty(workspacePath, "workspace") }),
    },
  };
}

function parseServe(args: readonly string[]): ParsedCliCommand {
  const parsed = parseOptions(args, {
    ...REPOSITORY_OPTION_DEFINITION,
    booleans: [
      "allow-always-return-changes",
      "allow-conversation-distillation",
      "allow-conversation-ingest",
    ],
  });
  assertPositionalCount(parsed, 0, 0, "serve");
  return {
    kind: "serve",
    selection: selection(parsed),
    ...(parsed.booleans.has("allow-always-return-changes")
      ? { allowAlwaysReturnChanges: true }
      : {}),
    ...(parsed.booleans.has("allow-conversation-distillation")
      ? { allowConversationDistillation: true }
      : {}),
    ...(parsed.booleans.has("allow-conversation-ingest")
      ? { allowConversationIngest: true }
      : {}),
  };
}

function parseSync(args: readonly string[]): ParsedCliCommand {
  const parsed = parseOptions(args, {
    booleans: ["ingest-conversations"],
    values: ["repo", "workspace", "since", "max-prs"],
  });
  assertPositionalCount(parsed, 0, 1, "sync");
  const since = parsed.values.get("since");
  const maxPrs = parsed.values.get("max-prs");
  return {
    ...(parsed.booleans.has("ingest-conversations")
      ? { ingestConversations: true as const }
      : {}),
    kind: "sync",
    ...(maxPrs === undefined
      ? {}
      : { maxPullRequests: parseMaxPullRequests(maxPrs) }),
    selection: selection(parsed, parsed.positionals[0]),
    ...(since === undefined
      ? {}
      : { since: parseSchema(IsoDateTimeSchema, since, "since") }),
  };
}

function parseMaxPullRequests(value: string): number {
  const maxPullRequests = Number(value);
  if (
    !/^[1-9][0-9]*$/u.test(value) ||
    maxPullRequests > MAX_SYNC_PULL_REQUESTS_PER_RUN
  ) {
    throw usage(
      `max-prs must be an integer between 1 and ${String(MAX_SYNC_PULL_REQUESTS_PER_RUN)}`,
    );
  }
  return maxPullRequests;
}

function parseSchedule(args: readonly string[]): ParsedCliCommand {
  const action = args[0];
  const rest = args.slice(1);
  switch (action) {
    case "install":
    case "print": {
      const parsed = parseOptions(rest, {
        booleans: [
          "ingest-conversations",
          ...(action === "install" ? ["dry-run"] : []),
        ],
        values: [
          "repo",
          "interval",
          "max-prs",
          ...(action === "print" ? ["format"] : []),
        ],
      });
      const interval = parsed.values.get("interval");
      const maxPrs = parsed.values.get("max-prs");
      const format = parsed.values.get("format");
      if (format !== undefined && format !== "launchd" && format !== "cron") {
        throw usage("format must be launchd or cron");
      }
      return {
        action,
        ...(parsed.booleans.has("dry-run") ? { dryRun: true as const } : {}),
        ...(format === undefined ? {} : { format }),
        ...(parsed.booleans.has("ingest-conversations")
          ? { ingestConversations: true as const }
          : {}),
        intervalMinutes:
          interval === undefined
            ? DEFAULT_SYNC_SCHEDULE_INTERVAL_MINUTES
            : parseScheduleInterval(interval),
        kind: "schedule",
        ...(maxPrs === undefined
          ? {}
          : { maxPullRequests: parseMaxPullRequests(maxPrs) }),
        repo: scheduleRepository(parsed, action, true),
      };
    }
    case "uninstall": {
      const parsed = parseOptions(rest, {
        booleans: ["dry-run"],
        values: ["repo"],
      });
      return {
        action,
        ...(parsed.booleans.has("dry-run") ? { dryRun: true as const } : {}),
        kind: "schedule",
        repo: scheduleRepository(parsed, action, true),
      };
    }
    case "status": {
      const parsed = parseOptions(rest, { values: ["repo"] });
      const repo = scheduleRepository(parsed, action, false);
      return {
        action,
        kind: "schedule",
        ...(repo === undefined ? {} : { repo }),
      };
    }
    default:
      throw usage(
        "schedule requires one of install, uninstall, status, or print",
      );
  }
}

function scheduleRepository(
  parsed: ParsedOptions,
  action: string,
  required: true,
): string;
function scheduleRepository(
  parsed: ParsedOptions,
  action: string,
  required: false,
): string | undefined;
function scheduleRepository(
  parsed: ParsedOptions,
  action: string,
  required: boolean,
): string | undefined {
  assertPositionalCount(parsed, 0, 1, `schedule ${action}`);
  const repo = selection(parsed, parsed.positionals[0]).repo;
  if (repo === undefined && required) {
    throw usage(
      `schedule ${action} requires an explicit owner/name repository`,
    );
  }
  return repo;
}

function parseScheduleInterval(value: string): number {
  const minutes = Number(value);
  if (
    !/^[1-9][0-9]*$/u.test(value) ||
    minutes < MIN_SYNC_SCHEDULE_INTERVAL_MINUTES ||
    minutes > MAX_SYNC_SCHEDULE_INTERVAL_MINUTES
  ) {
    throw usage(
      `interval must be an integer number of minutes between ${String(MIN_SYNC_SCHEDULE_INTERVAL_MINUTES)} and ${String(MAX_SYNC_SCHEDULE_INTERVAL_MINUTES)}`,
    );
  }
  return minutes;
}

function parseStats(args: readonly string[]): ParsedCliCommand {
  const parsed = parseOptions(args, {
    values: ["repo", "workspace", "bucket", "since", "until"],
  });
  assertPositionalCount(parsed, 0, 1, "stats");
  const bucket = parsed.values.get("bucket");
  const since = parsed.values.get("since");
  const until = parsed.values.get("until");
  return {
    kind: "stats",
    request: {
      ...(bucket === undefined
        ? {}
        : { bucket: parseSchema(StatsBucketSchema, bucket, "bucket") }),
      ...(since === undefined
        ? {}
        : { since: parseSchema(IsoDateTimeSchema, since, "since") }),
      ...(until === undefined
        ? {}
        : { until: parseSchema(IsoDateTimeSchema, until, "until") }),
    },
    selection: selection(parsed, parsed.positionals[0]),
  };
}

function parseDoctor(args: readonly string[]): ParsedCliCommand {
  const parsed = parseOptions(args, REPOSITORY_OPTION_DEFINITION);
  assertPositionalCount(parsed, 0, 1, "doctor");
  return {
    kind: "doctor",
    selection: selection(parsed, parsed.positionals[0]),
  };
}

function parseIngest(args: readonly string[]): ParsedCliCommand {
  const parsed = parseOptions(args, REPOSITORY_OPTION_DEFINITION);
  assertPositionalCount(parsed, 1, 2, "ingest");
  const positionalRepo =
    parsed.positionals.length === 2 ? parsed.positionals[0] : undefined;
  const pr = parsed.positionals.at(-1)!;
  if (!/^[1-9][0-9]*$/u.test(pr)) {
    throw usage("ingest PR number must be a positive integer");
  }
  const prNumber = Number(pr);
  if (!Number.isSafeInteger(prNumber)) {
    throw usage("ingest PR number exceeds the safe integer range");
  }
  return {
    kind: "ingest",
    prNumber,
    selection: selection(parsed, positionalRepo),
  };
}

function parseRepositoryOnly(
  kind: "distill" | "reindex" | "review",
  args: readonly string[],
): ParsedCliCommand {
  const parsed = parseOptions(args, REPOSITORY_OPTION_DEFINITION);
  assertPositionalCount(parsed, 0, 1, kind);
  return {
    kind,
    selection: selection(parsed, parsed.positionals[0]),
  };
}

function parseList(args: readonly string[]): ParsedCliCommand {
  const parsed = parseOptions(args, {
    values: ["repo", "workspace", "status"],
  });
  assertPositionalCount(parsed, 0, 1, "list");
  const rawStatus = parsed.values.get("status");
  return {
    kind: "list",
    selection: selection(parsed, parsed.positionals[0]),
    ...(rawStatus === undefined
      ? {}
      : { status: parseSchema(KnowledgeStatusSchema, rawStatus, "status") }),
  };
}

function parseRedistill(args: readonly string[]): ParsedCliCommand {
  const parsed = parseOptions(args, {
    booleans: ["all", "failed", "outdated"],
    values: ["repo", "workspace", "author", "prompt-version"],
  });
  assertPositionalCount(parsed, 0, 1, "redistill");
  const selectors = [
    parsed.booleans.has("all"),
    parsed.values.has("author"),
    parsed.values.has("prompt-version"),
    parsed.booleans.has("failed"),
    parsed.booleans.has("outdated"),
  ].filter(Boolean).length;
  if (selectors !== 1) {
    throw usage(
      "redistill requires exactly one of --all, --author, --prompt-version, --failed, or --outdated",
    );
  }
  let request: CliRedistillRequest;
  if (parsed.booleans.has("all")) {
    request = { selector: "all" };
  } else if (parsed.booleans.has("failed")) {
    request = { selector: "failed" };
  } else if (parsed.booleans.has("outdated")) {
    request = { selector: "outdated" };
  } else if (parsed.values.has("author")) {
    request = {
      author: parseNonEmpty(parsed.values.get("author")!, "author"),
      selector: "author",
    };
  } else {
    request = {
      prompt_version: parseNonEmpty(
        parsed.values.get("prompt-version")!,
        "prompt-version",
      ),
      selector: "prompt-version",
    };
  }
  return {
    kind: "redistill",
    request,
    selection: selection(parsed, parsed.positionals[0]),
  };
}

function parseReconcile(args: readonly string[]): ParsedCliCommand {
  const parsed = parseOptions(args, {
    booleans: ["write-derived-metadata"],
    values: ["repo", "workspace"],
  });
  assertPositionalCount(parsed, 0, 1, "reconcile");
  if (!parsed.booleans.has("write-derived-metadata")) {
    throw usage("reconcile requires --write-derived-metadata");
  }
  return {
    kind: "reconcile",
    selection: selection(parsed, parsed.positionals[0]),
  };
}

function parseExport(args: readonly string[]): ParsedCliCommand {
  const parsed = parseOptions(args, {
    booleans: ["bootstrap"],
    values: ["repo", "workspace"],
  });
  assertPositionalCount(parsed, 0, 1, "export");
  if (!parsed.booleans.has("bootstrap")) {
    throw usage("export requires --bootstrap in M1");
  }
  return {
    kind: "export-bootstrap",
    selection: selection(parsed, parsed.positionals[0]),
  };
}

function parseAdminId(
  kind: "approve" | "reject",
  args: readonly string[],
): ParsedCliCommand {
  const parsed = parseOptions(args, REPOSITORY_OPTION_DEFINITION);
  assertPositionalCount(parsed, 1, 1, kind);
  return {
    id: parseSchema(KnowledgeIdSchema, parsed.positionals[0], "knowledge ID"),
    kind,
    selection: selection(parsed),
  };
}

function parseApproveRevision(args: readonly string[]): ParsedCliCommand {
  const parsed = parseOptions(args, REPOSITORY_OPTION_DEFINITION);
  assertPositionalCount(parsed, 1, 1, "approve-revision");
  return {
    kind: "approve-revision",
    proposalId: parseNonEmpty(parsed.positionals[0]!, "proposal ID"),
    selection: selection(parsed),
  };
}

function parseEdit(args: readonly string[]): ParsedCliCommand {
  const parsed = parseOptions(args, {
    repeated: ["scope"],
    values: ["repo", "workspace", "category", "detail", "rule", "severity"],
  });
  assertPositionalCount(parsed, 1, 1, "edit");
  const patch: Record<string, unknown> = {};
  setParsedPatchValue(
    patch,
    "category",
    parsed.values.get("category"),
    KnowledgeCategorySchema,
  );
  setParsedPatchValue(
    patch,
    "detail",
    parsed.values.get("detail"),
    NonEmptyStringSchema,
  );
  setParsedPatchValue(
    patch,
    "rule",
    parsed.values.get("rule"),
    NonEmptyStringSchema,
  );
  setParsedPatchValue(
    patch,
    "severity",
    parsed.values.get("severity"),
    SeveritySchema,
  );
  const scopes = parsed.repeated.get("scope");
  if (scopes !== undefined) patch.scope = scopes;
  if (Object.keys(patch).length === 0) {
    throw usage("edit requires at least one patch option");
  }
  return {
    id: parseSchema(KnowledgeIdSchema, parsed.positionals[0], "knowledge ID"),
    kind: "edit",
    patch: patch as KnowledgeRevisionPatch,
    selection: selection(parsed),
  };
}

function parseAlwaysReturn(args: readonly string[]): ParsedCliCommand {
  if (args.length === 1 && args[0] === "list")
    return { kind: "always-return-list" };
  if (args.length !== 2 || (args[0] !== "add" && args[0] !== "remove"))
    throw usage("always-return requires list, add <id>, or remove <id>");
  return {
    kind: "always-return-change",
    id: parseSchema(KnowledgeIdSchema, args[1], "knowledge ID"),
    enabled: args[0] === "add",
  };
}

function parseAddActive(args: readonly string[]): ParsedCliCommand {
  const parsed = parseOptions(args, {
    booleans: ["active", "global"],
    repeated: ["scope", "related-id"],
    values: ["repo", "workspace", "category", "detail", "rule", "severity"],
  });
  assertPositionalCount(parsed, 0, 0, "add");
  const global = parsed.booleans.has("global");
  if (global && (parsed.values.has("repo") || parsed.values.has("workspace")))
    throw usage("--global cannot be combined with a repository selector");
  if (!global && !parsed.booleans.has("active")) {
    throw usage("M1 admin add requires --active");
  }
  const required = (name: string): string => {
    const value = parsed.values.get(name);
    if (value === undefined)
      throw usage(`add --${global ? "global" : "active"} requires --${name}`);
    return value;
  };
  return {
    input: {
      category: parseSchema(
        KnowledgeCategorySchema,
        required("category"),
        "category",
      ),
      detail: parseNonEmpty(required("detail"), "detail"),
      ...(parsed.repeated.has("related-id")
        ? {
            related_ids: parsed.repeated
              .get("related-id")!
              .map((id) => parseSchema(KnowledgeIdSchema, id, "related-id")),
          }
        : {}),
      rule: parseNonEmpty(required("rule"), "rule"),
      scope: parsed.repeated.get("scope") ?? [],
      severity: parseSchema(SeveritySchema, required("severity"), "severity"),
    },
    ...(global
      ? { kind: "add-global" as const }
      : { kind: "add-active" as const, selection: selection(parsed) }),
  };
}

const PURGE_SELECTORS = ["session", "before", "source", "project"] as const;

function parseConversations(args: readonly string[]): ParsedCliCommand {
  const [action, ...rest] = args;
  switch (action) {
    case "status": {
      // Output is always JSON; --json is accepted for symmetry with setup.
      const parsed = parseOptions(rest, { booleans: ["json"] });
      assertPositionalCount(parsed, 0, 0, "conversations status");
      return { kind: "conversations-status" };
    }
    case "purge": {
      const parsed = parseOptions(rest, {
        booleans: ["yes", "resume"],
        values: [...PURGE_SELECTORS],
      });
      assertPositionalCount(parsed, 0, 0, "conversations purge");
      const selected = PURGE_SELECTORS.filter((name) =>
        parsed.values.has(name),
      );
      const resume = parsed.booleans.has("resume");
      if (selected.length + (resume ? 1 : 0) !== 1) {
        throw usage(
          "conversations purge requires exactly one of --session, --before, --source, --project, or --resume",
        );
      }
      return {
        criteria: resume
          ? null
          : parsePurgeCriteria(selected[0]!, parsed.values.get(selected[0]!)!),
        kind: "conversations-purge",
        yes: parsed.booleans.has("yes"),
      };
    }
    case "reset-key": {
      const parsed = parseOptions(rest, { booleans: ["yes", "restart"] });
      assertPositionalCount(parsed, 0, 0, "conversations reset-key");
      return {
        kind: "conversations-reset-key",
        restart: parsed.booleans.has("restart"),
        yes: parsed.booleans.has("yes"),
      };
    }
    default:
      throw usage("conversations requires one of status, purge, or reset-key");
  }
}

const IngestSourceSchema = z.union([
  ConversationSourceSchema,
  z.literal("all"),
]);

function parseIngestConversations(args: readonly string[]): ParsedCliCommand {
  // Output is always JSON; --json is accepted for symmetry with setup.
  const parsed = parseOptions(args, {
    booleans: ["dry-run", "json"],
    values: ["source", "since"],
  });
  assertPositionalCount(parsed, 0, 0, "ingest-conversations");
  const source = parsed.values.get("source");
  const since = parsed.values.get("since");
  const selection =
    source === undefined ? undefined : IngestSourceSchema.safeParse(source);
  if (selection?.success === false) {
    throw usage("source must be claude-code, codex, or all");
  }
  return {
    kind: "ingest-conversations",
    request: {
      ...(parsed.booleans.has("dry-run") ? { dryRun: true } : {}),
      ...(selection === undefined ? {} : { source: selection.data }),
      ...(since === undefined
        ? {}
        : { since: parseSchema(IsoDateTimeSchema, since, "since") }),
    },
  };
}

const DistillStoreScopeSchema = z.enum(["repository", "global", "all"]);
/** Upper bound on `--limit`: a guard against a mistyped huge number. */
const MAX_CONVERSATION_JOB_LIMIT = 1_000;

function parseJobLimit(value: string): number {
  const limit = Number(value);
  if (!/^[1-9][0-9]*$/u.test(value) || limit > MAX_CONVERSATION_JOB_LIMIT) {
    throw usage(
      `limit must be an integer between 1 and ${String(MAX_CONVERSATION_JOB_LIMIT)}`,
    );
  }
  return limit;
}

function parseDistillConversations(args: readonly string[]): ParsedCliCommand {
  // Output is always JSON; --json is accepted for symmetry with setup.
  const parsed = parseOptions(args, {
    booleans: ["group-pending", "json", "plan"],
    values: ["store", "repo", "limit"],
  });
  assertPositionalCount(parsed, 0, 0, "distill-conversations");
  const store = parsed.values.get("store");
  const repo = parsed.values.get("repo");
  const limit = parsed.values.get("limit");
  const scope =
    store === undefined
      ? undefined
      : parseSchema(DistillStoreScopeSchema, store, "store");
  if (repo !== undefined && scope !== undefined && scope !== "repository") {
    throw usage(
      "--repo selects a repository store; omit --store or use --store repository",
    );
  }
  const groupPending = parsed.booleans.has("group-pending");
  if (groupPending && (repo !== undefined || (scope ?? "all") !== "all")) {
    throw usage(
      "--group-pending joins clusters of every store; omit --repo and --store",
    );
  }
  return {
    kind: "distill-conversations",
    request: {
      ...(groupPending ? { groupPending } : {}),
      limit:
        limit === undefined
          ? DEFAULT_CONVERSATION_JOB_LIMIT
          : parseJobLimit(limit),
      plan: parsed.booleans.has("plan"),
      ...(repo === undefined ? {} : { repo: parseRepositoryName(repo) }),
      scope: scope ?? (repo === undefined ? "all" : "repository"),
    },
  };
}

function parsePurgeCriteria(
  selector: (typeof PURGE_SELECTORS)[number],
  value: string,
): PurgeCriteria {
  switch (selector) {
    case "session":
      return { session_id: parseNonEmpty(value, "session") };
    case "before": {
      const before = parseSchema(IsoDateTimeSchema, value, "before");
      // Exactly the bounds the store accepts, so a bad one is a usage error.
      if (purgeBoundMilliseconds(before, "up") === null) {
        throw usage("before must fall in the years 1970-9999 (UTC)");
      }
      return { before };
    }
    case "source":
      return { source: parseSchema(ConversationSourceSchema, value, "source") };
    case "project":
      if (value.startsWith("/")) {
        return {
          project_path_prefix: parseSchema(
            ProjectPathSchema,
            value,
            "project path",
          ),
        };
      }
      try {
        return { name_with_owner: parseRepositoryName(value) };
      } catch (error) {
        throw usage(
          "project must be an owner/name repository or an absolute path",
          error,
        );
      }
  }
}

interface CollectedOptions {
  readonly booleans: Set<string>;
  readonly repeated: Map<string, string[]>;
  readonly values: Map<string, string>;
}

function parseOptions(
  args: readonly string[],
  definition: OptionDefinition,
): ParsedOptions {
  const parsed: CollectedOptions = {
    booleans: new Set(),
    repeated: new Map(),
    values: new Map(),
  };
  const positionals: string[] = [];
  let positionalOnly = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === "--") {
      positionalOnly = true;
    } else if (positionalOnly || !token.startsWith("--")) {
      assertPositionalToken(token, positionalOnly);
      positionals.push(token);
    } else {
      index += collectOption(args, index, definition, parsed);
    }
  }
  return { ...parsed, positionals };
}

function assertPositionalToken(token: string, positionalOnly: boolean): void {
  if (token.startsWith("-") && !positionalOnly) {
    throw usage(`unsupported short option ${token}`);
  }
}

/** Returns the number of additional tokens consumed by this option. */
function collectOption(
  args: readonly string[],
  index: number,
  definition: OptionDefinition,
  parsed: CollectedOptions,
): number {
  const token = args[index]!;
  const equal = token.indexOf("=");
  const name = token.slice(2, equal < 0 ? undefined : equal);
  if (name.length === 0) throw usage("empty option name");
  if (definition.booleans?.includes(name)) {
    if (equal >= 0) throw usage(`--${name} does not accept a value`);
    if (parsed.booleans.has(name)) throw usage(`--${name} was repeated`);
    parsed.booleans.add(name);
    return 0;
  }
  const repeated = definition.repeated?.includes(name) === true;
  if (!repeated && !definition.values?.includes(name)) {
    throw usage(`unknown option --${name}`);
  }
  const value =
    equal >= 0
      ? token.slice(equal + 1)
      : requireOptionValue(args, index + 1, name);
  if (value.length === 0) throw usage(`--${name} requires a value`);
  collectOptionValue(parsed, name, value, repeated);
  return equal >= 0 ? 0 : 1;
}

function collectOptionValue(
  parsed: CollectedOptions,
  name: string,
  value: string,
  repeated: boolean,
): void {
  if (repeated) {
    const existing = parsed.repeated.get(name) ?? [];
    existing.push(value);
    parsed.repeated.set(name, existing);
    return;
  }
  if (parsed.values.has(name)) throw usage(`--${name} was repeated`);
  parsed.values.set(name, value);
}

function requireOptionValue(
  args: readonly string[],
  index: number,
  name: string,
): string {
  const value = args[index];
  if (value === undefined || value.startsWith("--")) {
    throw usage(`--${name} requires a value`);
  }
  return value;
}

function selection(
  parsed: Pick<ParsedOptions, "values">,
  positionalRepo?: string,
): CliRepositorySelection {
  const optionRepo = parsed.values.get("repo");
  const workspace = parsed.values.get("workspace");
  if (positionalRepo !== undefined && optionRepo !== undefined) {
    throw usage(
      "repository must not be supplied both positionally and by --repo",
    );
  }
  if ((positionalRepo !== undefined || optionRepo !== undefined) && workspace) {
    throw usage("--workspace cannot be combined with a repository selector");
  }
  const repo = positionalRepo ?? optionRepo;
  return {
    ...(repo === undefined ? {} : { repo: parseCliRepository(repo) }),
    ...(workspace === undefined
      ? {}
      : { workspacePath: parseNonEmpty(workspace, "workspace") }),
  };
}

function parseCliRepository(value: string): string {
  try {
    return parseRepositoryName(value);
  } catch (error) {
    throw usage("repository must use strict owner/name form", error);
  }
}

function assertPositionalCount(
  parsed: ParsedOptions,
  minimum: number,
  maximum: number,
  command: string,
): void {
  if (
    parsed.positionals.length < minimum ||
    parsed.positionals.length > maximum
  ) {
    const expectation =
      minimum === maximum
        ? String(minimum)
        : `${String(minimum)}-${String(maximum)}`;
    throw usage(`${command} expects ${expectation} positional argument(s)`);
  }
}

function parseNonEmpty(value: string, field: string): string {
  return parseSchema(NonEmptyStringSchema, value, field);
}

function parseSchema<T>(
  schema: {
    safeParse(value: unknown): { data?: T; error?: Error; success: boolean };
  },
  value: unknown,
  field: string,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw usage(`${field} is invalid`, parsed.error);
  }
  return parsed.data as T;
}

function setParsedPatchValue<T>(
  patch: Record<string, unknown>,
  name: string,
  value: string | undefined,
  schema: {
    safeParse(value: unknown): { data?: T; error?: Error; success: boolean };
  },
): void {
  if (value !== undefined) patch[name] = parseSchema(schema, value, name);
}

function usage(message: string, cause?: unknown): RepoKnowledgeCliError {
  return new RepoKnowledgeCliError(
    "CLI_ARGUMENT_INVALID",
    message,
    REPO_KNOWLEDGE_CLI_EXIT.usage,
    cause === undefined ? undefined : { cause },
  );
}

function unavailable(message: string): RepoKnowledgeCliError {
  return new RepoKnowledgeCliError(
    "CLI_COMMAND_UNAVAILABLE",
    message,
    REPO_KNOWLEDGE_CLI_EXIT.usage,
  );
}
