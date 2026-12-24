import {
  ConversationConfigError,
  loadConversationDistillationConfig,
  type ConversationDistillationConfig,
} from "./conversation-config.js";
import { ConversationStoreError } from "./conversation-key.js";
import {
  ConversationStore,
  type ConversationStatus,
  type ConversationStoreOptions,
  type PurgePreview,
  type PurgeResult,
  type ResetKeyResult,
} from "./conversation-store.js";
import type { PurgeCriteria } from "./conversation-records.js";
import type { ResolvedRepository } from "./repository-registry.js";
import { errorCodeOf } from "./error-code.js";

/** `conversations status`: settings summary plus data-area counts. */
export type ConversationStatusReport = ConversationStatusConfig &
  (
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

export interface ConversationAdminOperations {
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

  readonly #repositories:
    | (() => Promise<readonly ResolvedRepository[]>)
    | undefined;

  constructor(
    storageRoot: string,
    options: ConversationStoreOptions & {
      /** The registry, to tell an ambiguous held name from an unknown one. */
      readonly repositories?: () => Promise<readonly ResolvedRepository[]>;
    } = {},
  ) {
    const { repositories, ...storeOptions } = options;
    this.#storageRoot = storageRoot;
    this.#store = new ConversationStore(storageRoot, storeOptions);
    this.#repositories = repositories;
  }

  /**
   * Neither problem hides the other: an invalid config is reported in place
   * of the summary, and an unreadable data area in place of its counts.
   */
  async status(): Promise<ConversationStatusReport> {
    const store = await this.#store
      .status()
      .then((status) => this.#markAmbiguous(status))
      .catch((error: unknown) => {
        // Store errors and filesystem errors (EACCES, ...) alike.
        const code = errorCodeOf(error);
        if (code === undefined || !(error instanceof Error)) throw error;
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
      ...store,
    };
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
    const ids = new Map<string, Set<string>>();
    for (const repository of repositories) {
      for (const name of [repository.currentName, ...repository.aliases]) {
        const key = name.toLowerCase();
        const set = ids.get(key) ?? new Set<string>();
        set.add(repository.repoId);
        ids.set(key, set);
      }
    }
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

export const AMBIGUOUS_NAME_GUIDANCE =
  "Some held names (marked ambiguous) are the current name or an alias of more than one registered repository: remove the stale registration or alias so each name maps to one repository.";
