import { createHmac } from "node:crypto";

import { canonicalizeJson } from "./canonical.js";
import type { ConversationDistillationConfig } from "./conversation-config.js";
import type { ConversationSource } from "./conversation-records.js";
import type { UtteranceFields } from "./conversation-source.js";
import {
  redactConversationText,
  type ConversationRedactionOptions,
  truncateMaskedText,
} from "./conversation-redaction.js";
import { computeByteSha256 } from "./knowledge-document.js";

/**
 * Noise removal, human-confidence rules, and correction signals (design:
 * パイプライン 2 and 4). Everything here is pure: the ingest service supplies
 * what needs the file system (realpaths, `$TMPDIR`). Rule IDs and their
 * parameters are listed below and digested into `detector_version`.
 */

export type ExclusionRule =
  | "X-TOOL-RESULT"
  | "X-META"
  | "X-ORIGIN"
  | "X-USERTYPE"
  | "X-ENTRYPOINT"
  | "X-INJECTION"
  | "X-SLASH"
  | "X-TEMPLATE"
  | "X-SELF"
  | "X-DUP";

export type HumanRule =
  | "H-DELEGATION"
  | "H-FAST-LONG"
  | "H-AGENT-FORMAT"
  | "H-SESSION-START"
  | "H-UNKNOWN-ORIGIN"
  | "H-SDK-ALLOWLISTED";

export type CorrectionSignal =
  | "correction_keyword"
  | "explicit_future"
  | "after_interrupt"
  | "after_reject"
  | "repeated_instruction";

export type HumanConfidence = "high" | "low" | "medium";

/** One user turn as an adapter read it, before any rule is applied. */
export interface CandidateUtterance {
  readonly source: ConversationSource;
  readonly origin: "history" | "transcript";
  readonly text: string;
  /** Preceding assistant text (transcripts only); raw, never stored as is. */
  readonly context: string | null;
  /** Seconds since the preceding assistant output; transcripts only. */
  readonly secondsSinceAssistant: number | null;
  /** Interrupt or reject seen since the previous user turn. */
  readonly pending: readonly CorrectionSignal[];
  /** Whether this session's first utterance looked agent-written. */
  readonly agentStart: boolean | null;
  /** Fields absent from a source are `undefined`: their rules do not apply. */
  readonly fields: UtteranceFields;
}

/** Facts about the cwd that need the file system, resolved by the caller. */
export interface CandidateEnvironment {
  /** The cwd is a repo-knowledge temporary directory (`X-SELF`). */
  readonly selfRun: boolean;
  /** Realpath-normalized cwd, for `sdkAllowlist.cwdPrefix`. */
  readonly cwdRealpath: string | null;
}

export type NormalizedUtterance =
  | { readonly kind: "excluded"; readonly rule: ExclusionRule }
  | {
      readonly kind: "accepted";
      readonly flags: readonly string[];
      readonly human_confidence: HumanConfidence;
      readonly human_reasons: readonly HumanRule[];
      /** Text for this turn: pastes cut, injected blocks removed. */
      readonly text: string;
      /** `null` from history and when assistant context is off. */
      readonly context: string | null;
      readonly signals: readonly CorrectionSignal[];
      /** Whether this turn itself looks agent-written (session start). */
      readonly agentFormat: boolean;
    };

/** Values outside both lists are kept and lowered by `H-UNKNOWN-ORIGIN`. */
const ORIGIN_KINDS = {
  allow: ["human"],
  deny: ["task-notification", "peer", "agent", "subagent", "hook", "system"],
} as const;
const ENTRYPOINTS = {
  allow: [
    "cli",
    "claude-desktop",
    "claude-vscode",
    "codex_cli_rs",
    "codex_vscode",
  ],
  deny: ["sdk-ts", "sdk-py", "sdk-cli", "codex_exec", "codex_sdk_ts"],
} as const;

