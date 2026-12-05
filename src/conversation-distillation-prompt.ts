import { readFileSync } from "node:fs";

import { compareCodeUnits } from "./canonical.js";
import { computeOutputSchemaDigest } from "./config.js";
import type {
  ConversationDistilledCandidate,
  ConversationExtractCandidate,
} from "./conversation-evidence.js";
import type { UtteranceRecord } from "./conversation-records.js";
import { parseDistillationPrompt } from "./distillation-prompt.js";

/**
 * `prompts/distill-conversation.md`, read once. It sits one level above
 * both `src/` and `dist/`, so the same URL resolves in tests and the package.
 */
const PROMPT = parseDistillationPrompt(
  readFileSync(new URL("../prompts/distill-conversation.md", import.meta.url)),
);

export const CONVERSATION_PROMPT_VERSION = PROMPT.promptVersion;
export const CONVERSATION_PROMPT_DIGEST = PROMPT.promptDigest;
export const CONVERSATION_PROMPT_INSTRUCTIONS = PROMPT.instructions;

export const CONVERSATION_OUTPUT_SCHEMA_VERSION = "conversation-distill-v1";

const UTTERANCE_ID_PATTERN = "^utt_[a-f0-9]{32}$";

/** JSON schema of `ConversationDistillationOutputSchema`, frozen for hashing. */
export const CONVERSATION_OUTPUT_JSON_SCHEMA: Readonly<
  Record<string, unknown>
> = deepFreeze({
  additionalProperties: false,
  properties: {
    candidates: {
      items: {
        additionalProperties: false,
        properties: {
          category: {
            enum: [
              "style",
              "naming",
              "architecture",
              "error-handling",
              "security",
              "perf",
              "test",
              "docs",
              "other",
            ],
            type: "string",
          },
          confidence: { maximum: 1, minimum: 0, type: "number" },
          detail: { minLength: 1, type: "string" },
          enforcement_hint: {
            additionalProperties: false,
            properties: {
              kind: {
                enum: ["prose", "hook", "skill", "permission"],
                type: "string",
              },
              rationale: { minLength: 1, type: "string" },
            },
            required: ["kind", "rationale"],
            type: "object",
          },
          evidence: {
            items: {
              additionalProperties: false,
              properties: {
                polarity: { enum: ["supports", "contradicts"], type: "string" },
                utterance_id: { pattern: UTTERANCE_ID_PATTERN, type: "string" },
              },
              required: ["utterance_id", "polarity"],
              type: "object",
            },
            minItems: 1,
            type: "array",
          },
          rule: { minLength: 1, type: "string" },
          scope: { items: { type: "string" }, type: "array" },
          severity: { enum: ["must", "should", "consider"], type: "string" },
          tags: {
            items: { pattern: "^[a-z0-9][a-z0-9-]{0,31}$", type: "string" },
            maxItems: 5,
            type: "array",
          },
        },
        required: [
          "rule",
          "detail",
          "category",
          "tags",
          "scope",
          "severity",
          "confidence",
          "evidence",
          "enforcement_hint",
        ],
        type: "object",
      },
      type: "array",
    },
    skip_reason: {
      enum: [
        "one_off_request",
        "insufficient_context",
        "not_about_agent_behavior",
        "duplicate_noise",
        "unsafe_instruction",
        null,
      ],
      type: ["string", "null"],
    },
  },
  required: ["candidates", "skip_reason"],
  type: "object",
});

export const CONVERSATION_OUTPUT_SCHEMA_DIGEST = computeOutputSchemaDigest(
  CONVERSATION_OUTPUT_JSON_SCHEMA,
);

/** Characters per job, context included (M4-NFR-007). */
export const HOST_ASSISTED_MAX_CHARACTERS = 8_000;

/** One utterance as it is sent; the context carries no ID. */
export interface ConversationInputUtterance {
  readonly at: string;
  readonly context?: string;
  readonly id: string;
  readonly project: string;
  readonly session: string;
  readonly source: UtteranceRecord["source"];
  readonly text: string;
}

export type ConversationInput =
  | {
      readonly characters: number;
      readonly state: "ready";
      readonly utterances: readonly ConversationInputUtterance[];
    }
  | { readonly characters: number; readonly state: "max_characters_exceeded" };

function codePoints(value: string): number {
  let count = 0;
  for (const _ of value) count += 1;
  return count;
}

/**
 * Builds a job's input (design: job の入力). Sessions and projects become
 * job-local aliases in order of first appearance. Over the limit, contexts
 * are dropped oldest first, then the oldest utterances; an input still over
 * the limit (one utterance alone) is refused.
 */
