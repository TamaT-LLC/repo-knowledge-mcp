import { stat, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { performance } from "node:perf_hooks";

import { compareCodeUnits } from "./canonical.js";
import { isDirectory } from "./durable-fs.js";
import {
  CheckpointsFileSchema,
  McpIngestStateSchema,
  RouteCacheFileSchema,
  emptyCarry,
  emptyCheckpoints,
  emptySourceTotals,
  type CheckpointsFile,
  type FileCarry,
  type FileCheckpoint,
  type RouteCacheFile,
  type SourceTotals,
} from "./conversation-checkpoint-store.js";
import {
  loadConversationDistillationConfig,
  type ConversationDistillationConfig,
} from "./conversation-config.js";
import {
  ConversationStoreError,
  type ConversationKey,
} from "./conversation-key.js";
import {
  computeConversationDetectorVersion,
  createConversationDetector,
  type CandidateEnvironment,
  type ConversationDetector,
  type CorrectionSignal,
  type NormalizedUtterance,
} from "./conversation-normalizer.js";
import {
  ConversationProjectResolver,
  createConversationGitReader,
  type ConversationGitReader,
  type ResolvedConversationProject,
} from "./conversation-project-resolver.js";
import type { ConversationSource } from "./conversation-records.js";
import type { ConversationRedactionOptions } from "./conversation-redaction.js";
import { claudeCodeSourceAdapter } from "./conversation-source-claude-code.js";
import { codexSourceAdapter } from "./conversation-source-codex.js";
import {
  HEAD_BYTES,
  digestHead,
  readHead,
  type ConversationSourceAdapter,
  type RawConversationEvent,
  type SourceFile,
  type SourceLine,
} from "./conversation-source.js";
import {
  ConversationStore,
  localAccountNames,
  maskToFixpoint,
  projectHmacKey,
  storedTextDigest,
  retentionCutoff,
  type ConversationIngestSession,
  type ProjectUpdate,
  type SupersededPair,
  type UtteranceDraft,
} from "./conversation-store.js";
import { computeByteSha256 } from "./knowledge-document.js";
import { FileLockTimeoutError } from "./posix-file-lock.js";
import type { ResolvedRepository } from "./repository-registry.js";
import {
  deduplicateUtterances,
  type DedupeCandidate,
} from "./conversation-dedupe.js";
import {
  carryAfterEvent,
  carryAfterTurn,
  carryIntoTurn,
  pseudoSessionWith,
  turnOutcome,
  type TurnOutcome,
  type UserTurnEvent,
} from "./conversation-turn.js";

/** MCP may start an ingest at most this often, `dry_run` included (Q-014). */
const MCP_INGEST_INTERVAL_MS = 15 * 60_000;
/** An MCP ingest stops here; the next one continues from the checkpoint. */
const MCP_INGEST_DEADLINE_MS = 60_000;
/** An MCP ingest gives up waiting for `.lock` after this long. */
const MCP_INGEST_LOCK_TIMEOUT_MS = 5_000;
/** How a store skip reason is counted, next to the rule IDs. */
const SKIP_REASONS = {
  duplicate: "X-DUP",
  excluded_project: "excluded_project",
  expired: "expired",
  invalid: "invalid",
  purged: "purged",
} as const;

/** Lines between deadline checks. */
const DEADLINE_CHECK_LINES = 512;

export type IngestSourceSelection = ConversationSource | "all";

export interface ConversationIngestRequest {
  readonly dryRun?: boolean;
  readonly since?: string;
  readonly source?: IngestSourceSelection;
}

/** Counts only: never text, context, paths, or project or repository names. */
export interface ConversationIngestCounts {
  readonly by_source: Readonly<Record<ConversationSource, number>>;
  readonly excluded_by_reason: Readonly<Record<string, number>>;
  readonly files_read: number;
  readonly lines_read: number;
  readonly stored: number;
}

export type ConversationIngestResult =
  | {
      readonly counts: ConversationIngestCounts;
      readonly dry_run: boolean;
      readonly state: "completed";
      /** True when the deadline stopped the run; the rest is read next time. */
      readonly truncated: boolean;
    }
  | { readonly missing_settings: readonly string[]; readonly state: "disabled" }
  | { readonly retry_after: string; readonly state: "rate_limited" }
  | { readonly state: "reset_pending" };

export interface ConversationIngestServiceOptions {
  /**
   * Local account names masked whole in Claude Code directory names.
   * Defaults to the OS user running the process.
   */
  readonly accountNames?: readonly string[];
  /** Defaults to Claude Code and Codex; tests substitute spies. */
  readonly adapters?: readonly ConversationSourceAdapter[];
  readonly clock?: () => Date;
  readonly git?: ConversationGitReader;
  /** Monotonic milliseconds for the deadline. */
  readonly now?: () => number;
  /** Registered repositories, read without the registry lock. */
  readonly repositories: () => Promise<readonly ResolvedRepository[]>;
  readonly storageRoot: string;
  /** `$TMPDIR`, for `X-SELF`. */
  readonly tmpDirectory?: string;
  readonly userHome?: string;
  /** `config.json`'s `workspaceMappings`. */
  readonly workspaceMappings: () => Promise<Readonly<Record<string, string>>>;
}

/**
 * `ingest-conversations` and the MCP `ingest_conversations` (design: 1-5):
 * reads the enabled sources incrementally, applies the noise, human and
 * signal rules, resolves projects locally, and stores what carries a
 * correction signal. Nothing here uses the network or an LLM.
 */
export class ConversationIngestService {
  readonly #options: ConversationIngestServiceOptions;
  readonly #accountNames: readonly string[];
  readonly #adapters: readonly ConversationSourceAdapter[];
  readonly #clock: () => Date;
  readonly #now: () => number;

  constructor(options: ConversationIngestServiceOptions) {
    this.#options = options;
    this.#accountNames = options.accountNames ?? localAccountNames();
    this.#adapters = options.adapters ?? [
      claudeCodeSourceAdapter,
      codexSourceAdapter,
    ];
    this.#clock = options.clock ?? (() => new Date());
    this.#now = options.now ?? (() => performance.now());
  }

  /** The CLI: no interval floor and no deadline. */
  async ingest(
    request: ConversationIngestRequest = {},
  ): Promise<ConversationIngestResult> {
    const dryRun = request.dryRun === true;
    const enabled = await this.#enabledConfig(!dryRun);
    if ("state" in enabled) return enabled;
    const store = new ConversationStore(this.#options.storageRoot, {
      accountNames: this.#accountNames,
      clock: this.#clock,
    });
    const run = (session: ConversationIngestSession) =>
      this.#run(session, enabled.config, {
        deadline: null,
        dryRun,
        since: request.since ?? null,
        sources: request.source ?? "all",
      });
    if (dryRun) {
      if ((await store.readResetPending()) !== null) {
        return { state: "reset_pending" };
      }
      return run(store.readOnlyIngestSession());
    }
    return withResetPendingAsState(() => store.withIngestLock(run));
  }

  /**
   * MCP: configured sources only, counts only, at most once per 15 minutes
   * (checked and recorded under `.lock`, so concurrent sessions cannot both
   * pass), at most 5 s waiting for the lock and 60 s of reading.
   */
  async ingestFromMcp(request: {
    readonly dryRun?: boolean;
  }): Promise<ConversationIngestResult> {
    const dryRun = request.dryRun === true;
    // Like the CLI, a dry run leaves the config's permissions alone.
    const enabled = await this.#enabledConfig(!dryRun);
    if ("state" in enabled) return enabled;
    const store = new ConversationStore(this.#options.storageRoot, {
      accountNames: this.#accountNames,
      clock: this.#clock,
    });
    try {
      return await withResetPendingAsState(() =>
        store.withIngestLock(
          async (session) => {
            const now = this.#clock();
            const last = await session.readState(
              "mcpIngestState",
              McpIngestStateSchema,
            );
            const lastRun = last === null ? null : Date.parse(last.last_run_at);
            // A run recorded in the future (a clock set ahead, then fixed)
            // holds nothing back; this run records the corrected time.
            const next =
              lastRun === null || lastRun > now.getTime()
                ? 0
                : lastRun + MCP_INGEST_INTERVAL_MS;
            if (now.getTime() < next) {
              return {
                retry_after: new Date(next).toISOString(),
                state: "rate_limited",
              } as const;
            }
            await session.writeState("mcpIngestState", {
              last_run_at: now.toISOString(),
              schema_version: 1,
            });
            return this.#run(
              dryRun ? store.readOnlyIngestSession() : session,
              enabled.config,
              {
                deadline: this.#now() + MCP_INGEST_DEADLINE_MS,
                dryRun,
                since: null,
                sources: "all",
              },
            );
          },
          { lockTimeoutMs: MCP_INGEST_LOCK_TIMEOUT_MS },
        ),
      );
    } catch (error) {
      if (!(error instanceof FileLockTimeoutError)) throw error;
      return {
        retry_after: new Date(
          this.#clock().getTime() + MCP_INGEST_DEADLINE_MS,
        ).toISOString(),
        state: "rate_limited",
      };
    }
  }

  /**
   * The config when at least one source is on; otherwise `disabled`, before
   * any source file is listed or opened (M4-AC-001).
   */
  async #enabledConfig(
    tightenPermissions: boolean,
  ): Promise<
    | { readonly config: ConversationDistillationConfig }
    | Extract<ConversationIngestResult, { readonly state: "disabled" }>
  > {
    const loaded = await loadConversationDistillationConfig(
      this.#options.storageRoot,
      { tightenPermissions },
    );
    const { config } = loaded;
    const missing = [
      ...(loaded.present ? [] : ["conversation-distillation.json"]),
      ...(config.enabled ? [] : ["enabled"]),
      ...(config.sources.claudeCode.enabled || config.sources.codex.enabled
        ? []
        : ["sources.claudeCode.enabled", "sources.codex.enabled"]),
    ];
    return missing.length === 0
      ? { config }
      : { missing_settings: missing, state: "disabled" };
  }

  async #run(
    session: ConversationIngestSession,
    config: ConversationDistillationConfig,
    options: RunOptions,
  ): Promise<ConversationIngestResult> {
    const checkpoints =
      (await session.readState("checkpoints", CheckpointsFileSchema)) ??
      emptyCheckpoints();
    const key = await session.key();
    const resolver = new ConversationProjectResolver({
      cache: await session.readState("routeCache", RouteCacheFileSchema),
      clock: this.#clock,
      git: this.#options.git ?? createConversationGitReader(),
      repositories: await this.#options.repositories(),
      workspaceMappings: await this.#options.workspaceMappings(),
    });
    const held = await this.#reresolvePending(
      session,
      resolver,
      key,
      config,
      options,
    );
    const masking: ConversationRedactionOptions = {
      accountNames: this.#accountNames,
      redactTerms: config.redactTerms,
    };
    const reader = new IngestReader({
      checkpoints,
      config,
      detector: createConversationDetector(config, masking),
      environment: new EnvironmentCache(this.#options.tmpDirectory ?? tmpdir()),
      key,
      masking,
      now: this.#now,
      options,
    });
    await this.#readSources(reader, config, options);
    // One instant for dedupe and the store, so a copy cannot expire
    // between the two and cost a kept copy its place.
    const now = this.#clock();
    const deduplicated = deduplicateUtterances({
      candidates: reader.candidates,
      cutoff: retentionCutoff(config, now),
      messageKeys: reader.messageKeys,
      records: await session.readRecords(),
    });
    for (const duplicate of deduplicated.duplicates) {
      reader.countSkipped(duplicate, SKIP_REASONS.duplicate);
    }
    const detectorVersion = computeConversationDetectorVersion(
      key.bytes,
      config,
    );
    const drafts: UtteranceDraft[] = [];
    for (const { candidate } of deduplicated.kept) {
      drafts.push(
        toDraft(
          candidate,
          await resolver.resolve(candidate.cwd),
          detectorVersion,
        ),
      );
    }
    // Held cwds stay pending even when a new turn resolved them just now:
    // their stored utterances are still to be relabelled.
    resolver.restoreEntries(held);
    // Before the save: stored records hold only path HMACs, so a cwd left
    // out of the cache by a stopped run could never be re-resolved.
    await session.writeState("routeCache", resolver.cache);
    const { outcomes } = await session.saveUtterances(drafts, config, now);
    deduplicated.kept.forEach(({ candidate }, index) => {
      const outcome = outcomes[index]!;
      if ("skipped" in outcome) {
        reader.countSkipped(candidate, SKIP_REASONS[outcome.skipped]);
      } else {
        reader.countStored(candidate);
      }
    });
    await session.saveSuperseded([
      ...deduplicated.repairs,
      ...supersededPairs(deduplicated.kept, outcomes),
    ]);
    await session.writeState(
      "checkpoints",
      reader.finish(this.#clock().toISOString(), config),
    );
    return {
      counts: reader.counts(),
      dry_run: options.dryRun,
      state: "completed",
      truncated: reader.truncated,
    };
  }

  /** Reads every enabled and requested source until the reader stops. */
  async #readSources(
    reader: IngestReader,
    config: ConversationDistillationConfig,
    options: RunOptions,
  ): Promise<void> {
    const userHome = this.#options.userHome ?? homedir();
    for (const adapter of this.#adapters) {
      const settings =
        adapter.source === "claude-code"
          ? config.sources.claudeCode
          : config.sources.codex;
      if (
        !settings.enabled ||
        (options.sources !== "all" && options.sources !== adapter.source)
      ) {
        continue;
      }
      const home = expandHome(settings.home, userHome);
      // A home that is missing or unreadable lists nothing, and a directory
      // under it that cannot be read lists nothing of its own: neither is a
      // complete listing, so the checkpoints are kept for when it is back.
      let complete = await isDirectory(home);
      const files = adapter.listFiles(home, userHome, () => {
        complete = false;
      });
      for await (const file of files) {
        await reader.readFile(adapter, file);
        if (reader.truncated) return;
      }
      if (complete) reader.listedAll(adapter.source);
    }
  }

  /**
   * `unresolved` and `unregistered` cwds are resolved again each run; the
   * utterances already stored for one that now resolves take its new kind,
   * or are dropped when `excludeProjects` names the repository it became.
   * Stored records know a cwd only by its case-folded prefix HMACs, so cwds
   * that differ only in case and do not resolve alike are left pending:
   * relabelling one would relabel (or drop) the other's utterances too.
   * At the deadline the rest are left pending for the next run, with any
   * group not looked at in full. Returns the held cwds' pending entries,
   * to be put back before the cache is saved.
   */
  async #reresolvePending(
    session: ConversationIngestSession,
    resolver: ConversationProjectResolver,
    key: ConversationKey,
    config: ConversationDistillationConfig,
    options: RunOptions,
  ): Promise<RouteCacheFile["entries"]> {
    const attempts: PendingCwd[] = [];
    for (const cwd of resolver.pendingCwds()) {
      // `reresolve` replaces the entry, so this one stays as it was.
      const previous = resolver.cache.entries[cwd]!;
      const resolved = pastDeadline(options, this.#now)
        ? null
        : await resolver.reresolve(cwd);
      const projectKey = projectKeyOf(cwd, key);
      if (projectKey !== null) {
        attempts.push({ cwd, previous, projectKey, resolved });
      }
    }
    const { held, updates } = planProjectUpdates(attempts);
    resolver.restoreEntries(held);
    await session.updateProjects(updates, config.excludeProjects);
    return held;
  }
}

