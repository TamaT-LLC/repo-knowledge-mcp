import { AnthropicProviderAdapter } from "./anthropic-provider.js";
import type { RepoKnowledgeConfig } from "./domain-schemas.js";
import type { LlmProviderAdapter } from "./llm-provider.js";
import { OpenAiProviderAdapter } from "./openai-provider.js";
import { XaiProviderAdapter } from "./xai-provider.js";

/** The subscription CLI adapter of `llm.mode`, with `llm.model` as default. */
export function createConfiguredProviderAdapter(
  config: RepoKnowledgeConfig,
): LlmProviderAdapter {
  const options =
    config.llm.model === null ? {} : { defaultModel: config.llm.model };
  switch (config.llm.mode) {
    case "openai":
      return new OpenAiProviderAdapter(options);
    case "xai":
      return new XaiProviderAdapter(options);
    case "anthropic":
    case "disabled":
      return new AnthropicProviderAdapter(options);
  }
}
