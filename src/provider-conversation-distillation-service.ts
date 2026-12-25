import {
  ConversationGroupingRun,
  type ConversationGroupingReport,
} from "./conversation-grouping-run.js";
import {
  CONVERSATION_OUTPUT_JSON_SCHEMA,
  CONVERSATION_PROMPT_INSTRUCTIONS,
  PROVIDER_MAX_CHARACTERS,
} from "./conversation-distillation-prompt.js";
import type { LoadedConversationConfig } from "./conversation-config.js";
import {
  inConversationJobScope,
  type ConversationJobCoordinator,
  type ConversationJobStore,
  type ConversationJobStores,
  type ConversationPolicies,
  type DistillConversationsReport,
  type DistillConversationsRequest,
} from "./conversation-job-coordinator.js";
import { CONVERSATION_MERGE_SYSTEM_PROMPT } from "./conversation-merge-classifier.js";
import {
  buildConversationDistillationInput,
  buildConversationMergeInput,
  CONVERSATION_MERGE_OUTPUT_JSON_SCHEMA,
  ConversationProviderOutputError,
  parseConversationMergeOutput,
} from "./conversation-provider-prompt.js";
import {
  ConversationContentWithheldError,
  ConversationProviderSession,
  ConversationTransmissionRefusedError,
  isUnusableAnswer,
} from "./conversation-provider-session.js";
import type { ConversationMergeDecision } from "./conversation-evidence.js";
import type { ConversationStore } from "./conversation-store.js";
import { DistillJobCoordinatorError } from "./distill-job-coordinator.js";
import type { RepoKnowledgeConfig } from "./domain-schemas.js";
import {
  HostAssistedConversationError,
  HostAssistedConversationService,
  type ConversationBlockedReason,
  type ConversationExtractJob,
  type ConversationFinalizeJob,
  type ConversationPrepareTarget,
  type ConversationProvenance,
} from "./host-assisted-conversation-service.js";
import type { EnabledLlmProviderMode } from "./llm-provider-config.js";
import {
  type LlmProviderAdapter,
  LlmProviderError,
  type LlmProviderErrorCode,
} from "./llm-provider.js";
import { SensitiveContentTransmissionError } from "./sensitive-content.js";

/** Two requests of the adapters' own time limit, and the writes around them. */
const PROVIDER_LEASE_DURATION_MS = 10 * 60 * 1_000;

/** What a finalize needs, from its own prepare or from the extract. */
type ConversationFinalizeMaterial = Pick<
  ConversationFinalizeJob,
  | "candidate_set_sha256"
  | "candidates"
  | "finalize_handle"
  | "match_set_digest"
  | "possible_matches"
>;

export type ProviderJobOutcome =
  | { readonly reason: ConversationBlockedReason; readonly state: "blocked" }
  | { readonly code: string; readonly state: "failed" }
  | { readonly reason: string; readonly state: "skipped" }
  | {
      readonly conflicts: number;
      readonly created_proposed: number;
      readonly merged_evidence: number;
      readonly revision_proposals: number;
      readonly state: "completed";
    };

export type ProviderJobReport = ProviderJobOutcome & {
  readonly job_id: string;
  readonly store_id: string;
};

export type ProviderStopReason =
  | { readonly code: LlmProviderErrorCode; readonly message: string }
  | { readonly missing_settings: readonly string[] };

export type ProviderDistillationReport =
  | {
      readonly missing_settings: readonly string[];
      readonly state: "disabled";
    }
  /** Another `distill-conversations` is sending; it takes these jobs too. */
  | { readonly state: "busy" }
  | {
      readonly grouping: ConversationGroupingReport | null;
      readonly mode: EnabledLlmProviderMode;
      readonly state: "planned";
    }
  | {
      /** `null` when the run covers only some of the stores. */
      readonly grouping: ConversationGroupingReport | null;
      readonly jobs: readonly ProviderJobReport[];
      readonly mode: EnabledLlmProviderMode;
      readonly state: "completed" | "stopped";
      /** Why the rest of the run was not sent. */
      readonly stopped_by?: ProviderStopReason;
    };

export interface ProviderDistillationRequest {
  readonly distill: DistillConversationsRequest;
  /** `--group-pending`. */
  readonly groupPending: boolean;
}