/** A turn starting with one of these was injected, not typed (`X-INJECTION`). */
const INJECTION_PREFIXES = [
  "<system-reminder>",
  "<task-notification>",
  "<environment_context>",
  "<user_instructions>",
  "<local-command-stdout>",
  "<local-command-stderr>",
  "<bash-stdout>",
  "<bash-stderr>",
  "<user-prompt-submit-hook>",
  "<command-message>",
] as const;
/** The same blocks inside a turn are removed before the rest is judged. */
const INJECTED_BLOCK =
  /<(system-reminder|task-notification|environment_context|user_instructions|local-command-stdout|local-command-stderr|bash-stdout|bash-stderr|user-prompt-submit-hook)>[\s\S]*?<\/\1>/gu;

/** Claude Code's expanded slash command markup. */
const SLASH_MARKUP =
  /^<command-name>\/?([^<]*)<\/command-name>\s*(?:<command-message>[\s\S]*?<\/command-message>\s*)?(?:<command-args>([\s\S]*?)<\/command-args>)?\s*$/u;
/**
 * `/name args` typed directly (history and Codex). A first word that is a
 * common top-level directory reads as a path, not a command.
 */
const SLASH_TYPED = /^\/[A-Za-z][\w:-]*(?=\s|$)/u;
const PATH_ROOTS = new Set([
  "/Applications",
  "/Users",
  "/Volumes",
  "/bin",
  "/dev",
  "/etc",
  "/home",
  "/mnt",
  "/opt",
  "/private",
  "/proc",
  "/root",
  "/sbin",
  "/srv",
  "/sys",
  "/tmp",
  "/usr",
  "/var",
  "/workspace",
]);

/** Built-in automation templates (`X-TEMPLATE`); users add their own. */
const BUILTIN_TEMPLATES = [
  "^This session is being continued from a previous conversation",
  "^Caveat: The messages below were generated by the user while running local commands",
  "^\\[Request interrupted by user",
  "^Please continue the conversation from where we left",
] as const;

/**
 * `H-DELEGATION`: a brief for another agent. Headings end at a
 * non-letter: `\b` never matches after Japanese text.
 */
const DELEGATION_OPENING =
  /^\s*(?:#{1,4}\s*(?:goal|task|context|background|objective|instructions?|requirements?|deliverables?|目的|背景|タスク|依頼|要件|指示|作業内容)(?![\p{L}\p{N}_])|(?:goal|task|context|objective|deliverables?|目的|タスク|依頼内容|作業内容)\s*[:：])/iu;
const NUMBERED_STEP = /^\s*\d+[.)]\s+\S/gmu;
const DELEGATION_MIN_CHARACTERS = 200;
const DELEGATION_MIN_STEPS = 3;

