import { realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { performance } from "node:perf_hooks";

import { compareCodeUnits } from "./canonical.js";
import {
  type CheckpointsFile,
  CheckpointsFileSchema,
  emptyCarry,
  emptyCheckpoints,
  emptySourceTotals,
  type FileCarry,
  type FileCheckpoint,
  McpIngestStateSchema,
  type RouteCacheFile,
  RouteCacheFileSchema,
  type SourceTotals,
} from "./conversation-checkpoint-store.js";
import {
  type ConversationDistillationConfig,
  loadConversationDistillationConfig,
} from "./conversation-config.js";
import {
  ConversationJobCoordinator,
  storageRootJobStores,
} from "./conversation-job-coordinator.js";
import {
  type ConversationKey,
  ConversationStoreError,
} from "./conversation-key.js";
import {
  type CandidateEnvironment,
  type ConversationDetector,
  type CorrectionSignal,
  computeConversationDetectorVersion,
  createConversationDetector,
  type NormalizedUtterance,
} from "./conversation-normalizer.js";
import {
  type ConversationGitReader,
  ConversationProjectResolver,
  createConversationGitReader,
  type ResolvedConversationProject,
} from "./conversation-project-resolver.js";
import type {
  ConversationDataRecord,
  ConversationSource,
} from "./conversation-records.js";
import type { ConversationRedactionOptions } from "./conversation-redaction.js";
import {
  type ConversationSourceAdapter,
  digestHead,
  HEAD_BYTES,
  type RawConversationEvent,
  readHead,
  type SourceFile,
  type SourceLine,
} from "./conversation-source.js";
import { claudeCodeSourceAdapter } from "./conversation-source-claude-code.js";
import { codexSourceAdapter } from "./conversation-source-codex.js";
import {
  type ConversationIngestSession,
  ConversationStore,
  localAccountNames,
  maskToFixpoint,
  type ProjectUpdate,
  projectHmacKey,
  retentionCutoff,
  type SupersededPair,
  storedTextDigest,
  type UtteranceDraft,
} from "./conversation-store.js";
import { isDirectory } from "./durable-fs.js";
import { computeByteSha256 } from "./knowledge-document.js";
import { FileLockTimeoutError } from "./posix-file-lock.js";
import type { ResolvedRepository } from "./repository-registry.js";

/** MCP may start an ingest at most this often, `dry_run` included (Q-014). */
const MCP_INGEST_INTERVAL_MS = 15 * 60_000;
/** An MCP ingest stops here; the next one continues from the checkpoint. */
const MCP_INGEST_DEADLINE_MS = 60_000;
/** An MCP ingest gives up waiting for `.lock` after this long. */
const MCP_INGEST_LOCK_TIMEOUT_MS = 5_000;
/** A gap this long starts a new pseudo session (design: 擬似セッション). */
const PSEUDO_SESSION_GAP_MS = 2 * 60 * 60_000;
/** Dedupe window for re-sends and history/transcript copies. */
const DUPLICATE_WINDOW_MS = 10 * 60_000;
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

  /**
   * A purge that ingest finishes (#updateProjects) fails the jobs of the
   * purged utterances, as `conversations purge` does; otherwise it would
   * record the stage done and drop the IDs `purge --resume` needs.
   */
  #store(): ConversationStore {
    const storageRoot = this.#options.storageRoot;
    const coordinator = new ConversationJobCoordinator(
      storageRootJobStores(storageRoot, this.#options.repositories),
      { now: this.#clock },
    );
    return new ConversationStore(storageRoot, {
      accountNames: this.#accountNames,
      clock: this.#clock,
      followUp: {
        failJobsFor: (ids) => coordinator.failJobsFor(ids),
        failJobsNotFromKey: (keyId) => coordinator.failJobsNotFromKey(keyId),
        // Conversation evidence arrives in PR4b.
        withdrawEvidenceFor: async () => undefined,
        withdrawEvidenceNotFromKey: async () => undefined,
      },
    });
  }

  /** The CLI: no interval floor and no deadline. */
  async ingest(
    request: ConversationIngestRequest = {},
  ): Promise<ConversationIngestResult> {
    const dryRun = request.dryRun === true;
    const enabled = await this.#enabledConfig(!dryRun);
    if ("state" in enabled) return enabled;
    const store = this.#store();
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
    const store = this.#store();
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
      const listable = await isDirectory(home);
      const listing = { complete: true };
      for await (const file of adapter.listFiles(home, userHome, listing)) {
        await reader.readFile(adapter, file);
        if (reader.truncated) break;
      }
      if (reader.truncated) break;
      if (listable && listing.complete) reader.listedAll(adapter.source);
    }
    // One instant for dedupe and the store, so a copy cannot expire
    // between the two and cost a kept copy its place.
    const now = this.#clock();
    const selected = reader.deduplicate(
      await session.readRecords(),
      retentionCutoff(config, now),
    );
    const detectorVersion = computeConversationDetectorVersion(
      key.bytes,
      config,
    );
    const drafts: UtteranceDraft[] = [];
    for (const candidate of selected) {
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
    Object.assign(resolver.cache.entries, held);
    // Before the save: stored records hold only path HMACs, so a cwd left
    // out of the cache by a stopped run could never be re-resolved.
    await session.writeState("routeCache", resolver.cache);
    const saved = await session.saveUtterances(drafts, config, now);
    const pairs: SupersededPair[] = [...reader.repairs];
    selected.forEach((candidate, index) => {
      const outcome = saved.outcomes[index]!;
      if ("skipped" in outcome) {
        reader.countSkipped(candidate, SKIP_REASONS[outcome.skipped]);
        return;
      }
      reader.countStored(candidate);
      for (const replaced of candidate.supersedes) {
        pairs.push({ superseded_by: outcome.saved, utterance_id: replaced });
      }
    });
    await session.saveSuperseded(pairs);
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
    const entries = resolver.cache.entries;
    const held: RouteCacheFile["entries"] = {};
    const groups = new Map<
      string,
      {
        readonly cwd: string;
        readonly previous: (typeof entries)[string];
        /** Null when the deadline came first. */
        readonly resolved: ResolvedConversationProject | null;
      }[]
    >();
    for (const cwd of resolver.pendingCwds()) {
      // `reresolve` replaces the entry, so this one stays as it was.
      const previous = entries[cwd]!;
      const resolved = pastDeadline(options, this.#now)
        ? null
        : await resolver.reresolve(cwd);
      const projectKey = projectKeyOf(cwd, key);
      if (projectKey !== null) {
        pushTo(groups, projectKey, { cwd, previous, resolved });
      }
    }
    const updates = new Map<string, ProjectUpdate>();
    for (const [projectKey, group] of groups) {
      const [first] = group as [(typeof group)[number]];
      const resolved = first.resolved;
      const agree =
        resolved !== null &&
        group.every(
          (member) =>
            member.resolved !== null &&
            sameProject(member.previous, first.previous) &&
            sameProject(member.resolved, resolved),
        );
      if (!agree) {
        for (const member of group) {
          entries[member.cwd] = member.previous;
          held[member.cwd] = member.previous;
        }
        continue;
      }
      if (sameProject(resolved, first.previous)) continue;
      updates.set(projectKey, {
        ...resolved,
        from: {
          kind: first.previous.kind,
          name_with_owner: first.previous.name_with_owner,
        },
      });
    }
    await session.updateProjects(updates, config.excludeProjects);
    return held;
  }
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
interface Candidate {
  readonly accepted: Extract<NormalizedUtterance, { kind: "accepted" }>;
  readonly cwd: string | null;
  readonly digest: string;
  readonly message_key: string | null;
  readonly origin: SourceFile["origin"];
  readonly session_id: string;
  readonly session_kind: "pseudo" | "real";
  /** Whether `session_id` came from the source (not a file-name fallback). */
  readonly source_session: boolean;
  readonly source: ConversationSource;
  readonly source_message_id: string | null;
  /** History copies this transcript copy replaces (dedupe rule 2). */
  readonly supersedes: string[];
  readonly time: number;
  readonly timestamp: string;
}

/** The per-file walk: carries session state, counts, and candidates. */
class IngestReader {
  truncated = false;
  /** Stored copies an earlier, interrupted run left unlinked (rule 2). */
  readonly repairs: SupersededPair[] = [];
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
  readonly #run: Record<ConversationSource, SourceTotals> = {
    "claude-code": emptySourceTotals(),
    codex: emptySourceTotals(),
  };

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
    let start = await resumeOffset(previous, file, status);
    if (start === "unchanged") return;
    // The head as it was before reading, to check the head digest against.
    const headBefore = await readHead(file, HEAD_BYTES).catch(() => null);
    // Rewritten in place since the resume check: start over.
    if (
      start > 0 &&
      previous !== undefined &&
      previous.head_length > 0 &&
      (headBefore === null ||
        headBefore.length < previous.head_length ||
        computeByteSha256(headBefore.subarray(0, previous.head_length)) !==
          previous.head_digest)
    ) {
      start = 0;
    }
    const checkpoint: FileCheckpoint =
      start === 0 || previous === undefined
        ? {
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
          }
        : { ...previous, carry: { ...previous.carry } };
    const totals = this.#run[file.source];
    const source = adapter
      .read(file, checkpoint.offset)
      [Symbol.asyncIterator]();
    let lines = 0;
    /** Stopped before the end: the deadline, or a read that failed. */
    let stopped = false;
    try {
      for (;;) {
        let next: IteratorResult<SourceLine>;
        try {
          next = await source.next();
        } catch {
          // Gone, unreadable, or swapped for a link since it was listed:
          // skip it and keep what was read, so one file cannot stop every
          // run. Only reading is guarded: a rule failing is a defect.
          bump(totals.excluded_by_reason, "unreadable_file");
          if (lines === 0) return;
          stopped = true;
          break;
        }
        if (next.done === true) break;
        const line = next.value;
        lines += 1;
        checkpoint.lines += 1;
        if (line.status === "unknown") checkpoint.unknown_lines += 1;
        if (line.status === "oversized") checkpoint.oversized_lines += 1;
        for (const event of line.events) {
          // Only a user turn awaits (its cwd's realpath): no promise per
          // tool result or assistant line.
          if (event.type === "user") {
            await this.#user(event, file, checkpoint.carry, totals);
          } else {
            this.#event(event, checkpoint.carry, totals);
          }
        }
        checkpoint.offset = line.end;
        if (lines % DEADLINE_CHECK_LINES === 0 && this.#pastDeadline()) {
          this.truncated = true;
          stopped = true;
          break;
        }
      }
    } finally {
      await source.return?.();
    }
    if (lines > 0) {
      totals.files_read += 1;
      totals.lines_read += lines;
    }
    const headLength = Math.min(HEAD_BYTES, checkpoint.offset);
    this.#checkpoints.files[file.path] = {
      ...checkpoint,
      head_digest:
        headLength === 0 ? "" : await headDigest(file, headLength, headBefore),
      head_length: headLength,
      mtime_ms: status.mtimeMs,
      // A file read part way is never "unchanged": its size is recorded as
      // the offset reached, so the next run resumes there.
      size: stopped ? checkpoint.offset : status.size,
    };
    if (this.#pastDeadline()) this.truncated = true;
  }

  #pastDeadline(): boolean {
    return pastDeadline(this.#options, this.#now);
  }

  #event(
    event: Exclude<RawConversationEvent, { readonly type: "user" }>,
    carry: FileCarry,
    totals: SourceTotals,
  ): void {
    switch (event.type) {
      case "meta":
        if (event.session_id !== undefined) carry.session_id = event.session_id;
        if (event.cwd !== undefined) carry.cwd = event.cwd;
        if (event.entrypoint !== undefined) carry.entrypoint = event.entrypoint;
        return;
      case "assistant":
        if (event.timestamp !== null) carry.last_assistant_at = event.timestamp;
        if (event.text !== null && this.#config.assistantContext.enabled) {
          carry.context = event.text;
        }
        return;
      case "interrupt":
        addPending(carry, "after_interrupt");
        return;
      case "tool_result":
        // Rejection was read before the result is dropped (X-TOOL-RESULT).
        if (event.rejected) addPending(carry, "after_reject");
        bump(totals.excluded_by_reason, "X-TOOL-RESULT");
        return;
    }
  }

  async #user(
    event: Extract<RawConversationEvent, { type: "user" }>,
    file: SourceFile,
    carry: FileCarry,
    totals: SourceTotals,
  ): Promise<void> {
    totals.utterances += 1;
    // History mixes projects line by line: a line names its own cwd or
    // none. A transcript is one session, whose cwd a line may omit.
    const cwd =
      file.origin === "history" ? event.cwd : (event.cwd ?? carry.cwd);
    if (event.cwd !== null) carry.cwd = event.cwd;
    if (event.session_id !== null && file.origin === "transcript") {
      carry.session_id = event.session_id;
    }
    const time = Date.parse(event.timestamp);
    const session = this.#session(event, file, carry, cwd, time);
    const entrypoint = event.fields.entrypoint ?? carry.entrypoint ?? undefined;
    const lastAssistant =
      carry.last_assistant_at === null
        ? null
        : Date.parse(carry.last_assistant_at);
    const normalized = this.#detector.normalize(
      {
        agentStart: file.origin === "transcript" ? carry.agent_start : null,
        context: carry.context,
        fields: {
          ...event.fields,
          ...(entrypoint === undefined ? {} : { entrypoint }),
        },
        origin: file.origin,
        pending: carry.pending as CorrectionSignal[],
        secondsSinceAssistant:
          lastAssistant === null ? null : (time - lastAssistant) / 1_000,
        source: file.source,
        text: event.text,
      },
      await this.#environment.describe(cwd),
    );
    carry.utterances += 1;
    if (normalized.kind === "excluded") {
      // Not a person's turn: a reject or interrupt before it, and the
      // assistant output, still belong to the next one that is.
      bump(totals.excluded_by_reason, normalized.rule);
      return;
    }
    carry.pending = [];
    carry.context = null;
    if (carry.agent_start === null) carry.agent_start = normalized.agentFormat;
    bump(totals.by_confidence, normalized.human_confidence);
    if (normalized.signals.length === 0) {
      totals.no_signal += 1;
      return;
    }
    if (this.#since !== null && time < this.#since) {
      bump(totals.excluded_by_reason, "before_since");
      return;
    }
    this.#candidates.push({
      accepted: normalized,
      cwd,
      digest: storedTextDigest(normalized.text, this.#masking),
      message_key:
        event.message_id === null
          ? null
          : this.#key.sessionKey(`message:${file.source}`, event.message_id),
      origin: file.origin,
      session_id: session.id,
      session_kind: session.kind,
      source: file.source,
      source_message_id: event.message_id,
      source_session: session.fromSource,
      supersedes: [],
      time,
      timestamp: event.timestamp,
    });
  }

  /**
   * The session an utterance belongs to. History rows without a session ID
   * get a pseudo session per project, split at two idle hours; the last one
   * per project is checkpointed, so split runs split the same way.
   */
  #session(
    event: Extract<RawConversationEvent, { type: "user" }>,
    file: SourceFile,
    carry: FileCarry,
    cwd: string | null,
    time: number,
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
    const last = this.#checkpoints.pseudo_sessions[bucket];
    const continues =
      last !== undefined &&
      Math.abs(time - Date.parse(last.last_timestamp)) < PSEUDO_SESSION_GAP_MS;
    const id = continues
      ? last.session_id
      : `pseudo:${project}:${event.timestamp}`;
    this.#checkpoints.pseudo_sessions[bucket] = {
      last_timestamp:
        continues && Date.parse(last.last_timestamp) > time
          ? last.last_timestamp
          : event.timestamp,
      session_id: id,
    };
    return { fromSource: false, id, kind: "pseudo" };
  }

  /**
   * Dedupe (design: 重複除去): (1) a transcript message UUID seen before,
   * (3) the same text re-sent in one session within 10 minutes, (2) a
   * history copy of a transcript utterance, in either order and across
   * runs: the transcript copy wins, and a stored history copy is linked to
   * it with `superseded`. A copy past the retention `cutoff` will not be
   * stored, so it takes part in no rule: it is passed on for the store to
   * count as expired, and never costs a kept copy its place.
   */
  deduplicate(
    records: readonly ConversationDataRecord[],
    cutoff: number | null,
  ): Candidate[] {
    const stored = storedIndex(records, cutoff);
    const kept: Candidate[] = [];
    const expired: Candidate[] = [];
    // Built for this call: extended in place with what is kept.
    const resend = stored.bySession;
    const ordered = [...this.#candidates].sort(
      (left, right) =>
        left.time - right.time ||
        (left.origin === right.origin
          ? 0
          : left.origin === "transcript"
            ? -1
            : 1),
    );
    const messages = new Set(this.#messageKeys);
    for (const candidate of ordered) {
      if (cutoff !== null && candidate.time < cutoff) {
        expired.push(candidate);
        continue;
      }
      if (candidate.message_key !== null) {
        if (messages.has(candidate.message_key)) {
          this.countSkipped(candidate, "X-DUP");
          continue;
        }
        messages.add(candidate.message_key);
      }
      const sessionKey = resendKey(
        candidate.source,
        candidate.origin,
        candidate.session_id,
        candidate.digest,
      );
      if (
        resend
          .get(sessionKey)
          ?.some(
            (time) => Math.abs(time - candidate.time) <= DUPLICATE_WINDOW_MS,
          )
      ) {
        this.countSkipped(candidate, "X-DUP");
        continue;
      }
      pushTo(resend, sessionKey, candidate.time);
      kept.push(candidate);
    }
    // Rule 2 compares copies of one text only: index them by digest.
    const transcripts = new Map<string, UtteranceCopy[]>();
    const historyCopies = new Map<string, UtteranceCopy[]>();
    for (const copy of stored.copies) {
      if (copy.id !== null && stored.superseded.has(copy.id)) continue;
      pushTo(
        copy.origin === "transcript" ? transcripts : historyCopies,
        copyKey(copy),
        copy,
      );
    }
    // A crash between saving utterances and their links leaves a stored
    // history copy beside its stored transcript copy: link them now.
    const repaired = new Set<string>();
    for (const transcript of stored.copies) {
      if (transcript.origin !== "transcript") continue;
      for (const history of historyCopies.get(copyKey(transcript)) ?? []) {
        if (!repaired.has(history.id!) && sameUtterance(history, transcript)) {
          repaired.add(history.id!);
          this.repairs.push({
            superseded_by: transcript.id!,
            utterance_id: history.id!,
          });
        }
      }
    }
    const copies = new Map(
      kept.map((candidate) => [candidate, this.#copy(candidate)]),
    );
    for (const [candidate, copy] of copies) {
      if (candidate.origin === "transcript") {
        pushTo(transcripts, copyKey(copy), copy);
      }
    }
    const result: Candidate[] = [...expired];
    for (const candidate of kept) {
      const mine = copies.get(candidate)!;
      if (candidate.origin === "history") {
        if (
          transcripts
            .get(copyKey(mine))
            ?.some((copy) => sameUtterance(copy, mine))
        ) {
          this.countSkipped(candidate, "X-DUP");
          continue;
        }
      } else {
        for (const copy of historyCopies.get(copyKey(mine)) ?? []) {
          if (!repaired.has(copy.id!) && sameUtterance(copy, mine)) {
            candidate.supersedes.push(copy.id!);
          }
        }
      }
      result.push(candidate);
    }
    return result;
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

  #copy(candidate: Candidate): UtteranceCopy {
    return {
      digest: candidate.digest,
      id: null,
      origin: candidate.origin,
      project: this.#projectKey(candidate.cwd),
      // Only a real session's ID comes from the source.
      session: candidate.source_session ? candidate.session_id : null,
      source: candidate.source,
      time: candidate.time,
    };
  }

  countSkipped(candidate: Candidate, reason: string): void {
    bump(this.#run[candidate.source].excluded_by_reason, reason);
  }

  /** A stored transcript message is never stored again (rule 1). */
  countStored(candidate: Candidate): void {
    if (candidate.message_key !== null) {
      this.#messageKeys.add(candidate.message_key);
    }
    const totals = this.#run[candidate.source];
    totals.stored += 1;
    for (const signal of candidate.accepted.signals)
      bump(totals.by_signal, signal);
  }

  counts(): ConversationIngestCounts {
    const excluded: Record<string, number> = {};
    for (const totals of Object.values(this.#run)) {
      for (const [reason, count] of Object.entries(totals.excluded_by_reason)) {
        bump(excluded, reason, count);
      }
    }
    return {
      by_source: {
        "claude-code": this.#run["claude-code"].stored,
        codex: this.#run.codex.stored,
      },
      excluded_by_reason: sortedRecord(excluded),
      files_read:
        this.#run["claude-code"].files_read + this.#run.codex.files_read,
      lines_read:
        this.#run["claude-code"].lines_read + this.#run.codex.lines_read,
      stored: this.#run["claude-code"].stored + this.#run.codex.stored,
    };
  }

  listedAll(source: ConversationSource): void {
    this.#complete.add(source);
  }

  /**
   * The checkpoints to write: masked carried context, summed totals, and
   * no entry for a log that a complete listing no longer finds.
   */
  finish(now: string, config: ConversationDistillationConfig): CheckpointsFile {
    const next = this.#checkpoints;
    for (const [path, checkpoint] of Object.entries(next.files)) {
      if (this.#complete.has(checkpoint.source) && !this.#listed.has(path)) {
        delete next.files[path];
      }
    }
    for (const checkpoint of Object.values(next.files)) {
      const { context } = checkpoint.carry;
      checkpoint.carry.context =
        context === null || !config.assistantContext.enabled
          ? null
          : maskToFixpoint(
              context,
              config.assistantContext.maxCharacters,
              this.#masking,
            ).text;
    }
    next.message_keys = [...this.#messageKeys].sort();
    for (const source of ["claude-code", "codex"] as const) {
      next.totals[source] = addTotals(next.totals[source], this.#run[source]);
    }
    next.last_run_at = now;
    return next;
  }
}

interface UtteranceCopy {
  readonly digest: string;
  readonly id: string | null;
  readonly origin: SourceFile["origin"];
  /** Joined prefix HMACs of the project path, or null without one. */
  readonly project: string | null;
  /** The source session ID, when it is a real one. */
  readonly session: string | null;
  readonly source: ConversationSource;
  readonly time: number;
}

/** Same source and text, within 10 minutes, and the same project or session. */
function sameUtterance(left: UtteranceCopy, right: UtteranceCopy): boolean {
  return (
    left.source === right.source &&
    left.digest === right.digest &&
    Math.abs(left.time - right.time) <= DUPLICATE_WINDOW_MS &&
    ((left.project !== null && left.project === right.project) ||
      (left.session !== null && left.session === right.session))
  );
}

/**
 * Rule 3 compares copies of one origin only: a history copy of a
 * transcript turn is rule 2's, which keeps the transcript copy.
 */
function resendKey(
  source: ConversationSource,
  origin: "history" | "transcript",
  session: string,
  digest: string,
): string {
  return `${source}\0${origin}\0${session}\0${digest}`;
}

/** Stored copies dedupe can match; one past `cutoff` is about to go. */
function storedIndex(
  records: readonly ConversationDataRecord[],
  cutoff: number | null,
): {
  readonly bySession: Map<string, number[]>;
  readonly copies: UtteranceCopy[];
  readonly superseded: Set<string>;
} {
  const bySession = new Map<string, number[]>();
  const copies: UtteranceCopy[] = [];
  const superseded = new Set<string>();
  for (const record of records) {
    if (record.type === "superseded") {
      superseded.add(record.utterance_id);
      continue;
    }
    if (record.type !== "utterance") continue;
    const time = Date.parse(record.timestamp);
    // The store drops it in this run's compaction: matching it would let a
    // copy that is kept be skipped in favour of one that is not.
    if (cutoff !== null && time < cutoff) continue;
    const sessionKey = resendKey(
      record.source,
      record.source_origin,
      record.session_id,
      record.text_digest,
    );
    pushTo(bySession, sessionKey, time);
    copies.push({
      digest: record.text_digest,
      id: record.utterance_id,
      origin: record.source_origin,
      project:
        record.project.path_prefix_hmacs.length === 0
          ? null
          : projectHmacKey(record.project.path_prefix_hmacs),
      session: record.session_kind === "real" ? record.session_id : null,
      source: record.source,
      time,
    });
  }
  return { bySession, copies, superseded };
}

function copyKey(copy: UtteranceCopy): string {
  return `${copy.source}\0${copy.digest}`;
}

function pushTo<Value>(
  map: Map<string, Value[]>,
  key: string,
  value: Value,
): void {
  const values = map.get(key);
  if (values === undefined) map.set(key, [value]);
  else values.push(value);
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
  status: {
    readonly dev: number;
    readonly ino: number;
    readonly mtimeMs: number;
    readonly size: number;
  },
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

function addPending(carry: FileCarry, signal: CorrectionSignal): void {
  if (!carry.pending.includes(signal)) carry.pending.push(signal);
}

function bump(record: Record<string, number>, key: string, by = 1): void {
  record[key] = (record[key] ?? 0) + by;
}

function sortedRecord(record: Record<string, number>): Record<string, number> {
  return Object.fromEntries(
    Object.entries(record).sort(([left], [right]) =>
      compareCodeUnits(left, right),
    ),
  );
}

function addTotals(left: SourceTotals, right: SourceTotals): SourceTotals {
  const merge = (a: Record<string, number>, b: Record<string, number>) => {
    const sum = { ...a };
    for (const [name, count] of Object.entries(b)) bump(sum, name, count);
    return sortedRecord(sum);
  };
  return {
    by_confidence: merge(left.by_confidence, right.by_confidence),
    by_signal: merge(left.by_signal, right.by_signal),
    excluded_by_reason: merge(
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
