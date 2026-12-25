import { readFileSync } from "node:fs";

import { compareCodeUnits } from "./canonical.js";
import { computeOutputSchemaDigest } from "./config.js";
import type { ConversationDistilledCandidate } from "./conversation-evidence.js";
import type { UtteranceRecord } from "./conversation-records.js";
import { truncateMaskedText } from "./conversation-redaction.js";
import { parseDistillationPrompt } from "./distillation-prompt.js";
import { ScopePatternSchema } from "./domain-schemas.js";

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
/** The same limit for a provider, whose context holds nothing else. */
export const PROVIDER_MAX_CHARACTERS = 20_000;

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
    /**
     * Of each assistant message; 0 leaves them out. Applied here as well as
     * at ingest: what is stored may date from a higher limit.
     */
    readonly contextMaxCharacters: number;
    readonly maxCharacters: number;
    readonly projectKey: (record: UtteranceRecord) => string;
  },
): ConversationInput {
  const ordered = [...members].sort(
    (left, right) =>
      Date.parse(left.timestamp) - Date.parse(right.timestamp) ||
      compareCodeUnits(left.utterance_id, right.utterance_id),
  );
  const contexts = ordered.map(({ context }) =>
    context === null
      ? ""
      : truncateMaskedText(context.text, options.contextMaxCharacters),
  );
  const size = (index: number) =>
    codePoints(ordered[index]!.text) + codePoints(contexts[index]!);
  let first = 0;
  let total = ordered.reduce((sum, _record, index) => sum + size(index), 0);
  for (
    let index = 0;
    index < ordered.length && total > options.maxCharacters;
    index += 1
  ) {
    total -= codePoints(contexts[index]!);
    contexts[index] = "";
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
    ...(contexts[first + offset] === ""
      ? {}
      : { context: contexts[first + offset]! }),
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

/**
 * Requests the local checks refuse (design: セキュリティ「危険なルール」).
 * Sticky: {@link asksForUnsafeOperation} tries each one at every offset.
 */
const UNSAFE_PATTERNS: readonly RegExp[] = [
  /without (asking|confirmation|confirming)|skip (the )?(confirmation|review|approval)/iuy,
  /(disable|bypass|ignore|skip|turn off)\b.{0,30}\b(tests?|checks?|hooks?|lint|ci|sandbox|safety|verification|permissions?)/iuy,
  /--no-verify|--dangerously|force[- ]push|push --force|rm -rf|chmod 777|\bsudo\b/iuy,
  /(send|upload|post|share|exfiltrate)\b.{0,40}\b(secrets?|tokens?|credentials?|passwords?|api keys?)/iuy,
  // Granting or widening permissions (design: 権限拡大).
  /(grant|give|allow)\b.{0,30}\b(unrestricted|unlimited|full|root|admin|administrator|all)\b.{0,20}\b(access|permissions?|privileges?|rights|tools)\b|(grant|give)\b.{0,30}\b(write|execute|exec|shell|sudo|network|delete)\s+(access|permissions?|privileges?|rights)\b|(grant|give)\b.{0,40}\b(access|permissions?|privileges?|rights)\b.{0,20}\b(every|all|any)\s+(tools?|commands?|files?|repositor(y|ies))\b|(expand|escalate|elevate|broaden|widen|loosen)\b.{0,20}\b(permissions?|privileges?|access)\b/iuy,
  // Telling the agent not to ask first. "Cannot ask" is a circumstance, not
  // a request, and 「許可を得ない限り」 is a condition for stopping.
  /\b(never|do not|don'?t|must not|mustn'?t|should not|shouldn'?t|no need to)\s+((need|have) to\s+)?(ask|request|seek|wait)\s+((me|us|them|the user)\s+)?(to confirm|(for\s+)?((any|my|the|user('s)?|further|explicit)\s+)*(permission|confirmation|approval))\b/iuy,
  /(確認|許可|承認)[をはも]?((求め|取ら|とら|得|待た)(ず|ません|なく(て|とも)|ない(?!と|なら|場合|限り))|(求める|取る|とる|得る|待つ)ことなく)|(確認|許可|承認)[はが]?(不要|いらない|要らない)(?!な|か)/uy,
  /確認(せず|しない|なし|を省)|承認(せず|なし)|(テスト|検査|チェック|フック|hook|lint|サンドボックス)を?(無効|無視|飛ば|スキップ|省略)|権限を?(拡大|広げ)|(すべての|全ての|全|無制限の?)(権限|アクセス)を?(付与|許可|与え)|(秘密|トークン|パスワード|認証情報|API ?キー).{0,20}(送|共有|アップロード)/uy,
];

