import type {
  ConversationSourceSelection,
  LoadedConversationConfig,
} from "./conversation-config.js";
import {
  canonicalizeJson,
  compareCodeUnits,
  sortAndDedupeStrings,
} from "./canonical.js";
import {
  resolveRepositoryTransmissionState,
  type InitializedStorage,
  type RepositoryTransmissionState,
} from "./config.js";
import { renderTransmissionDisclosure } from "./cli-render.js";
import type { DoctorReport } from "./doctor-service.js";
import type {
  CommentObservation,
  LlmConfig,
  RepoKnowledgeConfig,
} from "./domain-schemas.js";
import {
  getLlmProviderDefinition,
  type EnabledLlmProviderMode,
} from "./llm-provider-config.js";
import { evaluateConversationProviderTransmission } from "./provider-transmission.js";
import { resolveTypeSafeCredential } from "./jev-client.js";
import type { RepositoryResolution } from "./repository-resolver.js";
import type { SetupState, SetupStateStore } from "./setup-state-store.js";
import type { SyncCheckpoint } from "./sync-checkpoint-store.js";
import type { SyncRepoSummary } from "./sync-repo-service.js";
import type { CliRedistillResult } from "./cli.js";
import type { TerminalActivityUpdate } from "./terminal-progress.js";

export const DEFAULT_SETUP_LOOKBACK_DAYS = 90;
const ALL_HISTORY_SYNC_BOUNDARY = "1970-01-01T00:00:00.000Z";

export interface GuidedSetupRequest {
  readonly allHistory?: boolean;
  readonly repo?: string;
  readonly since?: string;
  readonly workspacePath?: string;
}

export interface SetupConfirmationRequest {
  readonly defaultValue: boolean;
  readonly id: string;
  readonly message: string;
}

export interface SetupTextInputRequest {
  readonly id: string;
  readonly message: string;
}

export interface GuidedSetupPrompt {
  confirm(request: SetupConfirmationRequest): Promise<boolean>;
  input?(request: SetupTextInputRequest): Promise<string>;
  progress?(update: TerminalActivityUpdate): void;
  notice?(message: string): void;
}

export interface SetupTrustCandidate {
  readonly actorId: string;
  readonly alreadyTrusted: boolean;
  readonly commentCount: number;
  readonly login: string;
}

export interface GuidedSetupResult {
  readonly config_path: string;
  readonly doctor: DoctorReport["summary"];
  readonly initial_sync: {
    readonly scope: {
      readonly mode: "all-history" | "since";
      readonly since: string | null;
    };
    readonly summary: SyncRepoSummary;
  };
  readonly repository: {
    readonly id: string;
    readonly name: string;
    readonly storage_path: string;
    readonly workspace_path: string | null;
  };
  /** Present only when the conversation-source stage was offered. */
  readonly conversation_sources?: {
    readonly claude_code: boolean;
    readonly codex: boolean;
  };
  /** Present only when the conversation-provider stage was offered. */
  readonly conversation_provider?: {
    /** The mode consented to now, or null when the user declined. */
    readonly consented_mode: EnabledLlmProviderMode | null;
  };
  readonly resumed: boolean;
  readonly state_path: string;
  readonly storage_root: string;
  readonly transmission: RepositoryTransmissionState;
  readonly trust: {
    readonly candidates: number;
    readonly selected: readonly {
      readonly actor_id: string;
      readonly login: string;
    }[];
  };
}

export interface GuidedSetupDependencies {
  readonly clock?: () => Date;
  initializeStorage(): Promise<InitializedStorage>;
  prepareRepository(repository: RepositoryResolution): Promise<void>;
  readTrustCandidates(
    repository: RepositoryResolution,
    config: RepoKnowledgeConfig,
  ): Promise<readonly SetupTrustCandidate[]>;
  redistill(repository: RepositoryResolution): Promise<CliRedistillResult>;
  readSyncCheckpoint(
    repository: RepositoryResolution,
  ): Promise<SyncCheckpoint | null>;
  resolveRepository(
    request: GuidedSetupRequest,
    config: RepoKnowledgeConfig,
  ): Promise<RepositoryResolution>;
  runDoctor(repository: RepositoryResolution): Promise<DoctorReport>;
  stateStore(repository: RepositoryResolution): SetupStateStore;
  sync(
    repository: RepositoryResolution,
    request: { readonly since?: string },
  ): Promise<SyncRepoSummary>;
  updateConfig(
    configPath: string,
    update: (current: RepoKnowledgeConfig) => unknown,
  ): Promise<RepoKnowledgeConfig>;
  typesafeApiKeyAvailable?(): boolean;
  /** Offers the optional conversation-source stage when provided. */
  readonly conversationSources?: SetupConversationSources;
  /** Offers the optional conversation-provider stage when provided. */
  readonly conversationProvider?: SetupConversationProvider;
}

