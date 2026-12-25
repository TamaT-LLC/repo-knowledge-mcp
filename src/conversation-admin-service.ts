import {
  REPO_KNOWLEDGE_CLI_EXIT,
  RepoKnowledgeCliError,
} from "./cli-errors.js";
import { loadStorageRootConfig } from "./config.js";
import {
  ConversationConfigError,
  type ConversationDistillationConfig,
  loadConversationDistillationConfig,
} from "./conversation-config.js";
import { readRemoteKnowledge } from "./conversation-cross-store.js";
import {
  ConversationJobCoordinator,
  type ConversationJobStore,
  type ConversationJobStores,
  type ConversationPolicies,
  type ConversationStoreScope,
  conversationEvidenceKeyWarnings,
  type DistillConversationsReport,
  readConversationJobs,
  storageRootJobStores,
} from "./conversation-job-coordinator.js";
import type { ConversationDistillJob } from "./conversation-job-state.js";
import {
  type ConversationKnowledgeStats,
  conversationKnowledgeStats,
} from "./conversation-knowledge-summary.js";
import { ConversationStoreError } from "./conversation-key.js";
import type { PurgeCriteria } from "./conversation-records.js";
import {
  type ConversationStatus,
  ConversationStore,
  type ConversationStoreOptions,
  type PurgePreview,
  type PurgeResult,
  type ResetKeyResult,
} from "./conversation-store.js";
import type { ConversationThresholds } from "./conversation-threshold.js";
import type { RepoKnowledgeConfig } from "./domain-schemas.js";
import type { LlmProviderAdapter } from "./llm-provider.js";
import {
  ProviderConversationDistillationService,
  type ProviderDistillationReport,
} from "./provider-conversation-distillation-service.js";
import type { ResolvedRepository } from "./repository-registry.js";

/** Which store's jobs could not be read; the message is left out. */
export interface ConversationJobsError {
  readonly code: string;
  /**
   * The repository's repo_id, or `rk:global` for the global store; `null`
   * when the list of stores (the repository registry) could not be read.
   */
  readonly store_id: string | null;
}

/** `conversations status`: settings summary plus data-area counts. */
export type ConversationStatusReport = ConversationStatusConfig & {
  /** Conversation jobs by state; `null` without the registry or when a store cannot be read (see `jobs_error`). */
  readonly jobs: ConversationJobCounts | null;
  /** The first store whose jobs could not be read, with the error code only. */
  readonly jobs_error: ConversationJobsError | null;
  /**
   * Conversation rules over every store, held ones included; `null` without
   * the registry or when the settings or a store cannot be read.
   */
  readonly knowledge: ConversationKnowledgeStats | null;
} & (
    | ConversationStatus
    | {
        /** The data area could not be read; counts and warnings are absent. */
        readonly data_error: {
          readonly code: string;
          readonly file: string | null;
          readonly message: string;
        };
      }
  );

interface ConversationStatusConfig {
  readonly config:
    | {
        readonly error: ConversationConfigError["code"];
        readonly present: true | null;
      }
    | {
        readonly assistant_context: ConversationDistillationConfig["assistantContext"];
        readonly enabled: boolean;
        readonly exclude_projects: number;
        readonly present: boolean;
        /** False when group or others can read it; run chmod 600 on it. */
        readonly private: boolean;
        /** Count only: the dictionary itself is never printed. */
        readonly redact_terms: number;
        readonly retention_days: number | null;
        readonly sources: {
          readonly claude_code: boolean;
          readonly codex: boolean;
        };
      };
}

export interface DistillConversationsCommand {
  /** Labels unlabeled clusters now, whatever their number and age. */
  readonly groupPending?: boolean;
  readonly limit: number;
  readonly plan: boolean;
  /** `owner/name` of a registered repository: only its store. */
  readonly repo?: string;
  readonly scope: ConversationStoreScope;
}

export type DistillConversationsResult =
  | (DistillConversationsReport & {
      /** `null` in a runtime without a provider. */
      readonly provider: ProviderDistillationReport | null;
      readonly state: "completed";
    })
  | {
      readonly missing_settings: readonly string[];
      readonly state: "disabled";
    };

/** Conversation jobs by state over every existing store. */
export type ConversationJobCounts = Readonly<
  Record<ConversationDistillJob["state"], number>
>;

