import { loadStorageRootConfig } from "./config.js";
import type { LoadedConversationConfig } from "./conversation-config.js";
import type { RepoKnowledgeConfig } from "./domain-schemas.js";
import type {
  LlmProviderAdapter,
  LlmProviderError,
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

/**
 * What a request holds may no longer be sent: a repository was denied, or an
 * utterance removed, after the request was built. Only that request is lost.
 */
export class ConversationContentWithheldError extends Error {
  readonly code = "CONVERSATION_CONTENT_WITHHELD";

  constructor() {
    super("the content chosen for this request may no longer be sent");
    this.name = "ConversationContentWithheldError";
  }
}

/**
 * The provider did answer, but not usably: the next request may still work.
 * Judged by the code, because the CLI adapters call every failure `system`.
 */
export function isUnusableAnswer({ code }: LlmProviderError): boolean {
  return (
    code === "PROVIDER_RESPONSE_INVALID" ||
    code === "PROVIDER_RESPONSE_TRUNCATED"
  );
}

export interface ConversationProviderSessionOptions {
  readonly createAdapter: (config: RepoKnowledgeConfig) => LlmProviderAdapter;
  readonly loadConversationConfig: () => Promise<LoadedConversationConfig>;
  readonly storageRoot: string;
}

/**
 * The only way conversation content reaches a provider. Every request reads
 * the settings again, so withdrawing the consent or switching `llm.mode`
 * during a run stops the next one, and has the caller check its content once
 * more: locks were waited for since it was chosen. Neither check waits for a
 * lock, and the content is counted before, with the choice of what is sent.
 */
export class ConversationProviderSession {
  readonly #options: ConversationProviderSessionOptions;

  constructor(options: ConversationProviderSessionOptions) {
    this.#options = options;
  }

  async transmission(): Promise<ConversationProviderTransmissionDecision> {
    return evaluateConversationProviderTransmission(
      await loadStorageRootConfig(this.#options.storageRoot),
      await this.#options.loadConversationConfig(),
    );
  }

  async send(
    request: Pick<
      StructuredCompletionRequest,
      "input" | "jsonSchema" | "system"
    >,
    /** Whether the content may be sent by the policies as they are now. */
    maySend: () => Promise<boolean>,
  ): Promise<StructuredCompletionResponse> {
    assertNoSensitiveContent(request.input, "conversation_provider_payload");
    if (!(await maySend())) throw new ConversationContentWithheldError();
    const config = await loadStorageRootConfig(this.#options.storageRoot);
    const decision = evaluateConversationProviderTransmission(
      config,
      await this.#options.loadConversationConfig(),
    );
    if (!decision.allowed) {
      throw new ConversationTransmissionRefusedError(decision.missing_settings);
    }
    return this.#options.createAdapter(config).completeStructured({
      ...request,
      ...(decision.model === null ? {} : { model: decision.model }),
    });
  }
}
