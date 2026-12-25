import { resolveRepositoryPolicy } from "./config.js";
import {
  RepoKnowledgeConfigSchema,
  RepositoryNameSchema,
  type RepoKnowledgeConfig,
} from "./domain-schemas.js";
import type { LoadedConversationConfig } from "./conversation-config.js";
import type { EnabledLlmProviderMode } from "./llm-provider-config.js";

export type ProviderTransmissionDeniedReason =
  | "cloud_transmission_disabled"
  | "mode_disabled"
  | "repository_policy_denied";

export type ProviderTransmissionDecision =
  | {
      readonly allowed: false;
      readonly reason: ProviderTransmissionDeniedReason;
    }
  | {
      readonly allowed: true;
      readonly mode: EnabledLlmProviderMode;
      readonly model: string | null;
    };

export type MergeClassifierTransmissionDeniedReason =
  | "cloud_transmission_disabled"
  | "mode_disabled"
  | "repository_policy_denied";

export type MergeClassifierTransmissionDecision =
  | {
      readonly allowed: false;
      readonly reason: MergeClassifierTransmissionDeniedReason;
    }
  | {
      readonly allowed: true;
      readonly model: string;
    };

/** Evaluates mode and the effective per-repository transmission opt-in. */
export function evaluateProviderTransmission(
  config: RepoKnowledgeConfig,
  repository: string,
): ProviderTransmissionDecision {
  const parsed = RepoKnowledgeConfigSchema.parse(config);
  const normalizedRepository = RepositoryNameSchema.parse(repository);
  if (parsed.llm.mode === "disabled") {
    return { allowed: false, reason: "mode_disabled" };
  }
  const policy = resolveRepositoryPolicy(parsed, normalizedRepository);
  if (!policy.allowCloudTransmission) {
    return {
      allowed: false,
      reason:
        parsed.repoPolicies[normalizedRepository]?.allowCloudTransmission ===
        false
          ? "repository_policy_denied"
          : "cloud_transmission_disabled",
    };
  }
  return {
    allowed: true,
    mode: parsed.llm.mode,
    model: parsed.llm.model,
  };
}

/** Evaluates the independent Jev merge-classification transmission opt-in. */
export function evaluateMergeClassifierTransmission(
  config: RepoKnowledgeConfig,
  repository: string,
): MergeClassifierTransmissionDecision {
  const parsed = RepoKnowledgeConfigSchema.parse(config);
  const normalizedRepository = RepositoryNameSchema.parse(repository);
  if (parsed.mergeClassifier.mode !== "jev") {
    return { allowed: false, reason: "mode_disabled" };
  }
  const policy = resolveRepositoryPolicy(parsed, normalizedRepository);
  if (!policy.allowCloudMergeClassification) {
    return {
      allowed: false,
      reason:
        parsed.repoPolicies[normalizedRepository]
          ?.allowCloudMergeClassification === false
          ? "repository_policy_denied"
          : "cloud_transmission_disabled",
    };
  }
  return {
    allowed: true,
    model: parsed.mergeClassifier.model,
  };
}

export type ConversationProviderTransmissionDecision =
  | {
      readonly allowed: false;
      /** Settings that keep the content local, in the order to fix them. */
      readonly missing_settings: readonly string[];
    }
  | {
      readonly allowed: true;
      readonly mode: EnabledLlmProviderMode;
      readonly model: string | null;
    };

/**
 * Evaluates the conversation content opt-in. It is its own consent: no
 * review content setting, and neither the host-assisted nor the merge
 * classifier one, ever stands in for it. The consent names the mode it was
 * given for, so switching `llm.mode` asks again.
 */
export function evaluateConversationProviderTransmission(
  config: RepoKnowledgeConfig,
  conversation: LoadedConversationConfig,
): ConversationProviderTransmissionDecision {
  const { llm } = config;
  const { enabled, provider } = conversation.config;
  const missing = [
    ...(conversation.present ? [] : ["conversation-distillation.json"]),
    ...(enabled ? [] : ["enabled"]),
    ...(provider.allowConversationContentTransmission
      ? []
      : ["provider.allowConversationContentTransmission"]),
    ...(llm.mode === "disabled" ? ["llm.mode"] : []),
    ...(provider.consentedMode === llm.mode ? [] : ["provider.consentedMode"]),
  ];
  return missing.length > 0 || llm.mode === "disabled"
    ? { allowed: false, missing_settings: missing }
    : { allowed: true, mode: llm.mode, model: llm.model };
}
