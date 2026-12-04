import { safeTerminalValue } from "./admin-plane-service.js";
import type { RepositoryTransmissionState } from "./config.js";
import { longestBacktickRun } from "./knowledge-code-example.js";
import type { GuidedSetupResult } from "./setup-service.js";
import type { ReviewInboxItem } from "./review-inbox-service.js";
import type {
  ExportedRule,
  RuleExportFormat,
  RuleExportStore,
} from "./rule-export-service.js";

export interface ReviewSessionProgress {
  readonly edited: number;
  readonly resolved: number;
  readonly skipped: number;
}

export interface NextReviewItem {
  readonly item: ReviewInboxItem;
  readonly repo: string;
  readonly totalCount: number;
}

export function renderReviewInboxItem(
  next: NextReviewItem,
  progress: ReviewSessionProgress,
): string {
  const { item } = next;
  const lines = [
    "",
    `Review inbox · ${String(next.totalCount)} pending`,
    `Repository: ${safeTerminalText(next.repo)}`,
    `Session: ${String(progress.resolved)} resolved · ${String(progress.edited)} edited · ${String(progress.skipped)} skipped`,
    "",
    item.kind === "knowledge" ? "Candidate rule" : "Revision proposal",
    `  ${safeTerminalText(item.rule)}`,
    "",
    "Why this may be reusable",
    `  ${safeTerminalText(item.detail) || "—"}`,
    "",
    "Applies to",
    ...renderReviewScopes(item.scope),
    `  Category: ${safeTerminalText(item.category)} · Severity: ${safeTerminalText(item.severity)}`,
    `  Sources: ${terminalList(item.sources)} · Trust: ${terminalList(item.trust_classes)}`,
  ];

  if (item.kind === "revision_proposal") {
    lines.push(
      "",
      "Proposed changes",
      `  ${safeTerminalValue(item.proposal_patch)}`,
    );
  }

  lines.push("", "Evidence", ...renderReviewEvidence(item));
  if (item.possible_matches.length > 0) {
    lines.push(
      "",
      "Possible existing matches",
      ...item.possible_matches.map(
        (match) =>
          `  - ${safeTerminalText(match.rule)} · ${safeTerminalText(match.severity)} · ${terminalList(match.scope)} · ${safeTerminalText(match.id)}`,
      ),
    );
  }
  if (item.related_ids.length > 0) {
    lines.push("", `Related rules: ${terminalList(item.related_ids)}`);
  }
  lines.push(
    "",
    item.kind === "knowledge"
      ? `Metadata: candidate · ${safeTerminalText(item.status)} · revision ${String(item.revision)} · ${safeTerminalText(item.knowledge_id)}`
      : `Metadata: revision · ${safeTerminalText(item.status)} · target ${safeTerminalText(item.knowledge_id)} · proposal ${safeTerminalText(item.item_id)} · revision ${String(item.revision)}`,
    `Origin: ${safeTerminalValue(item.origin)}`,
    "",
  );
  return `${lines.join("\n")}\n`;
}

function renderReviewScopes(scope: readonly string[]): string[] {
  return scope.length === 0
    ? ["  - repository-wide"]
    : scope.map((pattern) => `  - ${safeTerminalText(pattern)}`);
}

function renderReviewEvidence(item: ReviewInboxItem): string[] {
  if (item.evidence.length === 0) return ["  - No attached evidence"];
  return item.evidence.flatMap((entry) => {
    const actors = entry.actors
      .map((actor) => {
        const name = actor.login ?? "unknown actor";
        return `${safeTerminalText(name)} (${safeTerminalText(actor.provider)}, ${safeTerminalText(actor.trust)})`;
      })
      .join(", ");
    return [
      `  - ${actors} · ${terminalList(entry.sources)} · ${safeTerminalText(entry.status)}`,
      ...(entry.url === undefined
        ? []
        : [`    ${safeTerminalText(entry.url)}`]),
    ];
  });
}

/** Joins escaped terminal values while keeping an empty list explicit. */
function terminalList(values: readonly string[]): string {
  return values.length === 0
    ? "none"
    : values.map((value) => safeTerminalText(value)).join(", ");
}

/** Escapes untrusted terminal text without its surrounding serialized quotes. */
function safeTerminalText(value: string): string {
  return safeTerminalValue(value).slice(1, -1);
}