/** A cwd that was pending, and what it resolves to now. */
export interface PendingCwd {
  readonly cwd: string;
  readonly previous: RouteCacheFile["entries"][string];
  /** The key that stored records know the cwd by. */
  readonly projectKey: string;
  /** Null when the deadline came first. */
  readonly resolved: ResolvedConversationProject | null;
}

/**
 * Which projects take a new kind, and which cwds stay pending because the
 * cwds that share a key do not all resolve alike.
 */
export function planProjectUpdates(attempts: readonly PendingCwd[]): {
  readonly held: RouteCacheFile["entries"];
  readonly updates: ReadonlyMap<string, ProjectUpdate>;
} {
  const held: RouteCacheFile["entries"] = {};
  const updates = new Map<string, ProjectUpdate>();
  const groups = Map.groupBy(attempts, (attempt) => attempt.projectKey);
  for (const [projectKey, group] of groups) {
    const { previous, resolved } = group[0]!;
    if (
      resolved === null ||
      !group.every(
        (member) =>
          member.resolved !== null &&
          sameProject(member.previous, previous) &&
          sameProject(member.resolved, resolved),
      )
    ) {
      for (const member of group) held[member.cwd] = member.previous;
      continue;
    }
    if (sameProject(resolved, previous)) continue;
    updates.set(projectKey, {
      ...resolved,
      from: {
        kind: previous.kind,
        name_with_owner: previous.name_with_owner,
      },
    });
  }
  return { held, updates };
}