export interface ProviderConversationDistillationServiceOptions {
  readonly conversations: ConversationStore;
  readonly coordinator: ConversationJobCoordinator;
  readonly createAdapter: (config: RepoKnowledgeConfig) => LlmProviderAdapter;
  readonly loadConfig: () => Promise<LoadedConversationConfig>;
  readonly now?: () => Date;
  readonly policies: () => Promise<ConversationPolicies>;
  readonly storageRoot: string;
  readonly stores: ConversationJobStores;
}

type DistillReport = DistillConversationsReport & {
  readonly provider: ProviderDistillationReport;
};

/**
 * `distill-conversations`: creates jobs as before and, with the consent for
 * it, sends them to the provider of `llm.mode` (design: Provider 経路). One
 * run sends at most `limit` jobs, those that group clusters included.
 */
export class ProviderConversationDistillationService {
  readonly #options: ProviderConversationDistillationServiceOptions;
  readonly #jobs: HostAssistedConversationService;
  readonly #now: () => Date;
  readonly #session: ConversationProviderSession;

  constructor(options: ProviderConversationDistillationServiceOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => new Date());
    this.#session = new ConversationProviderSession({
      createAdapter: options.createAdapter,
      loadConversationConfig: options.loadConfig,
      storageRoot: options.storageRoot,
    });
    this.#jobs = new HostAssistedConversationService({
      conversations: options.conversations,
      leaseDurationMs: PROVIDER_LEASE_DURATION_MS,
      loadConfig: options.loadConfig,
      now: this.#now,
      policies: options.policies,
      route: {
        boundary: "conversation_provider_payload",
        countedAs: "provider",
        maxCharacters: PROVIDER_MAX_CHARACTERS,
        // `hostAssisted.allowGlobalStore` is a consent for the current agent
        // only, and the provider consent names conversation content only.
        mayReadRemoteRules: () => false,
        missingSettings: async () => {
          const decision = await this.#session.transmission();
          return decision.allowed ? [] : decision.missing_settings;
        },
      },
      stores: options.stores,
    });
  }

  async distill(request: ProviderDistillationRequest): Promise<DistillReport> {
    const { conversations, coordinator } = this.#options;
    const createJobs = () =>
      coordinator.distill(conversations, request.distill);
    const transmission = await this.#session.transmission();
    if (!transmission.allowed) {
      return {
        ...(await createJobs()),
        provider: {
          missing_settings: transmission.missing_settings,
          state: "disabled",
        },
      };
    }
    const { mode } = transmission;
    if (request.distill.plan) {
      return {
        ...(await createJobs()),
        provider: {
          grouping: (await this.#groupingRun(request)?.preview()) ?? null,
          mode,
          state: "planned",
        },
      };
    }
    const report = await conversations.withProviderRunLock(() =>
      this.#run(request, mode),
    );
    return report ?? { ...(await createJobs()), provider: { state: "busy" } };
  }

  /** Clusters of every store are joined, so only a run over all groups. */
  #groupingRun(
    request: ProviderDistillationRequest,
  ): ConversationGroupingRun | null {
    if (request.distill.scope !== "all") return null;
    const { conversations, coordinator, loadConfig, policies } = this.#options;
    return new ConversationGroupingRun({
      conversations,
      coordinator,
      loadConfig,
      now: this.#now,
      policies,
      request: request.distill,
      requested: request.groupPending,
      session: this.#session,
    });
  }

  async #run(
    request: ProviderDistillationRequest,
    mode: EnabledLlmProviderMode,
  ): Promise<DistillReport> {
    const { limit } = request.distill;
    const grouping = this.#groupingRun(request);
    const outcomes: ProviderJobReport[] = [];
    let left = limit;
    let planned: DistillConversationsReport | null = null;
    const distill = async () => {
      planned = joinReports(planned, await this.#plan(request, planned));
      left -= await this.#distillJobs(request.distill, left, outcomes);
    };
    let stop: unknown;
    try {
      // Half of the run at most goes to grouping first: carried-over
      // clusters are sent whatever else waits, and a long backlog of them
      // does not keep ready jobs from being distilled. A limit of one goes
      // to a ready job. Grouping gets what the jobs leave.
      if (grouping !== null) left -= await grouping.run(Math.floor(limit / 2));
      await distill();
      const merged = grouping?.mergedClusters;
      if (grouping !== null && left > 0) left -= await grouping.run(left);
      if (grouping?.mergedClusters !== merged) await distill();
    } catch (error) {
      stop = error;
    }
    const stoppedBy = stop === undefined ? undefined : stopReason(stop);
    // Jobs are created even when the provider stopped before any was sent.
    planned ??= await this.#plan(request, null);
    const groupingReport = (await grouping?.finish()) ?? null;
    return {
      ...planned,
      // Whichever step came first stored them.
      new_episodes: planned.new_episodes + (grouping?.newEpisodes ?? 0),
      provider: {
        grouping: groupingReport,
        jobs: outcomes,
        mode,
        state: stoppedBy === undefined ? "completed" : "stopped",
        ...(stoppedBy === undefined ? {} : { stopped_by: stoppedBy }),
      },
    };
  }

  /** Creates jobs, up to the limit over the whole run. */
  #plan(
    { distill }: ProviderDistillationRequest,
    earlier: DistillConversationsReport | null,
  ): Promise<DistillConversationsReport> {
    return this.#options.coordinator.distill(this.#options.conversations, {
      ...distill,
      limit: distill.limit - (earlier?.jobs.length ?? 0),
    });
  }

  /** Sends ready jobs of the stores in scope; returns how many were sent. */
  async #distillJobs(
    request: DistillConversationsRequest,
    limit: number,
    outcomes: ProviderJobReport[],
  ): Promise<number> {
    let sent = 0;
    for (const store of await this.#options.stores.existing()) {
      if (!inConversationJobScope(store.repoId, request)) continue;
      while (sent < limit) {
        const prepared = await this.#jobs.prepare({
          // Each job once per run: one that failed waits for the next.
          skipJobIds: new Set(outcomes.map((outcome) => outcome.job_id)),
          target: prepareTarget(store),
        });
        if (prepared.state === "disabled") {
          throw new ConversationTransmissionRefusedError(
            prepared.missing_settings,
          );
        }
        const [blocked] = prepared.blocked_jobs;
        if (blocked !== undefined) {
          outcomes.push({
            job_id: blocked.job.job_id,
            reason: blocked.reason,
            state: "blocked",
            store_id: store.repoId,
          });
          continue;
        }
        const [job] = prepared.jobs;
        if (job === undefined) break;
        sent += 1;
        const { outcome, stop } = await this.#distillJob(job);
        outcomes.push({
          ...outcome,
          job_id: job.job_id,
          store_id: store.repoId,
        });
        if (stop !== undefined) throw stop;
      }
    }
    return sent;
  }

  /** `stop` is an error that would fail every other job as well. */
  async #distillJob(
    job: ConversationExtractJob | ConversationFinalizeJob,
  ): Promise<{
    readonly outcome: ProviderJobOutcome;
    readonly stop?: unknown;
  }> {
    try {
      return { outcome: await this.#extractAndFinalize(job) };
    } catch (error) {
      const { code, kind, stops } = classifyFailure(error);
      await this.#jobs.recordFailure(job, { kind, message: code });
      return {
        outcome: { code, state: "failed" },
        ...(stops ? { stop: error } : {}),
      };
    }
  }

  async #extractAndFinalize(
    job: ConversationExtractJob | ConversationFinalizeJob,
  ): Promise<ProviderJobOutcome> {
    const submission = (phase: "extract" | "finalize") => ({
      job_id: job.job_id,
      lease_generation: job.lease_generation,
      lease_token: job.lease_token,
      phase,
      submission_id: `provider:${job.job_id}:${String(job.lease_generation)}:${phase}`,
    });
    let material: ConversationFinalizeMaterial;
    // Taken from the extract, whose answer the rules are. When an earlier
    // run or a host committed it, its author is no longer known.
    let provenance: ConversationProvenance = {
      model: "unknown",
      provider: "unknown",
    };
    if (job.phase === "finalize") {
      material = job;
    } else {
      const response = await this.#session.send(
        {
          input: buildConversationDistillationInput(job),
          jsonSchema: CONVERSATION_OUTPUT_JSON_SCHEMA,
          system: CONVERSATION_PROMPT_INSTRUCTIONS,
        },
        () => this.#jobs.maySend(job),
      );
      provenance = { model: response.model, provider: response.provider };
      const extracted = await this.#jobs.submit({
        ...submission("extract"),
        output: parseJson(response.outputText),
      });
      if (extracted.state === "skipped") {
        return { reason: extracted.skip_reason, state: "skipped" };
      }
      material = extracted as ConversationFinalizeMaterial;
    }
    const finalized = await this.#jobs.submit(
      {
        ...submission("finalize"),
        candidate_set_sha256: material.candidate_set_sha256,
        decisions: await this.#mergeDecisions(job.job_id, material),
        finalize_handle: material.finalize_handle,
        match_set_digest: material.match_set_digest,
      },
      provenance,
    );
    return finalized.state === "completed"
      ? {
          conflicts: finalized.conflicts.length,
          created_proposed: finalized.created_proposed.length,
          merged_evidence: finalized.merged_evidence.length,
          revision_proposals: finalized.revision_proposals.length,
          state: "completed",
        }
      : {
          reason: (finalized as { skip_reason: string }).skip_reason,
          state: "skipped",
        };
  }

  /** Without any existing rule to match, there is nothing to ask. */
  async #mergeDecisions(
    jobId: string,
    {
      candidates,
      possible_matches: possibleMatches,
    }: ConversationFinalizeMaterial,
  ): Promise<ConversationMergeDecision[]> {
    if (possibleMatches.every((set) => set.possible_matches.length === 0)) {
      return candidates.map(({ candidate_id }) => ({
        candidate_id,
        relation: "different",
      }));
    }
    // Not counted: rules drawn from what was already counted, not
    // conversation content.
    const response = await this.#session.send(
      {
        input: buildConversationMergeInput({ candidates, possibleMatches }),
        jsonSchema: CONVERSATION_MERGE_OUTPUT_JSON_SCHEMA,
        system: CONVERSATION_MERGE_SYSTEM_PROMPT,
      },
      () => this.#jobs.maySend({ candidates, job_id: jobId }),
    );
    return parseConversationMergeOutput(response.outputText);
  }
}