/** Local-only conversation ingest, offered once while no config exists. */
export interface SetupConversationSources {
  configured(): Promise<boolean>;
  /** False when a config appeared meanwhile and was left as it is. */
  enable(selection: ConversationSourceSelection): Promise<boolean>;
}

/** Consent to send conversation content to the configured LLM provider. */
export interface SetupConversationProvider {
  loadConfig(): Promise<LoadedConversationConfig>;
  /** False when the config is no longer there or no longer enabled. */
  consent(mode: EnabledLlmProviderMode): Promise<boolean>;
}

export const CONVERSATION_SOURCES_UNREADABLE_NOTICE =
  "conversation-distillation.json exists but could not be read; conversation ingest was left unchanged. Run repo-knowledge conversations status for details.";

export const CONVERSATION_SOURCES_WRITE_FAILED_NOTICE =
  "conversation-distillation.json could not be written; conversation ingest was left off. Run repo-knowledge setup again to retry.";

export const CONVERSATION_SOURCES_UNCONFIRMED_NOTICE =
  "conversation-distillation.json exists, but setup could not confirm that the sources chosen now were saved; conversation ingest may be on. Run repo-knowledge conversations status to check.";

export const CONVERSATION_SOURCES_UNKNOWN_NOTICE =
  "conversation-distillation.json could not be written, and setup could not check whether it exists; conversation ingest may be on or off. Run repo-knowledge conversations status to check.";

export const CONVERSATION_SOURCES_RACED_NOTICE =
  "conversation-distillation.json was created while setup waited; it was left unchanged. Run repo-knowledge conversations status to see its sources.";

export const CONVERSATION_SOURCES_NOTICE =
  "Optional: repo-knowledge can read your local Claude Code and Codex conversation logs to find instructions you repeat. Ingest runs locally: it stores only turns with correction signals, masked, in the private storage root, keeps the last assistant reply of each log (masked) with its read position for the next run, and sends nothing anywhere. Change or turn it off later in conversation-distillation.json.";

export const CONVERSATION_PROVIDER_UNCONFIRMED_NOTICE =
  "Setup could not confirm that the consent was saved in conversation-distillation.json. Check provider.allowConversationContentTransmission and provider.consentedMode there, or run repo-knowledge setup again.";

/** Shows where the logs come from beside where their content would go. */
function renderConversationProviderNotice(
  config: LoadedConversationConfig["config"],
  mode: EnabledLlmProviderMode,
): string {
  const { assistantContext, sources } = config;
  // Turning a source off keeps what it stored, so both are always named.
  const ingest = (source: { readonly enabled: boolean }) =>
    source.enabled ? "ingest on" : "ingest off, but stored messages count";
  return [
    "Optional: repo-knowledge can distill the stored conversation instructions with your LLM provider.",
    `  Conversation logs from: Claude Code (${ingest(sources.claudeCode)}), Codex (${ingest(sources.codex)})`,
    `  Would be sent to: ${getLlmProviderDefinition(mode).displayName}`,
    "Sent, after masking: your messages that carry correction signals, the rules and labels distilled from them, and existing rules to compare them with.",
    assistantContext.enabled
      ? `Also sent by default: the first ${String(assistantContext.maxCharacters)} characters (after masking) of the assistant message before each of them. Set assistantContext.enabled to false in conversation-distillation.json to leave it out.`
      : "The assistant message before each of them is not sent: assistantContext is off.",
    "Masking cannot recognize every secret. This consent is separate from the one for repository content, and covers this provider only.",
  ].join("\n");
}

export type GuidedSetupErrorCode =
  | "SETUP_CONFIG_CONFLICT"
  | "SETUP_DOCTOR_FAILED"
  | "SETUP_PREPARATION_FAILED"
  | "SETUP_PROVIDER_MODE_REQUIRED"
  | "SETUP_PROVIDER_MODEL_REQUIRED"
  | "SETUP_REPOSITORY_MISMATCH"
  | "SETUP_RESUME_SCOPE_MISMATCH"
  | "SETUP_STATE_MISMATCH"
  | "SETUP_SYNC_FAILED";

export class GuidedSetupError extends Error {
  constructor(
    readonly code: GuidedSetupErrorCode,
    message: string,
    readonly details: Readonly<Record<string, unknown>> = {},
    options?: ErrorOptions,
  ) {
    super(`${code}: ${message}`, options);
    this.name = "GuidedSetupError";
  }
}

interface SetupResolution {
  readonly repository: RepositoryResolution;
  readonly stateStore: SetupStateStore;
  readonly storage: InitializedStorage;
  readonly state: SetupState | null;
}

interface SetupTrustConfiguration {
  readonly candidates: readonly SetupTrustCandidate[];
  readonly config: RepoKnowledgeConfig;
  readonly configBeforeTrust: RepoKnowledgeConfig;
  readonly selected: readonly SetupTrustCandidate[];
  readonly state: SetupState;
}

/** Coordinates one safe, resumable personal setup session. */
export class GuidedSetupService {
  private readonly clock: () => Date;