export interface ConversationAdminOperations {
  /**
   * `distill-conversations`: plan and create conversation jobs, and send
   * them to the provider when the settings allow it.
   */
  distill(
    command: DistillConversationsCommand,
  ): Promise<DistillConversationsResult>;
  /** `null` finishes an interrupted purge without adding a condition. */
  purge(criteria: PurgeCriteria | null): Promise<PurgeResult>;
  /** Counts for the purge confirmation; writes nothing. */
  previewPurge(criteria: PurgeCriteria | null): Promise<PurgePreview>;
  resetKey(options: { readonly restart: boolean }): Promise<ResetKeyResult>;
  status(): Promise<ConversationStatusReport>;
}

/** CLI operations over the conversation data area of one storage root. */
export class ConversationAdminService implements ConversationAdminOperations {
  readonly #storageRoot: string;
  readonly #store: ConversationStore;
  readonly #coordinator: ConversationJobCoordinator | undefined;
  readonly #jobStores: ConversationJobStores | undefined;
  readonly #provider: ProviderConversationDistillationService | undefined;

  readonly #repositories:
    | (() => Promise<readonly ResolvedRepository[]>)
    | undefined;

  constructor(
    storageRoot: string,
    options: ConversationStoreOptions & {
      /** Without it conversation jobs are only created, never sent. */
      readonly createProviderAdapter?: (
        config: RepoKnowledgeConfig,
      ) => LlmProviderAdapter;
      /** The registry, to tell an ambiguous held name from an unknown one. */
      readonly repositories?: () => Promise<readonly ResolvedRepository[]>;
    } = {},
  ) {
    const { createProviderAdapter, repositories, ...storeOptions } = options;
    this.#storageRoot = storageRoot;
    this.#repositories = repositories;
    // With the registry, purge stage 5 and reset-key stage 3 reach the
    // stores; without it (tests of the data area alone) they touch none.
    this.#jobStores =
      repositories === undefined
        ? undefined
        : storageRootJobStores(storageRoot, repositories);
    this.#coordinator =
      this.#jobStores === undefined
        ? undefined
        : new ConversationJobCoordinator(
            this.#jobStores,
            storeOptions.clock === undefined ? {} : { now: storeOptions.clock },
          );
    const coordinator = this.#coordinator;
    this.#store = new ConversationStore(storageRoot, {
      ...(coordinator === undefined ? {} : { followUp: coordinator }),
      ...storeOptions,
    });
    if (
      createProviderAdapter !== undefined &&
      repositories !== undefined &&
      coordinator !== undefined &&
      this.#jobStores !== undefined
    ) {
      // `distill` tightened the file's mode; --plan must leave it alone.
      const loadConfig = () =>
        loadConversationDistillationConfig(storageRoot, {
          tightenPermissions: false,
        });
      this.#provider = new ProviderConversationDistillationService({
        conversations: this.#store,
        coordinator,
        createAdapter: createProviderAdapter,
        loadConfig,
        ...(storeOptions.clock === undefined
          ? {}
          : { now: storeOptions.clock }),
        policies: async () =>
          conversationPolicies(
            storageRoot,
            await repositories(),
            (await loadConfig()).config,
          ),
        storageRoot,
        stores: this.#jobStores,
      });
    }
  }

  /**
   * Neither problem hides the other: an invalid config is reported in place
   * of the summary, and an unreadable data area in place of its counts.
   */
  async status(): Promise<ConversationStatusReport> {
    const store = await this.#store
      .status()
      .then((status) => this.#markAmbiguous(status))
      .then((status) => this.#withEvidenceKeyWarnings(status))
      .catch((error: unknown) => {
        // Store errors and filesystem errors (EACCES, ...) alike.
        const code = (error as { code?: unknown }).code;
        if (typeof code !== "string" || !(error instanceof Error)) throw error;
        return {
          data_error: {
            code,
            file:
              error instanceof ConversationStoreError
                ? (error.file ?? null)
                : null,
            message: error.message,
          },
        };
      });
    // A store that cannot be read is named; status still runs.
    const { jobs, jobs_error } = await this.#jobCounts();
    let loaded: Awaited<ReturnType<typeof loadConversationDistillationConfig>>;
    try {
      loaded = await loadConversationDistillationConfig(this.#storageRoot, {
        tightenPermissions: false,
      });
    } catch (error) {
      if (!(error instanceof ConversationConfigError)) throw error;
      // An IO error leaves it unknown whether the file exists.
      return {
        config: {
          error: error.code,
          present: error.code === "CONVERSATION_CONFIG_IO_ERROR" ? null : true,
        },
        jobs,
        jobs_error,
        knowledge: null,
        ...store,
      };
    }
    const { config, present, private: isPrivate } = loaded;
    return {
      config: {
        assistant_context: config.assistantContext,
        enabled: config.enabled,
        exclude_projects: config.excludeProjects.length,
        present,
        private: isPrivate,
        redact_terms: config.redactTerms.length,
        retention_days: config.retentionDays,
        sources: {
          claude_code: config.enabled && config.sources.claudeCode.enabled,
          codex: config.enabled && config.sources.codex.enabled,
        },
      },
      jobs,
      jobs_error,
      knowledge: await this.#knowledgeStats(config.thresholds),
      ...store,
    };
  }

  /** Read without writing to any store, like the job counts. */
  async #knowledgeStats(
    thresholds: ConversationThresholds,
  ): Promise<ConversationKnowledgeStats | null> {
    if (this.#jobStores === undefined) return null;
    try {
      const views = await readRemoteKnowledge(
        await this.#jobStores.existing(),
        () => [],
      );
      return conversationKnowledgeStats(
        views.map(({ storeId, view }) => ({
          snapshot: view.snapshot,
          storeId,
        })),
        thresholds,
      );
    } catch {
      // Doctor diagnoses the store; status still runs.
      return null;
    }
  }

  /**
   * Marks held names that several registered repositories answer to (a
   * current name and another's alias): ingest holds them rather than pick
   * one, and registering does not help. An unreadable registry marks none.
   */
  async #markAmbiguous(
    status: ConversationStatus,
  ): Promise<ConversationStatus> {
    const held = status.projects.unregistered;
    if (held.length === 0 || this.#repositories === undefined) return status;
    let repositories: readonly ResolvedRepository[];
    try {
      repositories = await this.#repositories();
    } catch {
      return status;
    }
    const ids = repoIdsByName(repositories);
    let any = false;
    const unregistered = held.map((entry) => {
      if ((ids.get(entry.name_with_owner.toLowerCase())?.size ?? 0) < 2) {
        return entry;
      }
      any = true;
      return { ambiguous: true as const, ...entry };
    });
    if (!any) return status;
    return {
      ...status,
      projects: {
        ...status.projects,
        guidance: [...status.projects.guidance, AMBIGUOUS_NAME_GUIDANCE],
        unregistered,
      },
    };
  }

  async distill(
    command: DistillConversationsCommand,
  ): Promise<DistillConversationsResult> {
    if (this.#coordinator === undefined || this.#repositories === undefined) {
      throw new RepoKnowledgeCliError(
        "CLI_COMMAND_UNAVAILABLE",
        "distill-conversations needs the repository registry",
        REPO_KNOWLEDGE_CLI_EXIT.failure,
      );
    }
    // --plan writes nothing, the config file's mode included.
    const { config, present } = await loadConversationDistillationConfig(
      this.#storageRoot,
      { tightenPermissions: !command.plan },
    );
    const missing = [
      ...(present ? [] : ["conversation-distillation.json"]),
      ...(config.enabled ? [] : ["enabled"]),
    ];
    if (missing.length > 0) {
      return { missing_settings: missing, state: "disabled" };
    }
    const repositories = await this.#repositories();
    const ids = repoIdsByName(repositories);
    // A name resolves through the registry's current names and aliases, so a
    // rename keeps it on the repository; a name two repositories answer to
    // names both. Stored utterances keep the name from ingest time.
    const resolve = (names: readonly string[]) =>
      new Set(
        names.flatMap((name) => [...(ids.get(name.toLowerCase()) ?? [])]),
      );
    let repoId: string | undefined;
    if (command.repo !== undefined) {
      // Like the registry's own lookup: a name two repositories answer to
      // is refused, not guessed.
      const matches = [...resolve([command.repo])];
      const [match] = matches;
      if (match === undefined || matches.length > 1) {
        throw new RepoKnowledgeCliError(
          "CLI_ARGUMENT_INVALID",
          match === undefined
            ? `${command.repo} is not registered; run repo-knowledge setup ${command.repo}`
            : `${command.repo} names more than one registered repository; remove the stale registration or alias`,
        );
      }
      repoId = match;
    }
    const request = {
      config,
      ...(await conversationPolicies(this.#storageRoot, repositories, config)),
      limit: command.limit,
      plan: command.plan,
      ...(repoId === undefined ? {} : { repoId }),
      scope: repoId === undefined ? command.scope : ("repository" as const),
    };
    const report =
      this.#provider === undefined
        ? {
            ...(await this.#coordinator.distill(this.#store, request)),
            provider: null,
          }
        : await this.#provider.distill({
            distill: request,
            groupPending: command.groupPending === true,
          });
    return { ...report, state: "completed" };
  }

  /** A store that cannot be read is diagnosed by doctor; status still runs. */
  async #withEvidenceKeyWarnings(
    status: ConversationStatus,
  ): Promise<ConversationStatus> {
    if (this.#jobStores === undefined) return status;
    const warnings = await conversationEvidenceKeyWarnings(
      this.#jobStores,
      status.key,
    ).catch(() => []);
    return warnings.length === 0
      ? status
      : { ...status, warnings: [...status.warnings, ...warnings] };
  }

  /** Job counts by state, read without writing to any store. */
  async #jobCounts(): Promise<{
    readonly jobs: ConversationJobCounts | null;
    readonly jobs_error: ConversationJobsError | null;
  }> {
    if (this.#jobStores === undefined) return { jobs: null, jobs_error: null };
    const counts: Record<ConversationDistillJob["state"], number> = {
      awaiting_finalize: 0,
      done: 0,
      failed: 0,
      pending: 0,
      processing: 0,
      skipped: 0,
    };
    const failed = (error: unknown, storeId: string | null) => {
      const code = (error as { code?: unknown }).code;
      return {
        jobs: null,
        jobs_error: {
          code: typeof code === "string" ? code : "UNKNOWN",
          store_id: storeId,
        },
      };
    };
    let stores: readonly ConversationJobStore[];
    try {
      // A damaged registry hides which stores exist, not the rest of status.
      stores = await this.#jobStores.existing();
    } catch (error) {
      return failed(error, null);
    }
    for (const store of stores) {
      let jobs: readonly ConversationDistillJob[];
      try {
        jobs = await readConversationJobs(store);
      } catch (error) {
        return failed(error, store.repoId);
      }
      for (const job of jobs) counts[job.state] += 1;
    }
    return { jobs: counts, jobs_error: null };
  }

  purge(criteria: PurgeCriteria | null): Promise<PurgeResult> {
    return this.#store.purge(criteria);
  }

  previewPurge(criteria: PurgeCriteria | null): Promise<PurgePreview> {
    return this.#store.previewPurge(criteria);
  }

  resetKey(options: { readonly restart: boolean }): Promise<ResetKeyResult> {
    return this.#store.resetKey(options);
  }
}

/**
 * Repositories whose conversations must not be sent: `repoPolicies` denials
 * (from config.json) and `excludeProjects` name entries, resolved through
 * the registry's current names and aliases.
 */
export async function conversationPolicies(
  storageRoot: string,
  repositories: readonly ResolvedRepository[],
  config: ConversationDistillationConfig,
): Promise<ConversationPolicies> {
  const ids = repoIdsByName(repositories);
  const resolve = (names: readonly string[]) =>
    new Set(names.flatMap((name) => [...(ids.get(name.toLowerCase()) ?? [])]));
  const denied = resolve(await deniedRepositories(storageRoot));
  const excluded = resolve(
    config.excludeProjects.filter((entry) => !entry.startsWith("/")),
  );
  return {
    isDenied: (id) => denied.has(id),
    isExcluded: (id) => excluded.has(id),
    repoIdsNamed: (name) => [...resolve([name])],
  };
}

/** Names `repoPolicies` refuses transmission for; none without config.json. */
async function deniedRepositories(storageRoot: string): Promise<string[]> {
  const { repoPolicies } = await loadStorageRootConfig(storageRoot);
  return Object.entries(repoPolicies)
    .filter(([, policy]) => policy.allowCloudTransmission === false)
    .map(([name]) => name);
}

export const AMBIGUOUS_NAME_GUIDANCE =
  "Some held names (marked ambiguous) are the current name or an alias of more than one registered repository: remove the stale registration or alias so each name maps to one repository.";

/** Lower-cased current names and aliases, each with the repositories it names. */
function repoIdsByName(
  repositories: readonly ResolvedRepository[],
): Map<string, Set<string>> {
  const ids = new Map<string, Set<string>>();
  for (const repository of repositories) {
    for (const name of [repository.currentName, ...repository.aliases]) {
      const key = name.toLowerCase();
      const set = ids.get(key) ?? new Set<string>();
      set.add(repository.repoId);
      ids.set(key, set);
    }
  }
  return ids;
}
