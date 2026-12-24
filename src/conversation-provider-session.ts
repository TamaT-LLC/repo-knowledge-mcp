import { join } from "node:path";

import { loadRepoKnowledgeConfig } from "./config.js";
import type { LoadedConversationConfig } from "./conversation-config.js";
import type { ConversationStore } from "./conversation-store.js";
import {
  RepoKnowledgeConfigSchema,
  type RepoKnowledgeConfig,
} from "./domain-schemas.js";
import type {
  LlmProviderAdapter,
  StructuredCompletionRequest,
  StructuredCompletionResponse,
} from "./llm-provider.js";
import {
  evaluateConversationProviderTransmission,
  type ConversationProviderTransmissionDecision,
} from "./provider-transmission.js";
import { assertNoSensitiveContent } from "./sensitive-content.js";

/** A setting that allows sending conversation content is no longer there. */
export class ConversationTransmissionRefusedError extends Error {
  constructor(readonly missingSettings: readonly string[]) {
    super(
      `conversation content is not sent without: ${missingSettings.join(", ")}`,
    );
    this.name = "ConversationTransmissionRefusedError";
  }
}

export interface ConversationProviderSessionOptions {
  readonly conversations: Pick<ConversationStore, "recordTransmission">;
  readonly createAdapter: (config: RepoKnowledgeConfig) => LlmProviderAdapter;
  readonly loadConversationConfig: () => Promise<LoadedConversationConfig>;
  readonly storageRoot: string;
}

/**
 * The only way conversation content reaches a provider. Every request reads
 * the settings again, so withdrawing the consent or switching `llm.mode`
 * during a run stops the next one.
 */
export class ConversationProviderSession {
  readonly #options: ConversationProviderSessionOptions;

  constructor(options: ConversationProviderSessionOptions) {
    this.#options = options;
  }

  async transmission(): Promise<ConversationProviderTransmissionDecision> {
    return evaluateConversationProviderTransmission(
      await this.#config(),
      await this.#options.loadConversationConfig(),
    );
  }

  /** `characters` counts the conversation content the request carries. */
  async send(
    request: Pick<
      StructuredCompletionRequest,
      "input" | "jsonSchema" | "system"
    >,
    characters: number,
  ): Promise<StructuredCompletionResponse> {
    assertNoSensitiveContent(request.input, "conversation_provider_payload");
    const config = await this.#config();
    const decision = evaluateConversationProviderTransmission(
      config,
      await this.#options.loadConversationConfig(),
    );
    if (!decision.allowed) {
      throw new ConversationTransmissionRefusedError(decision.missing_settings);
    }
    const adapter = this.#options.createAdapter(config);
    // Counted first: a request that fails may still have been received.
    await this.#options.conversations.recordTransmission(
      "provider",
      characters,
    );
    return adapter.completeStructured({
      ...request,
      ...(decision.model === null ? {} : { model: decision.model }),
    });
  }

  /** Without config.json every setting has its default: `llm.mode` is off. */
  async #config(): Promise<RepoKnowledgeConfig> {
    try {
      return await loadRepoKnowledgeConfig(
        join(this.#options.storageRoot, "config.json"),
      );
    } catch (error) {
      const cause = (error as { cause?: { code?: unknown } }).cause;
      if (cause?.code !== "ENOENT") throw error;
      return RepoKnowledgeConfigSchema.parse({});
    }
  }
}