/** `null` for text that is not JSON: the job's own check refuses it. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/**
 * What a failure means for the job and for the rest of the run. The code is
 * stored on the job, so it never holds a message: that could quote content.
 */
function classifyFailure(error: unknown): {
  readonly code: string;
  readonly kind: "model" | "system";
  readonly stops: boolean;
} {
  if (error instanceof LlmProviderError) {
    return {
      code: error.code,
      kind: error.failureKind,
      stops: !isUnusableAnswer(error),
    };
  }
  if (error instanceof ConversationProviderOutputError) {
    return { code: "PROVIDER_OUTPUT_INVALID", kind: "model", stops: false };
  }
  if (
    error instanceof ConversationContentWithheldError ||
    error instanceof HostAssistedConversationError ||
    error instanceof DistillJobCoordinatorError ||
    error instanceof SensitiveContentTransmissionError
  ) {
    return { code: error.code, kind: "system", stops: false };
  }
  return {
    code:
      error instanceof ConversationTransmissionRefusedError
        ? "TRANSMISSION_NOT_ALLOWED"
        : "UNEXPECTED_ERROR",
    kind: "system",
    stops: true,
  };
}

/** Why the run stopped; an error of this program itself is thrown on. */
function stopReason(error: unknown): ProviderStopReason {
  if (error instanceof LlmProviderError) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof ConversationTransmissionRefusedError) {
    return { missing_settings: error.missingSettings };
  }
  throw error;
}

function prepareTarget(store: ConversationJobStore): ConversationPrepareTarget {
  return store.kind === "global" ? { kind: "global" } : store;
}

/** One report for the plans of a run: their jobs, and the last counts. */
function joinReports(
  earlier: DistillConversationsReport | null,
  later: DistillConversationsReport,
): DistillConversationsReport {
  return earlier === null
    ? later
    : {
        ...later,
        jobs: [...earlier.jobs, ...later.jobs],
        new_episodes: earlier.new_episodes + later.new_episodes,
      };
}