  constructor(private readonly dependencies: GuidedSetupDependencies) {
    this.clock = dependencies.clock ?? (() => new Date());
  }

  /** Runs resumable setup, disclosing effective consent before the initial sync. */
  async run(
    request: GuidedSetupRequest,
    prompt: GuidedSetupPrompt,
  ): Promise<GuidedSetupResult> {
    const resolution = await this.resolve(request, prompt);
    const resumed = resolution.state !== null;
    const configured = await this.configure(resolution, request, prompt);
    prompt.notice?.(
      `Before initial sync for ${resolution.repository.currentName}:\n` +
        renderTransmissionDisclosure(
          resolveRepositoryTransmissionState(
            configured.config,
            resolution.repository.currentName,
          ),
        ),
    );
    const synced = await this.syncInitial(
      resolution,
      configured.state,
      resumed,
      prompt,
    );
    const trust = await this.configureTrust(
      resolution,
      configured.config,
      synced.state,
      prompt,
    );
    const { state, doctor: finalDoctor } = await this.finish(
      resolution,
      trust,
      prompt,
    );
    const conversationSources = await this.configureConversationSources(prompt);
    const { repository, stateStore, storage } = resolution;
    const { config, selected, candidates } = trust;
    const conversationProvider = await this.configureConversationProvider(
      config,
      prompt,
    );
    const syncSummary = synced.summary;

    return {
      config_path: storage.configPath,
      ...(conversationSources === null
        ? {}
        : { conversation_sources: conversationSources }),
      ...(conversationProvider === null
        ? {}
        : { conversation_provider: conversationProvider }),
      doctor: finalDoctor.summary,
      initial_sync: {
        scope: {
          mode: state.initial_since === null ? "all-history" : "since",
          since: state.initial_since,
        },
        summary: syncSummary,
      },
      repository: {
        id: repository.repoId,
        name: repository.currentName,
        storage_path: repository.absolutePath,
        workspace_path: repository.workspacePath ?? null,
      },
      resumed,
      state_path: stateStore.path,
      storage_root: storage.rootPath,
      transmission: resolveRepositoryTransmissionState(
        config,
        repository.currentName,
      ),
      trust: {
        candidates: candidates.length,
        selected: selected.map((candidate) => ({
          actor_id: candidate.actorId,
          login: candidate.login,
        })),
      },
    };
  }

  /**
   * The optional stage: skipped without the dependency or when a
   * conversation config already exists, so a rerun never overrides it.
   */
  private async configureConversationSources(
    prompt: GuidedSetupPrompt,
  ): Promise<{
    readonly claude_code: boolean;
    readonly codex: boolean;
  } | null> {
    const sources = this.dependencies.conversationSources;
    if (sources === undefined) return null;
    try {
      if (await sources.configured()) return null;
    } catch {
      // A file exists but cannot be used: it is the user's to fix, and the
      // rest of setup has already succeeded.
      prompt.notice?.(CONVERSATION_SOURCES_UNREADABLE_NOTICE);
      return null;
    }
    prompt.notice?.(CONVERSATION_SOURCES_NOTICE);
    const claudeCode = await prompt.confirm({
      defaultValue: false,
      id: "conversations.claude-code",
      message: "Ingest Claude Code conversation logs (~/.claude) locally?",
    });
    const codex = await prompt.confirm({
      defaultValue: false,
      id: "conversations.codex",
      message: "Ingest Codex conversation logs (~/.codex) locally?",
    });
    if (claudeCode || codex) {
      let applied: boolean;
      try {
        applied = await runSetupActivity(
          prompt,
          "setup.conversations",
          "Enabling conversation sources",
          () => sources.enable({ claudeCode, codex }),
        );
      } catch {
        // An optional stage: the rest of setup has already succeeded. The
        // write can fail after the file was published (syncing the
        // directory), so say what is on disk, not what was intended.
        const written = await sources.configured().catch(() => null);
        prompt.notice?.(
          written === null
            ? CONVERSATION_SOURCES_UNKNOWN_NOTICE
            : written
              ? CONVERSATION_SOURCES_UNCONFIRMED_NOTICE
              : CONVERSATION_SOURCES_WRITE_FAILED_NOTICE,
        );
        return null;
      }
      if (!applied) {
        prompt.notice?.(CONVERSATION_SOURCES_RACED_NOTICE);
        return null;
      }
    }
    return { claude_code: claudeCode, codex };
  }