type SavedOutcomes = Awaited<
  ReturnType<ConversationIngestSession["saveUtterances"]>
>["outcomes"];

/** Links each stored utterance to the stored copies it replaces. */
export function supersededPairs(
  kept: readonly { readonly supersedes: readonly string[] }[],
  outcomes: SavedOutcomes,
): readonly SupersededPair[] {
  return kept.flatMap(({ supersedes }, index) => {
    const outcome = outcomes[index]!;
    return "skipped" in outcome
      ? []
      : supersedes.map((replaced) => ({
          superseded_by: outcome.saved,
          utterance_id: replaced,
        }));
  });
}

function pastDeadline(options: RunOptions, now: () => number): boolean {
  return options.deadline !== null && now() >= options.deadline;
}

function sameProject(
  left: Pick<ResolvedConversationProject, "kind" | "name_with_owner">,
  right: Pick<ResolvedConversationProject, "kind" | "name_with_owner">,
): boolean {
  return (
    left.kind === right.kind && left.name_with_owner === right.name_with_owner
  );
}

interface RunOptions {
  /** Monotonic deadline, or null for none (the CLI). */
  readonly deadline: number | null;
  readonly dryRun: boolean;
  readonly since: string | null;
  readonly sources: IngestSourceSelection;
}

/** One utterance that passed the rules and carries a signal. */
interface Candidate extends DedupeCandidate {
  readonly accepted: Extract<NormalizedUtterance, { kind: "accepted" }>;
  readonly cwd: string | null;
  readonly session_kind: "pseudo" | "real";
  readonly source_message_id: string | null;
  readonly timestamp: string;
}