/** Formats setup results with effective routes, consent scope, and suggested next steps. */
export function renderGuidedSetupSummary(result: GuidedSetupResult): string {
  const sync = result.initial_sync.summary;
  const trust =
    result.trust.selected.length === 0
      ? `0 selected this run · ${String(result.trust.candidates)} candidate(s) observed`
      : `${String(result.trust.selected.length)} selected this run · ${String(result.trust.candidates)} candidate(s) observed`;
  const status = setupStatusLine(result);
  const next = setupNextActions(result);
  const repository = safeTerminalText(result.repository.name);
  return `${[
    "",
    "Setup complete",
    "",
    `Repository  ${repository}`,
    `Workspace   ${result.repository.workspace_path === null ? "not registered" : safeTerminalText(result.repository.workspace_path)}`,
    `Storage     ${safeTerminalText(result.repository.storage_path)}`,
    `Sync        ${String(sync.discovered)} found · ${String(sync.ingested)} imported · ${String(sync.unchanged)} unchanged · ${String(sync.jobs_created)} job(s) queued`,
    `Health      ${String(result.doctor.pass)} passed · ${String(result.doctor.warn)} warnings · ${String(result.doctor.fail)} failed`,
    `Privacy     ${renderTransmissionDisclosure(result.transmission)}`,
    `Trust       ${trust}`,
    "",
    "Status",
    `  ${status}`,
    "",
    "Next",
    ...next.map((action, index) => `  ${String(index + 1)}. ${action}`),
    "",
    `Machine-readable result: repo-knowledge setup ${repository} --json`,
    "",
  ].join("\n")}`;
}

/** Consent switches describe configured routes, not credential/model readiness. */
export function renderTransmissionDisclosure(
  state: RepositoryTransmissionState,
): string {
  /** Formats a configured route switch for the human-readable disclosure. */
  const onOff = (value: boolean): string => (value ? "on" : "off");
  /** Distinguishes inherited consent from an explicit repository decision. */
  const override = (value: boolean | null): string =>
    value === null ? "inherit" : String(value);
  return [
    `Effective repository routes: provider ${onOff(state.provider)} · Jev ${onOff(state.merge_classifier)} · host-assisted ${onOff(state.host_assisted)}`,
    `Global consent defaults: provider ${String(state.global_defaults.provider)} · Jev ${String(state.global_defaults.merge_classifier)}`,
    `Repository overrides: provider ${override(state.repository_overrides.provider)} · Jev ${override(state.repository_overrides.merge_classifier)}`,
    "Global settings apply to all repositories sharing this storage, including future repositories. Provider/Jev repoPolicies overrides take precedence; host-assisted is global-only.",
    "These are configured routes, not a model/credential readiness check. External-distillation opt-out does not disable normal approved-rule outputs to a connected MCP client.",
  ].join("\n");
}

/** Describes queued work using the repository-effective distillation route switches. */
function setupStatusLine(result: GuidedSetupResult): string {
  const jobs = result.initial_sync.summary.jobs_created;
  if (
    jobs > 0 &&
    !result.transmission.provider &&
    !result.transmission.host_assisted
  ) {
    return (
      `Local sync is ready. ${String(jobs)} new distillation job(s) are queued; ` +
      "no external-distillation route is enabled for this repository."
    );
  }
  if (jobs > 0) {
    return `Local sync is ready. ${String(jobs)} new distillation job(s) are queued for the enabled route.`;
  }
  return "Local sync is ready and this run found no new distillation work.";
}

function setupNextActions(result: GuidedSetupResult): string[] {
  const repository = safeTerminalText(result.repository.name);
  const actions = [
    `Inspect active rules and pending jobs: repo-knowledge stats ${repository}`,
  ];
  if (result.transmission.host_assisted) {
    actions.push(
      "Ask the connected MCP host to process one pending job with prepare_distillation and submit_distillation.",
    );
  } else if (result.transmission.provider) {
    actions.push(`Process provider jobs: repo-knowledge distill ${repository}`);
  } else if (result.initial_sync.summary.jobs_created > 0) {
    actions.push(
      "To distill with a Claude/Codex subscription, review and enable both host-assisted consent settings, then ask the MCP host to process one job.",
    );
  }
  actions.push(
    `Review generated candidates when available: repo-knowledge review ${repository}`,
  );
  return actions;
}