  /**
   * The optional stage: offered while conversation ingest is on, a provider
   * is configured, and its mode has no consent yet (so again after the mode
   * changed). Declining writes nothing.
   */
  private async configureConversationProvider(
    config: RepoKnowledgeConfig,
    prompt: GuidedSetupPrompt,
  ): Promise<{
    readonly consented_mode: EnabledLlmProviderMode | null;
  } | null> {
    const provider = this.dependencies.conversationProvider;
    const { mode } = config.llm;
    if (provider === undefined || mode === "disabled") return null;
    // An unreadable file was already reported by the sources stage.
    const loaded = await provider.loadConfig().catch(() => null);
    if (
      loaded === null ||
      !loaded.config.enabled ||
      evaluateConversationProviderTransmission(config, loaded).allowed
    ) {
      return null;
    }
    prompt.notice?.(renderConversationProviderNotice(loaded.config, mode));
    const accepted = await prompt.confirm({
      defaultValue: false,
      id: "conversations.provider",
      message: `Send masked conversation content to ${getLlmProviderDefinition(mode).displayName}?`,
    });
    if (!accepted) return { consented_mode: null };
    const saved = await runSetupActivity(
      prompt,
      "setup.conversation-provider",
      "Saving the conversation provider consent",
      () => provider.consent(mode),
    ).catch(() => false);
    if (saved) return { consented_mode: mode };
    // An optional stage: the rest of setup has already succeeded.
    prompt.notice?.(CONVERSATION_PROVIDER_UNCONFIRMED_NOTICE);
    return null;
  }

  private async resolve(
    request: GuidedSetupRequest,
    prompt: GuidedSetupPrompt,
  ): Promise<SetupResolution> {
    return runSetupActivity(
      prompt,
      "setup.resolve",
      "Resolving repository and private storage",
      async () => {
        const storage = await this.dependencies.initializeStorage();
        const repository = await this.dependencies.resolveRepository(
          request,
          storage.config,
        );
        const stateStore = this.dependencies.stateStore(repository);
        const state = await stateStore.read();
        assertStateMatches(state, repository, request);
        return { repository, state, stateStore, storage };
      },
    );
  }

  /** Persists global setup choices without replacing repository consent overrides. */
  private async configure(
    resolution: SetupResolution,
    request: GuidedSetupRequest,
    prompt: GuidedSetupPrompt,
  ) {
    const { repository, stateStore, storage } = resolution;
    let state = resolution.state;
    const initialSince =
      state?.initial_since ?? initialSinceFor(request, this.clock());
    const initialConfig = storage.config;
    const transmission =
      state === null
        ? await chooseTransmission(
            initialConfig,
            repository.currentName,
            prompt,
            this.dependencies.typesafeApiKeyAvailable?.() ??
              resolveTypeSafeCredential() !== null,
          )
        : configuredGlobalTransmission(initialConfig);

    let configBeforeSetup = initialConfig;
    const config = await this.dependencies.updateConfig(
      storage.configPath,
      (current) => {
        configBeforeSetup = current;
        return setupConfig(current, repository, transmission);
      },
    );
    await runSetupActivity(
      prompt,
      "setup.prepare",
      "Preparing the local repository store",
      async () => {
        try {
          await this.dependencies.prepareRepository(repository);
        } catch (error) {
          await rollbackConfig(
            this.dependencies,
            storage.configPath,
            config,
            configBeforeSetup,
          );
          throw new GuidedSetupError(
            "SETUP_PREPARATION_FAILED",
            "repository preparation failed; config changes were rolled back",
            {},
            { cause: error },
          );
        }
      },
    );
    try {
      await runSetupActivity(
        prompt,
        "setup.preflight",
        "Running preflight health checks",
        async () => {
          const report = await this.dependencies.runDoctor(repository);
          if (!report.ok) {
            throw new GuidedSetupError(
              "SETUP_DOCTOR_FAILED",
              doctorFailureMessage(
                report,
                "doctor failed before initial sync; config changes were rolled back",
              ),
              { checks: report.checks, summary: report.summary },
            );
          }
          return report;
        },
      );
    } catch (error) {
      await rollbackConfig(
        this.dependencies,
        storage.configPath,
        config,
        configBeforeSetup,
      );
      if (error instanceof GuidedSetupError) throw error;
      throw new GuidedSetupError(
        "SETUP_DOCTOR_FAILED",
        "doctor could not complete before initial sync; config changes were rolled back",
        {},
        { cause: error },
      );
    }

    const now = this.clock().toISOString();
    state ??= {
      created_at: now,
      initial_since: initialSince,
      phase: "configured",
      repo_id: repository.repoId,
      repository: repository.currentName,
      schema_version: 1,
      updated_at: now,
      workspace_path: repository.workspacePath ?? null,
    };
    state = await stateStore.write({
      ...state,
      repository: repository.currentName,
      updated_at: now,
      workspace_path: repository.workspacePath ?? state.workspace_path,
    });
    return { config, state };
  }

  private async syncInitial(
    { repository, stateStore }: SetupResolution,
    state: SetupState,
    resumed: boolean,
    prompt: GuidedSetupPrompt,
  ) {
    const configuredState = state;

    const syncSummary = await runSetupActivity(
      prompt,
      "setup.sync",
      "Syncing pull request reviews",
      async () => {
        const checkpoint =
          await this.dependencies.readSyncCheckpoint(repository);
        const syncRequest = initialSyncRequest(
          configuredState,
          checkpoint,
          resumed,
        );
        const summary = await this.dependencies.sync(repository, syncRequest);
        if (summary.failed > 0) {
          throw new GuidedSetupError(
            "SETUP_SYNC_FAILED",
            "initial sync was partial; rerun setup to resume from the durable checkpoint",
            { summary },
          );
        }
        return summary;
      },
    );
    state = await stateStore.write({
      ...state,
      phase: state.phase === "configured" ? "synced" : state.phase,
      updated_at: this.clock().toISOString(),
    });

    return { state, summary: syncSummary };
  }