/** Counts of one run, by source. */
export class IngestTally {
  readonly #run: Record<ConversationSource, SourceTotals> = {
    "claude-code": emptySourceTotals(),
    codex: emptySourceTotals(),
  };

  countFile(source: ConversationSource, lines: number): void {
    this.#run[source].files_read += 1;
    this.#run[source].lines_read += lines;
  }

  countExcluded(source: ConversationSource, reason: string): void {
    this.#increment(source, "excluded_by_reason", reason);
  }

  countTurn(source: ConversationSource, outcome: TurnOutcome): void {
    this.#run[source].utterances += 1;
    if (outcome.kind === "excluded") {
      this.countExcluded(source, outcome.reason);
      return;
    }
    this.#increment(source, "by_confidence", outcome.accepted.human_confidence);
    if (outcome.kind === "no_signal") this.#run[source].no_signal += 1;
    if (outcome.kind === "before_since") {
      this.countExcluded(source, "before_since");
    }
  }

  countStored(
    source: ConversationSource,
    signals: readonly CorrectionSignal[],
  ): void {
    this.#run[source].stored += 1;
    for (const signal of signals) this.#increment(source, "by_signal", signal);
  }

  counts(): ConversationIngestCounts {
    const { "claude-code": claudeCode, codex } = this.#run;
    const both = sumTotals(claudeCode, codex);
    return {
      by_source: { "claude-code": claudeCode.stored, codex: codex.stored },
      excluded_by_reason: both.excluded_by_reason,
      files_read: both.files_read,
      lines_read: both.lines_read,
      stored: both.stored,
    };
  }

  /** The cumulative totals with this run's counts added. */
  addedTo(totals: CheckpointsFile["totals"]): CheckpointsFile["totals"] {
    return {
      "claude-code": sumTotals(totals["claude-code"], this.#run["claude-code"]),
      codex: sumTotals(totals.codex, this.#run.codex),
    };
  }

  #increment(
    source: ConversationSource,
    field: "by_confidence" | "by_signal" | "excluded_by_reason",
    name: string,
  ): void {
    const counts = this.#run[source][field];
    counts[name] = (counts[name] ?? 0) + 1;
  }
}