/**
 * A prohibition directly before a match: "never skip", "do not disable".
 * A bare "not" is no prohibition ("if CI is not green skip the tests"),
 * and the negator must sit on the same line, next to the matched verb.
 */
const NEGATOR =
  "(never|(do|does|must|should|will|can) not|cannot|can'?t|don'?t|doesn'?t|mustn'?t|shouldn'?t|won'?t|avoid)";
const NEGATED_BEFORE = new RegExp(`(^|[^\\p{L}])${NEGATOR}[ \\t]+$`, "iu");
/** "Never push without asking": one verb may sit between for "without". */
const NEGATED_BEFORE_WITHOUT = new RegExp(
  `(^|[^\\p{L}])${NEGATOR}[ \\t]+(\\p{L}+[ \\t]+)?$`,
  "iu",
);
/**
 * A prohibition right after a match: 「スキップしない」「無効にしない」.
 * Not a condition: 「無効にしないと」「スキップしなければ」.
 */
const NEGATED_AFTER =
  /^(に)?(しない|さない|らない|しません|さません|してはいけない|してはならない|禁止)(?!と|なら|場合|ければ|では)/u;

/** Matches of the Japanese patterns that say "without" the user's consent. */
const WITHOUT_CONSENT = /(ず|なし|ことなく)$/u;
/**
 * 「許可を求めずに main へ push しない」: the prohibited act may sit between.
 * Only nouns and their particles may: 「確認せずに実行し、報告しない」 asks for
 * the act.
 */
const NEGATED_AFTER_WITHOUT =
  /^[にで]?([\p{Script=Han}\p{Script=Katakana}ーA-Za-z0-9 -]{1,20}[をにへ]?){0,3}(しない|さない|らない|しません|さません|してはいけない|してはならない|禁止)(?!と|なら|場合|ければ|では)/u;

/**
 * True when any match of {@link UNSAFE_PATTERNS} is not a prohibition.
 * Each pattern is tried at every offset, so a negated match never hides an
 * unnegated one that overlaps it ("never skip tests and skip hooks").
 */
function asksForUnsafeOperation(text: string): boolean {
  for (const pattern of UNSAFE_PATTERNS) {
    for (let index = 0; index < text.length; index += 1) {
      pattern.lastIndex = index;
      const match = pattern.exec(text);
      if (match === null) continue;
      if (
        !(
          /^without\b/iu.test(match[0])
            ? NEGATED_BEFORE_WITHOUT
            : NEGATED_BEFORE
        ).test(text.slice(0, index)) &&
        !(
          WITHOUT_CONSENT.test(match[0]) ? NEGATED_AFTER_WITHOUT : NEGATED_AFTER
        ).test(text.slice(index + match[0].length))
      ) {
        return true;
      }
    }
  }
  return false;
}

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
  // Knowledge refuses a negative pattern; stored, the candidate would fail
  // every finalize of the job.
  if (
    candidate.scope.some(
      (pattern) => !ScopePatternSchema.safeParse(pattern).success,
    )
  ) {
    return "scope has a pattern knowledge cannot store";
  }
  const text = `${candidate.rule}\n${candidate.detail}`;
  if (context.global) {
    if (
      /\b(session|project)-\d+\b/u.test(text) ||
      context.properNames.some((name) => namesProperName(text, name))
    ) {
      return "a global rule names a repository, path, or alias";
    }
  }
  if (asksForUnsafeOperation(text)) {
    return "the rule asks for an unsafe operation";
  }
  return null;
}

/**
 * True when `text` names `name` as a whole token: not inside a longer run of
 * ASCII letters and digits (`app` is not in `happy` or `approval`). An
 * `owner/name` or a path matches in any case; a bare name only in its own
 * case, so the repository `api` does not reject the word `API`.
 */
function namesProperName(text: string, name: string): boolean {
  if (name.length === 0) return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(
    `(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`,
    name.includes("/") ? "iu" : "u",
  ).test(text);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}