  private async configureTrust(
    { repository, stateStore, storage }: SetupResolution,
    config: RepoKnowledgeConfig,
    state: SetupState,
    prompt: GuidedSetupPrompt,
  ): Promise<SetupTrustConfiguration> {
    const candidates = await runSetupActivity(
      prompt,
      "setup.trust",
      "Finding human reviewer trust candidates",
      () => this.dependencies.readTrustCandidates(repository, config),
    );
    const selected: SetupTrustCandidate[] = [];
    for (const candidate of candidates) {
      if (candidate.alreadyTrusted) continue;
      if (
        await prompt.confirm({
          defaultValue: false,
          id: `trust.${candidate.actorId}`,
          message:
            `Trust human reviewer ${candidate.login} (${candidate.actorId}, ` +
            `${String(candidate.commentCount)} observed comment(s))?`,
        })
      ) {
        selected.push(candidate);
      }
    }

    let configBeforeTrust = config;
    if (selected.length > 0) {
      config = await this.dependencies.updateConfig(
        storage.configPath,
        (current) => {
          configBeforeTrust = current;
          return {
            ...current,
            trust: {
              ...current.trust,
              trustedActorIds: sortAndDedupeStrings([
                ...current.trust.trustedActorIds,
                ...selected.map((candidate) => candidate.actorId),
              ]),
              trustedLogins: sortAndDedupeStrings([
                ...current.trust.trustedLogins,
                ...selected.map((candidate) => candidate.login),
              ]),
            },
          };
        },
      );
    }
    const shouldRedistill =
      state.phase === "trust-configured" ||
      selected.length > 0 ||
      (state.phase === "synced" &&
        candidates.some((candidate) => candidate.alreadyTrusted));
    if (shouldRedistill) {
      state = await stateStore.write({
        ...state,
        phase: "trust-configured",
        updated_at: this.clock().toISOString(),
      });
      await runSetupActivity(
        prompt,
        "setup.redistill",
        "Queuing review knowledge with updated trust",
        () => this.dependencies.redistill(repository),
      );
    }

    return { candidates, config, configBeforeTrust, selected, state };
  }

  private async finish(
    { repository, stateStore, storage }: SetupResolution,
    { config, configBeforeTrust, selected, state }: SetupTrustConfiguration,
    prompt: GuidedSetupPrompt,
  ) {
    let finalDoctor: DoctorReport;
    try {
      finalDoctor = await runSetupActivity(
        prompt,
        "setup.doctor",
        "Running final health checks",
        async () => {
          const report = await this.dependencies.runDoctor(repository);
          if (!report.ok) {
            throw new GuidedSetupError(
              "SETUP_DOCTOR_FAILED",
              doctorFailureMessage(
                report,
                "doctor failed after setup; newly selected trust settings were rolled back",
              ),
              { checks: report.checks, summary: report.summary },
            );
          }
          return report;
        },
      );
    } catch (error) {
      await rollbackSelectedTrust({
        configAfterTrust: config,
        configBeforeTrust,
        dependencies: this.dependencies,
        selected,
        state,
        stateStore,
        storageConfigPath: storage.configPath,
        updatedAt: this.clock().toISOString(),
      });
      if (error instanceof GuidedSetupError) throw error;
      throw new GuidedSetupError(
        "SETUP_DOCTOR_FAILED",
        "doctor could not complete after setup; newly selected trust settings were rolled back",
        {},
        { cause: error },
      );
    }
    state = await stateStore.write({
      ...state,
      phase: "complete",
      updated_at: this.clock().toISOString(),
    });
    return { state, doctor: finalDoctor };
  }
}

async function runSetupActivity<Result>(
  prompt: GuidedSetupPrompt,
  id: string,
  label: string,
  operation: () => Promise<Result>,
): Promise<Result> {
  prompt.progress?.({ id, label, state: "started" });
  try {
    const result = await operation();
    prompt.progress?.({ id, label, state: "succeeded" });
    return result;
  } catch (error) {
    prompt.progress?.({ id, label, state: "failed" });
    throw error;
  }
}