/** The per-file walk: carries session state, counts, and candidates. */
class IngestReader {
  truncated = false;
  readonly #candidates: Candidate[] = [];
  /** Paths listed this run, and sources whose listing ran to the end. */
  readonly #listed = new Set<string>();
  readonly #complete = new Set<ConversationSource>();
  readonly #checkpoints: CheckpointsFile;
  readonly #config: ConversationDistillationConfig;
  readonly #detector: ConversationDetector;
  readonly #environment: EnvironmentCache;
  readonly #key: ConversationKey;
  readonly #masking: ConversationRedactionOptions;
  readonly #messageKeys: Set<string>;
  readonly #projectKeys = new Map<string, string | null>();
  readonly #now: () => number;
  readonly #options: RunOptions;
  readonly #since: number | null;
  readonly #tally = new IngestTally();

  constructor(input: {
    readonly checkpoints: CheckpointsFile;
    readonly config: ConversationDistillationConfig;
    readonly detector: ConversationDetector;
    readonly environment: EnvironmentCache;
    readonly key: ConversationKey;
    readonly masking: ConversationRedactionOptions;
    readonly now: () => number;
    readonly options: RunOptions;
  }) {
    this.#checkpoints = structuredClone(input.checkpoints);
    this.#config = input.config;
    this.#detector = input.detector;
    this.#environment = input.environment;
    this.#key = input.key;
    this.#masking = input.masking;
    this.#messageKeys = new Set(this.#checkpoints.message_keys);
    this.#now = input.now;
    this.#options = input.options;
    this.#since =
      input.options.since === null ? null : Date.parse(input.options.since);
  }