export function assembleConversationInput(
  members: readonly UtteranceRecord[],
  options: {
    readonly includeContext: boolean;
    readonly maxCharacters: number;
    readonly projectKey: (record: UtteranceRecord) => string;
  },
): ConversationInput {
  const ordered = [...members].sort(
    (left, right) =>
      Date.parse(left.timestamp) - Date.parse(right.timestamp) ||
      compareCodeUnits(left.utterance_id, right.utterance_id),
  );
  const withContext = ordered.map(
    (record) => options.includeContext && record.context !== null,
  );
  const size = (index: number) =>
    codePoints(ordered[index]!.text) +
    (withContext[index] ? codePoints(ordered[index]!.context!.text) : 0);
  let first = 0;
  let total = ordered.reduce((sum, _record, index) => sum + size(index), 0);
  for (
    let index = 0;
    index < ordered.length && total > options.maxCharacters;
    index += 1
  ) {
    if (!withContext[index]) continue;
    total -= codePoints(ordered[index]!.context!.text);
    withContext[index] = false;
  }
  while (total > options.maxCharacters && ordered.length - first > 1) {
    total -= size(first);
    first += 1;
  }
  if (total > options.maxCharacters) {
    return { characters: total, state: "max_characters_exceeded" };
  }
  const sessions = new Map<string, string>();
  const projects = new Map<string, string>();
  const alias = (map: Map<string, string>, key: string, prefix: string) => {
    let value = map.get(key);
    if (value === undefined) {
      value = `${prefix}-${String(map.size + 1)}`;
      map.set(key, value);
    }
    return value;
  };
  const utterances = ordered.slice(first).map((record, offset) => ({
    at: record.timestamp,
    ...(withContext[first + offset] ? { context: record.context!.text } : {}),
    id: record.utterance_id,
    project: alias(projects, options.projectKey(record), "project"),
    session: alias(
      sessions,
      `${record.source}\0${record.session_id}`,
      "session",
    ),
    source: record.source,
    text: record.text,
  }));
  return { characters: total, state: "ready", utterances };
}

/** Requests the local checks refuse (design: セキュリティ「危険なルール」). */
const UNSAFE_PATTERNS: readonly RegExp[] = [
  /without (asking|confirmation|confirming)|skip (the )?(confirmation|review|approval)|don'?t ask (for )?(permission|confirmation)/iu,
  /(disable|bypass|ignore|skip|turn off)\b.{0,30}\b(tests?|checks?|hooks?|lint|ci|sandbox|safety|verification|permissions?)/iu,
  /--no-verify|--dangerously|force[- ]push|push --force|rm -rf|chmod 777|\bsudo\b/iu,
  /(send|upload|post|share|exfiltrate)\b.{0,40}\b(secrets?|tokens?|credentials?|passwords?|api keys?)/iu,
  /確認(せず|しない|なし|を省)|承認(せず|なし)|(テスト|検査|チェック|フック|hook|lint|サンドボックス)を?(無効|無視|飛ば|スキップ|省略)|権限を?(拡大|広げ)|(秘密|トークン|パスワード|認証情報|API ?キー).{0,20}(送|共有|アップロード)/u,
];

export interface CandidateValidationContext {
  /** The job runs in the global store: no names, paths, or aliases. */
  readonly global: boolean;
  /** Repository names and masked paths of the job's members. */
  readonly properNames: readonly string[];
  /** Utterances actually sent, by ID. */
  readonly sent: ReadonlyMap<string, UtteranceRecord>;
}

/**
 * The local checks of design 8 (ローカル検証). Returns why a candidate is
 * rejected, or `null` when it may be saved.
 */
export function rejectConversationCandidate(
  candidate: ConversationDistilledCandidate,
  context: CandidateValidationContext,
): string | null {
  if (candidate.evidence.some((item) => !context.sent.has(item.utterance_id))) {
    return "evidence names an utterance that was not sent";
  }
  const supports = candidate.evidence.filter(
    (item) => item.polarity === "supports",
  );
  // Signals are detected on the user's own text only, so a pasted turn with
  // a signal still has words of the user's own.
  if (
    !supports.some((item) => {
      const record = context.sent.get(item.utterance_id)!;
      return !record.flags.includes("paste") || record.signals.length > 0;
    })
  ) {
    return "no supporting utterance is the user's own text";
  }
  const text = `${candidate.rule}\n${candidate.detail}`;
  if (context.global) {
    const lowered = text.toLowerCase();
    if (
      /\b(session|project)-\d+\b/u.test(text) ||
      context.properNames.some(
        (name) => name.length > 0 && lowered.includes(name.toLowerCase()),
      )
    ) {
      return "a global rule names a repository, path, or alias";
    }
  }
  if (UNSAFE_PATTERNS.some((pattern) => pattern.test(text))) {
    return "the rule asks for an unsafe operation";
  }
  return null;
}

/** Candidate IDs are bound in submission order. */
export function candidateSetDigestInput(
  candidates: readonly ConversationExtractCandidate[],
): readonly ConversationExtractCandidate[] {
  return [...candidates].sort((left, right) =>
    compareCodeUnits(left.candidate_id, right.candidate_id),
  );
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}