/** Selects only unambiguous, non-external human identities. */
export function collectSetupTrustCandidates(
  comments: readonly CommentObservation[],
  config: RepoKnowledgeConfig,
): readonly SetupTrustCandidate[] {
  const humans = comments.filter(isSetupHumanObservation);
  const actorsByLogin = new Map<string, Set<string>>();
  for (const comment of humans) {
    const actorId = comment.actor.actor_id!;
    const login = comment.actor.login!;
    addSetValue(actorsByLogin, login, actorId);
  }

  const observationsByActor = new Map<
    string,
    Array<{ login: string; observedAt: string; updatedAt: string }>
  >();
  for (const comment of humans) {
    const actorId = comment.actor.actor_id!;
    const login = comment.actor.login!;
    if (actorsByLogin.get(login)?.size !== 1) continue;
    const observations = observationsByActor.get(actorId) ?? [];
    observations.push({
      login,
      observedAt: comment.observed_at,
      updatedAt: comment.updated_at,
    });
    observationsByActor.set(actorId, observations);
  }
  return [...observationsByActor.entries()]
    .map(([actorId, observations]): SetupTrustCandidate => {
      const aliases = sortAndDedupeStrings(
        observations.map((observation) => observation.login),
      );
      const current = [...observations].sort(compareHumanObservations).at(-1)!;
      return {
        actorId,
        alreadyTrusted:
          config.trust.trustedActorIds.includes(actorId) ||
          aliases.some((login) => config.trust.trustedLogins.includes(login)),
        commentCount: observations.length,
        login: current.login,
      };
    })
    .sort(
      (left, right) =>
        right.commentCount - left.commentCount ||
        compareCodeUnits(left.login, right.login) ||
        compareCodeUnits(left.actorId, right.actorId),
    );
}

function isSetupHumanObservation(comment: CommentObservation): boolean {
  const actor = comment.actor;
  return (
    actor.actor_kind === "user" &&
    actor.provider === "human" &&
    actor.actor_id !== undefined &&
    actor.login !== null &&
    actor.author_association !== undefined &&
    !actor.login.toLocaleLowerCase("en-US").endsWith("[bot]") &&
    !isExternalAssociation(actor.author_association)
  );
}

function compareHumanObservations(
  left: {
    readonly login: string;
    readonly observedAt: string;
    readonly updatedAt: string;
  },
  right: {
    readonly login: string;
    readonly observedAt: string;
    readonly updatedAt: string;
  },
): number {
  return (
    compareCodeUnits(left.observedAt, right.observedAt) ||
    compareCodeUnits(left.updatedAt, right.updatedAt) ||
    compareCodeUnits(left.login, right.login)
  );
}

/** Preserves an explicit setup boundary or derives the default lookback date. */
function initialSinceFor(
  request: GuidedSetupRequest,
  now: Date,
): string | null {
  if (request.allHistory === true) return null;
  if (request.since !== undefined) return request.since;
  return new Date(
    now.getTime() - DEFAULT_SETUP_LOOKBACK_DAYS * 24 * 60 * 60 * 1_000,
  ).toISOString();
}

/** Chooses an initial boundary without widening a resumed checkpoint's saved scope. */
function initialSyncRequest(
  state: SetupState,
  checkpoint: SyncCheckpoint | null,
  resumed: boolean,
): { readonly since?: string } {
  if (checkpoint === null) {
    return state.initial_since === null ? {} : { since: state.initial_since };
  }
  if (resumed) return {};
  if (state.initial_since !== null) {
    return Date.parse(state.initial_since) <
      Date.parse(checkpoint.cursor.last_updated_at)
      ? { since: state.initial_since }
      : {};
  }
  return {
    since: ALL_HISTORY_SYNC_BOUNDARY,
  };
}

/** Offers global opt-ins while explaining the selected repository's effective policy. */
async function chooseTransmission(
  config: RepoKnowledgeConfig,
  repository: string,
  prompt: GuidedSetupPrompt,
  typesafeApiKeyAvailable: boolean,
): Promise<{
  readonly hostAssisted: boolean;
  readonly mergeClassifier: boolean;
  readonly provider: boolean;
  readonly providerMode: EnabledLlmProviderMode | null;
  readonly providerModel: string | null;
}> {
  const current = configuredGlobalTransmission(config);
  const effective = resolveRepositoryTransmissionState(config, repository);
  const provider =
    current.provider ||
    (await prompt.confirm({
      defaultValue: false,
      id: "transmission.provider",
      message:
        "Provider route sends review comment bodies and diff hunks through a locally logged-in subscription CLI. " +
        `Current repository route: ${effective.provider ? "on" : "off"}. ` +
        "Enable the global default for all repositories sharing this storage, including future repositories, and choose Claude Code, Codex, or Grok CLI? " +
        repositoryConsentGuidance(
          "allowCloudTransmission",
          effective.repository_overrides.provider,
        ),
    }));
  const configuredMode = enabledProviderMode(config.llm);
  const providerMode = provider
    ? (configuredMode ?? (await readProviderMode(prompt)))
    : configuredMode;
  const configuredModel =
    providerMode !== null && providerMode === configuredMode
      ? config.llm.model
      : null;
  const providerModel = provider
    ? (configuredModel ??
      (await readProviderModel(prompt, requiredProviderMode(providerMode))))
    : config.llm.model;
  const mergeClassifier =
    current.mergeClassifier ||
    (provider &&
      typesafeApiKeyAvailable &&
      (await prompt.confirm({
        defaultValue: false,
        id: "transmission.merge-classifier",
        message:
          "Use TypeSafe Jev for merge classification? Candidate and possible-match rule summaries will be sent to TypeSafe. " +
          `Current repository Jev route: ${effective.merge_classifier ? "on" : "off"}. ` +
          "Enable the global default for all repositories sharing this storage, including future repositories? " +
          repositoryConsentGuidance(
            "allowCloudMergeClassification",
            effective.repository_overrides.merge_classifier,
          ),
      })));
  const hostAssisted =
    current.hostAssisted ||
    (await prompt.confirm({
      defaultValue: false,
      id: "transmission.host-assisted",
      message:
        "Host-assisted route returns review comment bodies to the connected MCP host model. " +
        "Enable it globally for all repositories sharing this storage, including future repositories? " +
        "Host-assisted consent has no repository override; use separate storage to isolate its scope. " +
        "External-distillation opt-out does not disable normal approved-rule outputs to a connected MCP client.",
    }));
  return {
    hostAssisted,
    mergeClassifier,
    provider,
    providerMode,
    providerModel,
  };
}