/** `H-AGENT-FORMAT`: handoffs, review reports, notifications. */
const AGENT_FORMAT_LINE =
  /^\s*(?:#{1,4}\s*(?:summary|handoff|hand-off|findings|review (?:result|summary)|status report|next steps|引き継ぎ|レビュー結果|作業報告|完了報告)(?![\p{L}\p{N}_])|\*\*(?:status|severity|result|summary|findings)\*\*\s*:|(?:severity|status|verdict|result)\s*:\s*(?:pass|fail|done|blocked|critical|high|medium|low|ok)\b|(?:handoff|hand-off|引き継ぎ)\s*[:：]|\[(?:agent|bot|subagent|notification)\]|(?:task|job|run)\s+(?:completed|finished|failed)\b)/imu;

/** `H-FAST-LONG`: a long turn sent right after assistant output. */
const FAST_LONG_SECONDS = 5;
const FAST_LONG_CHARACTERS = 500;

const SIGNAL_PATTERNS: Readonly<
  Record<
    "correction_keyword" | "explicit_future" | "repeated_instruction",
    readonly string[]
  >
> = {
  correction_keyword: [
    "違う",
    "ちがう",
    "そうじゃな",
    "そうではな",
    "じゃなくて",
    "ではなく",
    "やめて",
    "しないで",
    "使わないで",
    "間違",
    "戻して",
    "元に戻",
    "だめ",
    "ダメ",
    "不要",
    "いらない",
    "禁止",
    "\\bdon'?t\\b",
    "\\bdo not\\b",
    "\\bstop\\b",
    "\\bwrong\\b",
    "\\binstead\\b",
    "\\bnot what\\b",
    "\\brevert\\b",
    "\\bundo\\b",
    "\\bshould(?:n'?t| not)\\b",
    "^no\\b",
  ],
  explicit_future: [
    "今後",
    "これから(?:は|も)",
    "次から",
    "以後",
    "以降は",
    "毎回",
    "常に",
    "必ず",
    "いつも",
    "\\balways\\b",
    "\\bnever\\b",
    "\\bfrom now on\\b",
    "\\bgoing forward\\b",
    "\\bin the future\\b",
    "\\bevery time\\b",
  ],
  repeated_instruction: [
    "前(?:に)?も言",
    "何度も",
    "何回も",
    "さっきも",
    "また同じ",
    "言ったよね",
    "言ったでしょ",
    "\\bi (?:already )?(?:told|said)\\b",
    "\\bas i said\\b",
    "\\bagain\\b",
    "\\bonce more\\b",
  ],
};

/** Pastes are cut to this many characters and never searched for signals. */
export const PASTE_MAX_CHARACTERS = 300;
const PASTE_BLOCK = /<pasted_content>([\s\S]*?)(?:<\/pasted_content>|$)/gu;
const LONG_TURN_CHARACTERS = 2_000;
const LONG_PARAGRAPH_CHARACTERS = 300;
const LOG_LINE =
  /^\s*(?:\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}|\[(?:\d|(?:INFO|WARN|WARNING|ERROR|DEBUG|TRACE|FATAL)\])|(?:ERROR|WARN(?:ING)?|INFO|DEBUG|TRACE|FATAL)\b|at \S+ \(|at \S+:\d+|Traceback \(|File "[^"]+", line \d+|\S+\.\w+:\d+(?::\d+)?\b|[$>] |npm (?:ERR|WARN)|\+\+\+ |--- |@@ )/u;

/** Every rule and parameter that decides what is kept, for the version. */
const DETECTOR_RULES = {
  agent_format: AGENT_FORMAT_LINE.source,
  delegation: [
    DELEGATION_OPENING.source,
    NUMBERED_STEP.source,
    DELEGATION_MIN_CHARACTERS,
    DELEGATION_MIN_STEPS,
  ],
  entrypoints: ENTRYPOINTS,
  fast_long: [FAST_LONG_SECONDS, FAST_LONG_CHARACTERS],
  injection: [INJECTION_PREFIXES, INJECTED_BLOCK.source],
  origin_kinds: ORIGIN_KINDS,
  paste: [
    PASTE_MAX_CHARACTERS,
    PASTE_BLOCK.source,
    LONG_TURN_CHARACTERS,
    LONG_PARAGRAPH_CHARACTERS,
    LOG_LINE.source,
  ],
  signals: SIGNAL_PATTERNS,
  slash: [SLASH_MARKUP.source, SLASH_TYPED.source],
  templates: BUILTIN_TEMPLATES,
};

const CONVERSATION_DETECTOR_RULES_VERSION = `conversation-detector-v1.${computeByteSha256(
  canonicalizeJson(DETECTOR_RULES),
).slice(0, 12)}`;

/**
 * The version stored on each utterance. User parameters (`sdkAllowlist`,
 * which can name a home directory, `automationPatterns`,
 * `correctionKeywords`) enter as a keyed digest, never in plain text.
 */
export function computeConversationDetectorVersion(
  key: Uint8Array,
  config: ConversationDistillationConfig,
): string {
  const digest = createHmac("sha256", key)
    .update("repo-knowledge/detector-config\0", "utf8")
    .update(
      canonicalizeJson({
        automationPatterns: config.automationPatterns,
        correctionKeywords: config.correctionKeywords,
        sdkAllowlist: config.sdkAllowlist,
      }),
      "utf8",
    )
    .digest("hex")
    .slice(0, 16);
  return `${CONVERSATION_DETECTOR_RULES_VERSION}+config.${digest}`;
}

/** Compiled per-config rules, built once per ingest. */
export interface ConversationDetector {
  normalize(
    candidate: CandidateUtterance,
    environment: CandidateEnvironment,
  ): NormalizedUtterance;
}

export function createConversationDetector(
  config: ConversationDistillationConfig,
  /** Masking for pastes; the store's own (account names included). */
  masking: ConversationRedactionOptions = { redactTerms: config.redactTerms },
): ConversationDetector {
  const templates = [...BUILTIN_TEMPLATES, ...config.automationPatterns].map(
    (pattern) => new RegExp(pattern, "u"),
  );
  const signals = compileSignals(config.correctionKeywords);
  // A paste is masked whole before it is cut, so a cut never leaves part
  // of a secret or a dictionary term that masking would no longer find.
  const mask = (text: string): string =>
    redactConversationText(text, masking).text;
  return {
    normalize(candidate, environment) {
      const excluded = excludedByFields(candidate);
      if (excluded !== null) return { kind: "excluded", rule: excluded };
      if (environment.selfRun) return { kind: "excluded", rule: "X-SELF" };
      const denied = isDeniedEntrypoint(candidate.fields.entrypoint);
      const allowlisted =
        denied &&
        config.sdkAllowlist.some((entry) =>
          matchesSdkEntry(entry, candidate.fields.entrypoint!, environment),
        );
      if (denied && !allowlisted) {
        return { kind: "excluded", rule: "X-ENTRYPOINT" };
      }
      const typed = typedText(candidate.text, templates);
      if (typed.kind === "excluded") return typed;
      const pasted = splitPastes(typed.text, mask);
      const delegation = isDelegation(pasted.own);
      const agentLine = AGENT_FORMAT_LINE.test(pasted.own);
      const reasons = humanReasons(candidate, pasted.own, {
        agentLine,
        allowlisted,
        delegation,
      });
      const detected = detectSignals(signals, pasted.own, candidate.pending);
      // A turn without a signal is not stored: its context is not needed.
      const keepsContext =
        detected.length > 0 &&
        candidate.origin !== "history" &&
        config.assistantContext.enabled;
      return {
        agentFormat: delegation || agentLine,
        context:
          keepsContext && candidate.context !== null
            ? splitPastes(candidate.context, mask).text
            : null,
        flags: [
          ...(pasted.pasted ? ["paste"] : []),
          ...(typed.withArgs ? ["slash_args"] : []),
        ],
        human_confidence: humanConfidence(reasons),
        human_reasons: reasons,
        kind: "accepted",
        signals: detected,
        text: pasted.text,
      };
    },
  };
}

/** What the user typed, once injected blocks and templates are ruled out. */
function typedText(
  text: string,
  templates: readonly RegExp[],
):
  | { readonly kind: "excluded"; readonly rule: ExclusionRule }
  | {
      readonly kind: "typed";
      readonly text: string;
      readonly withArgs: boolean;
    } {
  const body = stripInjected(text);
  if (body === null) return { kind: "excluded", rule: "X-INJECTION" };
  const slash = parseSlash(body);
  if (slash === null) return { kind: "excluded", rule: "X-SLASH" };
  if (templates.some((pattern) => pattern.test(slash.text))) {
    return { kind: "excluded", rule: "X-TEMPLATE" };
  }
  return { kind: "typed", ...slash };
}

type SignalPatterns = readonly (readonly [CorrectionSignal, RegExp])[];

function compileSignals(correctionKeywords: readonly string[]): SignalPatterns {
  return [
    [
      "correction_keyword",
      compileAlternatives([
        ...SIGNAL_PATTERNS.correction_keyword,
        ...correctionKeywords.map(escapeRegExp),
      ]),
    ],
    ["explicit_future", compileAlternatives(SIGNAL_PATTERNS.explicit_future)],
    [
      "repeated_instruction",
      compileAlternatives(SIGNAL_PATTERNS.repeated_instruction),
    ],
  ];
}

/** `own` is only what the user wrote: never a paste (design: 4). */
function detectSignals(
  patterns: SignalPatterns,
  own: string,
  pending: readonly CorrectionSignal[],
): readonly CorrectionSignal[] {
  const normalized = own.normalize("NFKC");
  const found = new Set([
    ...pending,
    ...patterns
      .filter(([, pattern]) => pattern.test(normalized))
      .map(([signal]) => signal),
  ]);
  return SIGNAL_ORDER.filter((signal) => found.has(signal));
}

function humanConfidence(reasons: readonly HumanRule[]): HumanConfidence {
  if (reasons.length === 0) return "high";
  return reasons.length === 1 ? "medium" : "low";
}

const SIGNAL_ORDER: readonly CorrectionSignal[] = [
  "after_interrupt",
  "after_reject",
  "correction_keyword",
  "explicit_future",
  "repeated_instruction",
];

/** Rules decided by source fields alone, in the order of the design table. */
function excludedByFields(candidate: CandidateUtterance): ExclusionRule | null {
  const { fields } = candidate;
  if (
    fields.isMeta === true ||
    fields.isCompactSummary === true ||
    fields.isVisibleInTranscriptOnly === true ||
    fields.isSidechain === true
  ) {
    return "X-META";
  }
  if (
    fields.originKind !== undefined &&
    (ORIGIN_KINDS.deny as readonly string[]).includes(fields.originKind)
  ) {
    return "X-ORIGIN";
  }
  if (fields.userType !== undefined && fields.userType !== "external") {
    return "X-USERTYPE";
  }
  return null;
}

function isDeniedEntrypoint(entrypoint: string | undefined): boolean {
  return (
    entrypoint !== undefined &&
    (ENTRYPOINTS.deny as readonly string[]).includes(entrypoint)
  );
}

function isUnknown(
  value: string | undefined,
  lists: {
    readonly allow: readonly string[];
    readonly deny: readonly string[];
  },
): boolean {
  return (
    value !== undefined &&
    !lists.allow.includes(value) &&
    !lists.deny.includes(value)
  );
}

/** Every set condition must hold; `cwdPrefix` is a path-component prefix. */
function matchesSdkEntry(
  entry: ConversationDistillationConfig["sdkAllowlist"][number],
  entrypoint: string,
  environment: CandidateEnvironment,
): boolean {
  if (entry.entrypoint !== undefined && entry.entrypoint !== entrypoint) {
    return false;
  }
  if (entry.cwdPrefix === undefined) return true;
  const cwd = environment.cwdRealpath;
  return (
    cwd !== null &&
    (cwd === entry.cwdPrefix ||
      entry.cwdPrefix === "/" ||
      cwd.startsWith(`${entry.cwdPrefix}/`))
  );
}

/**
 * `null` when the turn starts with an injected block (`X-INJECTION`) or
 * holds nothing else; otherwise the turn with inner injected blocks removed.
 */
function stripInjected(text: string): string | null {
  const trimmed = text.trimStart();
  if (INJECTION_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) {
    return null;
  }
  const rest = trimmed.replace(INJECTED_BLOCK, "").trim();
  return rest.length === 0 ? null : rest;
}

/** `null` for a bare command (`X-SLASH`); arguments are kept as the text. */
function parseSlash(
  text: string,
): { readonly text: string; readonly withArgs: boolean } | null {
  const markup = SLASH_MARKUP.exec(text);
  if (markup !== null) {
    const args = (markup[2] ?? "").trim();
    return args.length === 0 ? null : { text: args, withArgs: true };
  }
  if (text.startsWith("<command-name>")) return null;
  const typed = SLASH_TYPED.exec(text);
  if (typed === null || PATH_ROOTS.has(typed[0])) {
    return { text, withArgs: false };
  }
  const args = text.slice(typed[0].length).trim();
  return args.length === 0 ? null : { text: args, withArgs: true };
}

function humanReasons(
  candidate: CandidateUtterance,
  own: string,
  found: {
    readonly agentLine: boolean;
    readonly allowlisted: boolean;
    readonly delegation: boolean;
  },
): HumanRule[] {
  const reasons: HumanRule[] = [];
  const { agentLine: agentFormat, allowlisted, delegation } = found;
  if (delegation) reasons.push("H-DELEGATION");
  if (
    candidate.origin === "transcript" &&
    candidate.secondsSinceAssistant !== null &&
    candidate.secondsSinceAssistant < FAST_LONG_SECONDS &&
    own.length >= FAST_LONG_CHARACTERS
  ) {
    reasons.push("H-FAST-LONG");
  }
  if (agentFormat) reasons.push("H-AGENT-FORMAT");
  if (candidate.agentStart === true && (delegation || agentFormat)) {
    reasons.push("H-SESSION-START");
  }
  if (
    isUnknown(candidate.fields.originKind, ORIGIN_KINDS) ||
    isUnknown(candidate.fields.entrypoint, ENTRYPOINTS)
  ) {
    reasons.push("H-UNKNOWN-ORIGIN");
  }
  if (allowlisted) reasons.push("H-SDK-ALLOWLISTED");
  return reasons;
}

/**
 * A brief: a heading opening with length or numbered steps, or a long
 * numbered procedure. Japanese briefs are short in characters, so steps
 * alone carry a heading-led one.
 */
function isDelegation(text: string): boolean {
  const long = text.length >= DELEGATION_MIN_CHARACTERS;
  const steps =
    (text.match(NUMBERED_STEP)?.length ?? 0) >= DELEGATION_MIN_STEPS;
  return DELEGATION_OPENING.test(text) ? long || steps : long && steps;
}

/**
 * Splits a turn into what the user wrote (`own`, searched for signals) and
 * pastes: `<pasted_content>` blocks, paragraphs that are mostly log lines,
 * and, in a turn over 2,000 characters, every long paragraph. `text` is the
 * turn with each paste cut to 300 characters.
 */
export function splitPastes(
  value: string,
  mask: (paste: string) => string = (paste) => paste,
): {
  readonly own: string;
  readonly pasted: boolean;
  readonly text: string;
} {
  const parts: { readonly paste: boolean; readonly text: string }[] = [];
  let last = 0;
  for (const match of value.matchAll(PASTE_BLOCK)) {
    parts.push(...paragraphs(value.slice(last, match.index)));
    parts.push({ paste: true, text: match[1]!.trim() });
    last = match.index + match[0].length;
  }
  parts.push(...paragraphs(value.slice(last)));
  const long = value.length > LONG_TURN_CHARACTERS;
  const classified = parts.map((part) => ({
    paste:
      part.paste ||
      isMostlyLog(part.text) ||
      (long && part.text.length > LONG_PARAGRAPH_CHARACTERS),
    text: part.text,
  }));
  return {
    own: classified
      .filter((part) => !part.paste)
      .map((part) => part.text)
      .join("\n\n"),
    pasted: classified.some((part) => part.paste),
    text: classified
      .map((part) =>
        part.paste
          ? truncateMaskedText(mask(part.text), PASTE_MAX_CHARACTERS)
          : part.text,
      )
      .filter((text) => text.length > 0)
      .join("\n\n"),
  };
}

function paragraphs(
  value: string,
): { readonly paste: false; readonly text: string }[] {
  return value
    .split(/\n[^\S\n]*\n/u)
    .map((text) => text.trim())
    .filter((text) => text.length > 0)
    .map((text) => ({ paste: false, text }));
}

function isMostlyLog(paragraph: string): boolean {
  const lines = paragraph.split("\n").filter((line) => line.trim().length > 0);
  if (lines.length < 2) return false;
  const logLines = lines.filter((line) => LOG_LINE.test(line)).length;
  return logLines * 2 > lines.length;
}

function compileAlternatives(patterns: readonly string[]): RegExp {
  return new RegExp(
    patterns.map((pattern) => `(?:${pattern})`).join("|"),
    "imu",
  );
}

function escapeRegExp(value: string): string {
  return value.normalize("NFKC").replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