  /** Reads one file from its checkpoint; sets `truncated` at the deadline. */
  async readFile(
    adapter: ConversationSourceAdapter,
    file: SourceFile,
  ): Promise<void> {
    this.#listed.add(file.path);
    let status: Awaited<ReturnType<typeof stat>>;
    try {
      status = await stat(file.realPath);
    } catch {
      return;
    }
    const previous = this.#checkpoints.files[file.path];
    const resumeAt = await resumeOffset(previous, file, status);
    if (resumeAt === "unchanged") return;
    // The head as it was before reading, to check the head digest against.
    const headBefore = await readHead(file, HEAD_BYTES).catch(() => null);
    const read = await this.#readLines(
      adapter,
      file,
      previous === undefined ||
        resumeAt === 0 ||
        isHeadRewritten(previous, headBefore)
        ? newCheckpoint(file, status)
        : previous,
    );
    if (read.lines === 0 && read.end === "unreadable") return;
    if (read.lines > 0) this.#tally.countFile(file.source, read.lines);
    const { checkpoint } = read;
    const headLength = Math.min(HEAD_BYTES, checkpoint.offset);
    this.#checkpoints.files[file.path] = {
      ...checkpoint,
      head_digest:
        headLength === 0 ? "" : await headDigest(file, headLength, headBefore),
      head_length: headLength,
      mtime_ms: status.mtimeMs,
      // A file read part way is never "unchanged": its size is recorded as
      // the offset reached, so the next run resumes there.
      size: read.end === "complete" ? status.size : checkpoint.offset,
    };
    if (this.#pastDeadline()) this.truncated = true;
  }

  /** Reads lines from a checkpoint on and returns the one it reached. */
  async #readLines(
    adapter: ConversationSourceAdapter,
    file: SourceFile,
    from: FileCheckpoint,
  ): Promise<LinesRead> {
    const checkpoint = { ...from };
    const source = adapter.read(file, from.offset)[Symbol.asyncIterator]();
    let lines = 0;
    try {
      for (;;) {
        let next: IteratorResult<SourceLine>;
        try {
          next = await source.next();
        } catch {
          // Gone, unreadable, or swapped for a link since it was listed:
          // skip it and keep what was read, so one file cannot stop every
          // run. Only reading is guarded: a rule failing is a defect.
          this.#tally.countExcluded(file.source, "unreadable_file");
          return { checkpoint, end: "unreadable", lines };
        }
        if (next.done === true) return { checkpoint, end: "complete", lines };
        const line = next.value;
        lines += 1;
        checkpoint.lines += 1;
        if (line.status === "unknown") checkpoint.unknown_lines += 1;
        if (line.status === "oversized") checkpoint.oversized_lines += 1;
        for (const event of line.events) {
          // Only a user turn awaits (its cwd's realpath): no promise per
          // tool result or assistant line.
          checkpoint.carry =
            event.type === "user"
              ? await this.#user(event, file, checkpoint.carry)
              : this.#event(event, file, checkpoint.carry);
        }
        checkpoint.offset = line.end;
        if (lines % DEADLINE_CHECK_LINES === 0 && this.#pastDeadline()) {
          this.truncated = true;
          return { checkpoint, end: "deadline", lines };
        }
      }
    } finally {
      await source.return?.();
    }
  }

  #pastDeadline(): boolean {
    return pastDeadline(this.#options, this.#now);
  }

  #event(
    event: Exclude<RawConversationEvent, UserTurnEvent>,
    file: SourceFile,
    carry: FileCarry,
  ): FileCarry {
    // Rejection is kept in the carry before the result is dropped.
    if (event.type === "tool_result") {
      this.#tally.countExcluded(file.source, "X-TOOL-RESULT");
    }
    return carryAfterEvent(carry, event, this.#config.assistantContext.enabled);
  }

  /** Counts one user turn and keeps it when it is a candidate. */
  async #user(
    event: UserTurnEvent,
    file: SourceFile,
    before: FileCarry,
  ): Promise<FileCarry> {
    // Codex history carries no cwd. A session may use several cwds, so a
    // missing or unread transcript cannot establish that the turn is safe.
    if (
      file.source === "codex" &&
      file.origin === "history" &&
      event.cwd === null &&
      this.#config.excludeProjects.length > 0
    ) {
      this.#tally.countTurn(file.source, {
        kind: "excluded",
        reason: "project_unknown",
      });
      return before;
    }
    const carry = carryIntoTurn(before, event, file.origin);
    // History mixes projects line by line: a line names its own cwd or
    // none. A transcript is one session, whose cwd a line may omit.
    const cwd = file.origin === "history" ? event.cwd : carry.cwd;
    const time = Date.parse(event.timestamp);
    const session = this.#session(event, file, carry, cwd);
    const normalized = await this.#normalize(event, file, carry, cwd);
    const outcome = turnOutcome(normalized, time, this.#since);
    this.#tally.countTurn(file.source, outcome);
    if (outcome.kind === "candidate") {
      this.#candidates.push({
        accepted: outcome.accepted,
        cwd,
        digest: storedTextDigest(outcome.accepted.text, this.#masking),
        message_key:
          event.message_id === null
            ? null
            : this.#key.sessionKey(`message:${file.source}`, event.message_id),
        origin: file.origin,
        project: this.#projectKey(cwd),
        session_id: session.id,
        session_kind: session.kind,
        source: file.source,
        source_message_id: event.message_id,
        source_session: session.fromSource,
        time,
        timestamp: event.timestamp,
      });
    }
    return carryAfterTurn(carry, normalized);
  }

  /** Applies the detector to a turn as its file and carry present it. */
  async #normalize(
    event: UserTurnEvent,
    file: SourceFile,
    carry: FileCarry,
    cwd: string | null,
  ): Promise<NormalizedUtterance> {
    const entrypoint = event.fields.entrypoint ?? carry.entrypoint;
    return this.#detector.normalize(
      {
        agentStart: file.origin === "transcript" ? carry.agent_start : null,
        context: carry.context,
        fields: {
          ...event.fields,
          ...(entrypoint === null ? {} : { entrypoint }),
        },
        origin: file.origin,
        pending: carry.pending as CorrectionSignal[],
        secondsSinceAssistant:
          carry.last_assistant_at === null
            ? null
            : (Date.parse(event.timestamp) -
                Date.parse(carry.last_assistant_at)) /
              1_000,
        source: file.source,
        text: event.text,
      },
      await this.#environment.describe(cwd),
    );
  }

  /**
   * The session an utterance belongs to. History rows without a session ID
   * get a pseudo session per project, split at two idle hours; the last one
   * per project is checkpointed, so split runs split the same way.
   */
  #session(
    event: UserTurnEvent,
    file: SourceFile,
    carry: FileCarry,
    cwd: string | null,
  ): {
    readonly fromSource: boolean;
    readonly id: string;
    readonly kind: "pseudo" | "real";
  } {
    const real = event.session_id ?? carry.session_id;
    if (real !== null) return { fromSource: true, id: real, kind: "real" };
    if (file.origin === "transcript") {
      // A transcript is one session; its file name stands in for the ID.
      return {
        fromSource: false,
        id: basename(file.path, ".jsonl"),
        kind: "real",
      };
    }
    let project = "none";
    if (cwd !== null) {
      try {
        project = this.#key.projectKey(cwd);
      } catch {
        // A relative cwd shares the no-project bucket.
      }
    }
    const bucket = `${file.source}:${project}`;
    const session = pseudoSessionWith(
      this.#checkpoints.pseudo_sessions[bucket],
      project,
      event.timestamp,
    );
    this.#checkpoints.pseudo_sessions[bucket] = session;
    return { fromSource: false, id: session.session_id, kind: "pseudo" };
  }

  get candidates(): readonly Candidate[] {
    return this.#candidates;
  }

  get messageKeys(): ReadonlySet<string> {
    return this.#messageKeys;
  }

  /** Path HMACs are costly and a run sees few cwds: one per cwd. */
  #projectKey(cwd: string | null): string | null {
    if (cwd === null) return null;
    let projectKey = this.#projectKeys.get(cwd);
    if (projectKey === undefined) {
      projectKey = projectKeyOf(cwd, this.#key);
      this.#projectKeys.set(cwd, projectKey);
    }
    return projectKey;
  }

  countSkipped(candidate: Candidate, reason: string): void {
    this.#tally.countExcluded(candidate.source, reason);
  }

  /** A stored transcript message is never stored again (rule 1). */
  countStored(candidate: Candidate): void {
    if (candidate.message_key !== null) {
      this.#messageKeys.add(candidate.message_key);
    }
    this.#tally.countStored(candidate.source, candidate.accepted.signals);
  }

  counts(): ConversationIngestCounts {
    return this.#tally.counts();
  }

  listedAll(source: ConversationSource): void {
    this.#complete.add(source);
  }

  /**
   * The checkpoints to write: masked carried context, summed totals, and
   * no entry for a log that a complete listing no longer finds.
   */
  finish(now: string, config: ConversationDistillationConfig): CheckpointsFile {
    const files = Object.entries(this.#checkpoints.files)
      .filter(
        ([path, { source }]) =>
          !this.#complete.has(source) || this.#listed.has(path),
      )
      .map(([path, checkpoint]) => {
        const context = this.#storedContext(checkpoint.carry.context, config);
        const carry = { ...checkpoint.carry, context };
        return [path, { ...checkpoint, carry }] as const;
      });
    return {
      ...this.#checkpoints,
      files: Object.fromEntries(files),
      last_run_at: now,
      message_keys: [...this.#messageKeys].sort(),
      totals: this.#tally.addedTo(this.#checkpoints.totals),
    };
  }

  #storedContext(
    context: string | null,
    { assistantContext }: ConversationDistillationConfig,
  ): string | null {
    return context === null || !assistantContext.enabled
      ? null
      : maskToFixpoint(context, assistantContext.maxCharacters, this.#masking)
          .text;
  }
}

/** Why reading a file ended, how far it got, and the lines it took. */
interface LinesRead {
  readonly checkpoint: FileCheckpoint;
  readonly end: "complete" | "deadline" | "unreadable";
  readonly lines: number;
}

function newCheckpoint(file: SourceFile, status: FileStatus): FileCheckpoint {
  return {
    carry: emptyCarry(),
    dev: status.dev,
    head_digest: "",
    head_length: 0,
    ino: status.ino,
    lines: 0,
    mtime_ms: status.mtimeMs,
    offset: 0,
    origin: file.origin,
    oversized_lines: 0,
    size: status.size,
    source: file.source,
    unknown_lines: 0,
  };
}

/** Whether a file was rewritten in place since its resume check. */
function isHeadRewritten(
  previous: FileCheckpoint,
  head: Buffer | null,
): boolean {
  if (previous.head_length === 0) return false;
  return (
    head === null ||
    head.length < previous.head_length ||
    computeByteSha256(head.subarray(0, previous.head_length)) !==
      previous.head_digest
  );
}

interface FileStatus {
  readonly dev: number;
  readonly ino: number;
  readonly mtimeMs: number;
  readonly size: number;
}

function projectKeyOf(cwd: string, key: ConversationKey): string | null {
  try {
    return projectHmacKey(key.pathPrefixHmacs(cwd));
  } catch {
    return null;
  }
}

function toDraft(
  candidate: Candidate,
  project: ResolvedConversationProject,
  detectorVersion: string,
): UtteranceDraft {
  const { accepted } = candidate;
  return {
    assistant_context: accepted.context,
    detector_version: detectorVersion,
    flags: accepted.flags,
    human_confidence: accepted.human_confidence,
    human_reasons: accepted.human_reasons,
    project: {
      kind: project.kind,
      name_with_owner: project.name_with_owner,
      raw_path: candidate.cwd,
      repo_id: project.repo_id,
    },
    session_id: candidate.session_id,
    session_kind: candidate.session_kind,
    signals: accepted.signals,
    source: candidate.source,
    source_message_id: candidate.source_message_id,
    source_origin: candidate.origin,
    text: accepted.text,
    timestamp: candidate.timestamp,
  };
}

/**
 * Where to read a file from: `unchanged` (same identity, size and mtime),
 * 0 (new, replaced, shrunk, or rewritten at its head), or the checkpoint.
 */
async function resumeOffset(
  previous: FileCheckpoint | undefined,
  file: SourceFile,
  status: FileStatus,
): Promise<number | "unchanged"> {
  if (previous === undefined) return 0;
  if (previous.dev !== status.dev || previous.ino !== status.ino) return 0;
  if (status.size < previous.offset) return 0;
  if (status.size === previous.size && status.mtimeMs === previous.mtime_ms) {
    return "unchanged";
  }
  if (previous.head_length > 0) {
    const head = await digestHead(file, previous.head_length).catch(() => null);
    if (head !== previous.head_digest) return 0;
  }
  return previous.offset;
}

/**
 * The digest of the head just read, when it agrees with the head as it was
 * before reading, as far as both reach. Otherwise the file was rewritten in
 * place around the read, the offset may count bytes it no longer holds, and
 * the empty digest (which never matches) makes the next run start over.
 */
async function headDigest(
  file: SourceFile,
  length: number,
  before: Buffer | null,
): Promise<string> {
  if (before === null) return "";
  const after = await readHead(file, length).catch(() => null);
  if (after?.length !== length) return "";
  const overlap = Math.min(before.length, length);
  return before.subarray(0, overlap).equals(after.subarray(0, overlap))
    ? computeByteSha256(after)
    : "";
}

/** Realpaths and `X-SELF` per cwd, computed once per run. */
class EnvironmentCache {
  readonly #cache = new Map<string, Promise<CandidateEnvironment>>();
  readonly #tmp: Promise<string>;

  constructor(tmpDirectory: string) {
    this.#tmp = realpath(tmpDirectory).catch(() => tmpDirectory);
  }

  describe(cwd: string | null): Promise<CandidateEnvironment> {
    if (cwd === null) {
      return Promise.resolve({ cwdRealpath: null, selfRun: false });
    }
    let described = this.#cache.get(cwd);
    if (described === undefined) {
      described = this.#describe(cwd);
      this.#cache.set(cwd, described);
    }
    return described;
  }

  async #describe(cwd: string): Promise<CandidateEnvironment> {
    const tmp = await this.#tmp;
    const real = await realpath(cwd).catch(() => null);
    // A cwd that is gone is compared with only `/private` normalized away.
    const [path, root] =
      real === null ? [stripPrivate(cwd), stripPrivate(tmp)] : [real, tmp];
    return {
      cwdRealpath: real,
      selfRun: path.startsWith(`${root.replace(/\/+$/u, "")}/repo-knowledge-`),
    };
  }
}