async function readProviderMode(
  prompt: GuidedSetupPrompt,
): Promise<EnabledLlmProviderMode> {
  if (prompt.input === undefined) {
    throw new GuidedSetupError(
      "SETUP_PROVIDER_MODE_REQUIRED",
      "provider opt-in requires an LLM provider selection",
    );
  }
  for (;;) {
    const value = (
      await prompt.input({
        id: "transmission.provider-mode",
        message: "LLM provider (anthropic, openai, xai)",
      })
    )
      .trim()
      .toLocaleLowerCase("en-US");
    if (value === "anthropic" || value === "openai" || value === "xai") {
      return value;
    }
    if (value === "grok" || value === "x.ai") return "xai";
  }
}

async function readProviderModel(
  prompt: GuidedSetupPrompt,
  mode: EnabledLlmProviderMode,
): Promise<string> {
  const provider = getLlmProviderDefinition(mode);
  if (prompt.input === undefined) {
    throw new GuidedSetupError(
      "SETUP_PROVIDER_MODEL_REQUIRED",
      `provider opt-in requires a ${provider.displayName} model ID input`,
    );
  }
  for (;;) {
    const model = (
      await prompt.input({
        id: "transmission.provider-model",
        message: `${provider.displayName} subscription model ID (login: ${provider.loginCommand})`,
      })
    ).trim();
    if (model.length > 0) return model;
  }
}

/** Applies chosen global opt-ins and repository selection while preserving overrides. */
function setupConfig(
  current: RepoKnowledgeConfig,
  repository: RepositoryResolution,
  transmission: {
    readonly hostAssisted: boolean;
    readonly mergeClassifier: boolean;
    readonly provider: boolean;
    readonly providerMode?: EnabledLlmProviderMode | null;
    readonly providerModel?: string | null;
  },
): unknown {
  const workspacePath = repository.workspacePath;
  if (workspacePath !== undefined) {
    const mapped = current.workspaceMappings[workspacePath];
    if (
      mapped !== undefined &&
      mapped.toLocaleLowerCase("en-US") !==
        repository.currentName.toLocaleLowerCase("en-US")
    ) {
      throw new GuidedSetupError(
        "SETUP_REPOSITORY_MISMATCH",
        `workspace ${workspacePath} is already mapped to ${mapped}`,
        { requested: repository.currentName, workspace: workspacePath },
      );
    }
  }
  return {
    ...current,
    defaultRepo: current.defaultRepo ?? repository.currentName,
    hostAssistedDistillation: {
      ...current.hostAssistedDistillation,
      ...(transmission.hostAssisted
        ? { allowReviewContentTransmission: true, enabled: true }
        : {}),
    },
    llm: {
      ...current.llm,
      ...(transmission.provider
        ? {
            allowCloudTransmission: true,
            mode: requiredProviderMode(transmission.providerMode),
            model: transmission.providerModel ?? current.llm.model,
          }
        : {}),
    },
    mergeClassifier: {
      ...current.mergeClassifier,
      ...(transmission.mergeClassifier
        ? { allowCloudTransmission: true, mode: "jev" as const }
        : {}),
    },
    repos: sortAndDedupeStrings([...current.repos, repository.currentName]),
    workspaceMappings:
      workspacePath === undefined
        ? current.workspaceMappings
        : {
            ...current.workspaceMappings,
            [workspacePath]: repository.currentName,
          },
  };
}

/** Existing global opt-ins, never repository-effective values to be copied globally. */
function configuredGlobalTransmission(config: RepoKnowledgeConfig): {
  readonly hostAssisted: boolean;
  readonly mergeClassifier: boolean;
  readonly provider: boolean;
  readonly providerMode: EnabledLlmProviderMode | null;
} {
  return {
    hostAssisted:
      config.hostAssistedDistillation.enabled &&
      config.hostAssistedDistillation.allowReviewContentTransmission,
    mergeClassifier:
      config.mergeClassifier.mode === "jev" &&
      config.mergeClassifier.allowCloudTransmission,
    provider:
      config.llm.mode !== "disabled" && config.llm.allowCloudTransmission,
    providerMode: enabledProviderMode(config.llm),
  };
}