export function renderReviewSessionComplete(
  progress: ReviewSessionProgress,
): string {
  if (progress.skipped > 0) {
    return renderReviewSessionPaused(progress);
  }
  return `Review inbox complete: ${String(progress.resolved)} resolved, ${String(progress.edited)} edit(s).\n`;
}

export function renderReviewSessionPaused(
  progress: ReviewSessionProgress,
): string {
  return (
    `Review session paused: ${String(progress.resolved)} resolved, ` +
    `${String(progress.edited)} edit(s), ${String(progress.skipped)} skipped; ` +
    "unresolved items remain available on the next run.\n"
  );
}

const RULE_EXPORT_HEADING = "## repo-knowledge が学習したルール";
const RULE_EXPORT_HOOK_HEADING = "### hook での強制を推奨";
const RULE_EXPORT_HOOK_NOTE =
  "> 注: 次のルールは hook での強制が推奨されています。AGENTS.md からは hook を設定できないため、指示として守ってください。";

export interface RenderedRuleExport {
  readonly block: string;
  /** Rules whose rule or scope text had comment or marker strings escaped. */
  readonly neutralized: number;
}

/**
 * Renders active rules as one paste-ready block between management markers.
 * The formats differ only in how the hook section is introduced: a heading
 * for CLAUDE.md, a note for AGENTS.md (Codex reads no Claude Code hooks).
 * Marker attributes come from validated enums, never from rule text. A
 * scoped rule names its paths, so pasting it does not widen it to the whole
 * repository.
 */
export function renderRuleExport(
  format: RuleExportFormat,
  store: RuleExportStore,
  rules: readonly ExportedRule[],
): RenderedRuleExport {
  const { hook, neutralized, prose } = renderRuleItems(rules);
  const lines = [
    `<!-- repo-knowledge:begin format=${format} store=${store} -->`,
    RULE_EXPORT_HEADING,
    ...(prose.length === 0 ? [] : ["", ...prose]),
  ];
  if (hook.length > 0) {
    lines.push(
      "",
      format === "claude-md" ? RULE_EXPORT_HOOK_HEADING : RULE_EXPORT_HOOK_NOTE,
      "",
      ...hook,
    );
  }
  lines.push("<!-- repo-knowledge:end -->");
  return { block: `${lines.join("\n")}\n`, neutralized };
}

interface RenderedRuleItems {
  readonly hook: readonly string[];
  readonly neutralized: number;
  readonly prose: readonly string[];
}

/** One inert Markdown list item per rule, split into prose and hook-recommended rules. */
function renderRuleItems(rules: readonly ExportedRule[]): RenderedRuleItems {
  let neutralized = 0;
  const prose: string[] = [];
  const hook: string[] = [];
  for (const rule of rules) {
    const text = neutralizeExportedText(rule.rule);
    const scope = rule.scope.map(neutralizeExportedText);
    if ([text, ...scope].some((entry) => entry.escaped)) neutralized += 1;
    const item =
      scope.length === 0
        ? `- ${text.value}`
        : `- ${escapeUnclosedBackticks(text.value)}（適用範囲: ${scope.map((entry) => codeSpan(entry.value)).join(", ")}）`;
    (rule.hook ? hook : prose).push(item);
  }
  return { hook, neutralized, prose };
}

/** Rule list items for a generated skill: prose rules first, then hook-recommended ones. */
export function renderRuleItemLines(rules: readonly ExportedRule[]): string[] {
  const { hook, prose } = renderRuleItems(rules);
  return [...prose, ...hook.map((item) => `${item}（hook での強制を推奨）`)];
}

/** A scope as inert code spans, e.g. for a skill's reference index. */
export function renderScopeSpans(scope: readonly string[]): string {
  return scope
    .map((entry) => codeSpan(neutralizeExportedText(entry).value))
    .join(", ");
}

/**
 * Renders the personal rules a session-start hook adds to the agent's context.
 * The text has no paste markers because nothing is pasted, and the hook
 * section is a plain note: the agent reads it, it does not configure hooks.
 * Returns undefined when there is nothing to add.
 */