function stripPrivate(path: string): string {
  return path.startsWith("/private/") ? path.slice("/private".length) : path;
}

function expandHome(path: string, userHome: string): string {
  if (path === "~") return userHome;
  return path.startsWith("~/") ? join(userHome, path.slice(2)) : path;
}

function sumCounts(
  left: Readonly<Record<string, number>>,
  right: Readonly<Record<string, number>>,
): Record<string, number> {
  const names = [...new Set([...Object.keys(left), ...Object.keys(right)])];
  return Object.fromEntries(
    names
      .sort(compareCodeUnits)
      .map((name) => [name, (left[name] ?? 0) + (right[name] ?? 0)]),
  );
}

function sumTotals(left: SourceTotals, right: SourceTotals): SourceTotals {
  return {
    by_confidence: sumCounts(left.by_confidence, right.by_confidence),
    by_signal: sumCounts(left.by_signal, right.by_signal),
    excluded_by_reason: sumCounts(
      left.excluded_by_reason,
      right.excluded_by_reason,
    ),
    files_read: left.files_read + right.files_read,
    lines_read: left.lines_read + right.lines_read,
    no_signal: left.no_signal + right.no_signal,
    stored: left.stored + right.stored,
    utterances: left.utterances + right.utterances,
  };
}

async function withResetPendingAsState<T>(
  work: () => Promise<T>,
): Promise<T | { readonly state: "reset_pending" }> {
  try {
    return await work();
  } catch (error) {
    if (
      error instanceof ConversationStoreError &&
      error.code === "CONVERSATION_RESET_PENDING"
    ) {
      return { state: "reset_pending" };
    }
    throw error;
  }
}