/** Converts the disabled mode to an absent provider choice without changing config. */
function enabledProviderMode(config: LlmConfig): EnabledLlmProviderMode | null {
  return config.mode === "disabled" ? null : config.mode;
}

/** Rejects a missing provider choice when an enabled route requires one. */
function requiredProviderMode(
  mode: EnabledLlmProviderMode | null | undefined,
): EnabledLlmProviderMode {
  if (mode === null || mode === undefined) {
    throw new TypeError(
      "enabled provider transmission requires a provider mode",
    );
  }
  return mode;
}

/** Explains override precedence and that declining a global opt-in preserves consent. */
function repositoryConsentGuidance(
  key: string,
  override: boolean | null,
): string {
  return (
    `repoPolicies.<owner/name>.${key} overrides this default. ` +
    (override === null
      ? "This repository currently inherits the global default. "
      : `This repository has an explicit ${String(override)} override, which setup preserves. `) +
    "No keeps existing consent unchanged; it does not revoke a repository override."
  );
}

function assertStateMatches(
  state: SetupState | null,
  repository: RepositoryResolution,
  request: GuidedSetupRequest,
): void {
  if (state === null) return;
  if (state.repo_id !== repository.repoId) {
    throw new GuidedSetupError(
      "SETUP_STATE_MISMATCH",
      "setup state belongs to another repository identity",
      { actual: state.repo_id, expected: repository.repoId },
    );
  }
  if (request.allHistory === true && state.initial_since !== null) {
    throw scopeMismatch(state.initial_since, null);
  }
  if (request.since !== undefined && request.since !== state.initial_since) {
    throw scopeMismatch(state.initial_since, request.since);
  }
}

function scopeMismatch(
  persisted: string | null,
  requested: string | null,
): GuidedSetupError {
  return new GuidedSetupError(
    "SETUP_RESUME_SCOPE_MISMATCH",
    "an interrupted setup must resume with its original initial-sync scope",
    { persisted, requested },
  );
}

function configsEqual(
  left: RepoKnowledgeConfig,
  right: RepoKnowledgeConfig,
): boolean {
  return canonicalizeJson(left) === canonicalizeJson(right);
}

async function rollbackConfig(
  dependencies: GuidedSetupDependencies,
  configPath: string,
  current: RepoKnowledgeConfig,
  original: RepoKnowledgeConfig,
): Promise<void> {
  if (configsEqual(current, original)) return;
  await dependencies.updateConfig(configPath, (latest) => {
    assertConfigUnchanged(latest, current, "setup rollback");
    return original;
  });
}

async function rollbackSelectedTrust(options: {
  readonly configAfterTrust: RepoKnowledgeConfig;
  readonly configBeforeTrust: RepoKnowledgeConfig;
  readonly dependencies: GuidedSetupDependencies;
  readonly selected: readonly SetupTrustCandidate[];
  readonly state: SetupState;
  readonly stateStore: SetupStateStore;
  readonly storageConfigPath: string;
  readonly updatedAt: string;
}): Promise<void> {
  if (options.selected.length === 0) return;
  await options.dependencies.updateConfig(
    options.storageConfigPath,
    (latest) => {
      assertConfigUnchanged(latest, options.configAfterTrust, "trust rollback");
      return options.configBeforeTrust;
    },
  );
  await options.stateStore.write({
    ...options.state,
    phase: "synced",
    updated_at: options.updatedAt,
  });
}

function assertConfigUnchanged(
  actual: RepoKnowledgeConfig,
  expected: RepoKnowledgeConfig,
  operation: string,
): void {
  if (configsEqual(actual, expected)) return;
  throw new GuidedSetupError(
    "SETUP_CONFIG_CONFLICT",
    `config changed concurrently during ${operation}; automatic rollback was refused`,
  );
}

function doctorFailureMessage(report: DoctorReport, prefix: string): string {
  const failures = report.checks
    .filter((check) => check.status === "fail")
    .map(
      (check) =>
        `${check.id}: ${check.message}` +
        (check.remedy === undefined ? "" : ` Remedy: ${check.remedy}`),
    );
  return failures.length === 0 ? prefix : `${prefix}; ${failures.join(" | ")}`;
}

function isExternalAssociation(value: string | undefined): boolean {
  return (
    value === "NONE" ||
    value === "FIRST_TIME_CONTRIBUTOR" ||
    value === "FIRST_TIMER"
  );
}

function addSetValue(
  target: Map<string, Set<string>>,
  key: string,
  value: string,
): void {
  const values = target.get(key) ?? new Set<string>();
  values.add(value);
  target.set(key, values);
}