export function renderSessionRules(
  rules: readonly ExportedRule[],
  scopedRulesSkill?: string,
): string | undefined {
  const inline =
    scopedRulesSkill === undefined
      ? rules
      : rules.filter((rule) => rule.scope.length === 0);
  const deferred = rules.length - inline.length;
  if (inline.length === 0 && deferred === 0) return undefined;
  const { hook, prose } = renderRuleItems(inline);
  const lines = [RULE_EXPORT_HEADING, "", SESSION_RULES_INTRO];
  if (prose.length > 0) lines.push("", ...prose);
  if (hook.length > 0) lines.push("", SESSION_RULES_HOOK_NOTE, "", ...hook);
  if (deferred > 0) {
    // Scoped rules only matter for matching files; the skill loads them on demand.
    lines.push(
      "",
      `適用範囲つきのルール（${String(deferred)} 件）は \`${scopedRulesSkill}\` スキルにあります。適用範囲に合うファイルを変更する前に読んでください。`,
    );
  }
  return `${lines.join("\n")}\n`;
}

const SESSION_RULES_INTRO =
  "次は利用者が repo-knowledge で承認した、リポジトリをまたぐルールです。このセッションのすべてのターンで守ってください。";
const SESSION_RULES_HOOK_NOTE =
  "> 注: 次のルールは hook での強制が推奨されています。hook が設定されていなくても、指示として守ってください。";

/** Wraps neutralized text in a code span whose fence no backtick run in it can close. */
function codeSpan(value: string): string {
  const longestRun = longestBacktickRun(value);
  const fence = "`".repeat(longestRun + 1);
  const padding = longestRun > 0 ? " " : "";
  return `${fence}${padding}${value}${padding}${fence}`;
}

/**
 * Escapes each backtick run that CommonMark would leave unclosed, so it cannot
 * pair with a backtick inside a scope code span later on the same line. Code
 * spans the text closes itself are kept. CommonMark scans left to right: a
 * backslash escapes the next character outside a code span, and a run opens a
 * span only if a later run of the same length closes it.
 */
function escapeUnclosedBackticks(text: string): string {
  let result = "";
  let index = 0;
  while (index < text.length) {
    const character = text[index]!;
    if (character === "\\" && index + 1 < text.length) {
      result += text.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (character !== "`") {
      result += character;
      index += 1;
      continue;
    }
    const runEnd = backtickRunEnd(text, index);
    const closing = closingRunStart(text, runEnd, runEnd - index);
    if (closing === -1) {
      result += "\\`".repeat(runEnd - index);
      index = runEnd;
    } else {
      const spanEnd = closing + (runEnd - index);
      result += text.slice(index, spanEnd);
      index = spanEnd;
    }
  }
  return result;
}

function backtickRunEnd(text: string, start: number): number {
  let end = start;
  while (text[end] === "`") end += 1;
  return end;
}

/** Start of the next backtick run of exactly `length`, or -1; backslashes are literal in a span. */
function closingRunStart(text: string, from: number, length: number): number {
  let index = text.indexOf("`", from);
  while (index !== -1) {
    const end = backtickRunEnd(text, index);
    if (end - index === length) return index;
    index = text.indexOf("`", end);
  }
  return -1;
}

/** Strings that could open, close, or forge a block in the paste target. */
const RULE_EXPORT_FORBIDDEN = /<!--|--!?>|repo-knowledge:(?:begin|end)/iu;

interface NeutralizedText {
  readonly escaped: boolean;
  readonly value: string;
}

/**
 * Makes exported text a single inert Markdown line. Bidirectional controls
 * are removed so the pasted text reads as stored, and line breaks and other
 * control characters become single spaces so the text cannot start a new
 * line. Escaping runs after that, so removed characters cannot rejoin a
 * token, and replaces only `<`, `>`, and `:` with entities that contain none
 * of the forbidden strings, so one pass reaches a fixed point.
 */
function neutralizeExportedText(value: string): NeutralizedText {
  const flattened = value
    .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "")
    .replace(/[\p{Cc}\s]+/gu, " ")
    .trim();
  const neutralized = flattened
    .replace(/<(?=!--)/gu, "&lt;")
    .replace(/(?<=--!?)>/gu, "&gt;")
    .replace(/(?<=repo-knowledge):(?=begin|end)/giu, "&#58;");
  if (RULE_EXPORT_FORBIDDEN.test(neutralized)) {
    throw new TypeError("exported rule text still contains a block marker");
  }
  return { escaped: neutralized !== flattened, value: neutralized };
}

/** The text one rule renders as; exported for its adversarial tests. */
export function neutralizeExportedRuleText(value: string): string {
  return neutralizeExportedText(value).value;
}
