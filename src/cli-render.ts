import { safeTerminalValue } from "./admin-plane-service.js";
import type { RepositoryTransmissionState } from "./config.js";
import { GLOBAL_STORE_ID } from "./global-always-return.js";
import type { ConversationReview } from "./conversation-review.js";
import type { GuidedSetupResult } from "./setup-service.js";
import type { ReviewInboxItem } from "./review-inbox-service.js";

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
  const sources = [
    ...item.sources,
    ...(item.conversation?.evidence.length ? ["conversation"] : []),
  ];
  const lines = [
    "",
    `Review inbox · ${String(next.totalCount)} pending`,
    next.repo === GLOBAL_STORE_ID
      ? "Store: personal rules (rk:global)"
      : `Repository: ${safeTerminalText(next.repo)}`,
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
    `  Sources: ${terminalList(sources)} · Trust: ${terminalList(item.trust_classes)}`,
  ];

  if (item.kind === "revision_proposal") {
    lines.push(
      "",
      "Proposed changes",
      `  ${safeTerminalValue(item.proposal_patch)}`,
    );
  }

  if (item.conversation === undefined) {
    lines.push("", "Evidence", ...renderReviewEvidence(item));
  } else {
    // A rule may also have pull-request evidence.
    if (item.evidence.length > 0) {
      lines.push("", "Review evidence", ...renderReviewEvidence(item));
    }
    lines.push(...renderConversationReview(item.conversation));
  }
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

/** Characters of an utterance, and of its context, that a review shows. */
const EXCERPT_CHARACTERS = 500;

function renderConversationReview(conversation: ConversationReview): string[] {
  const { by_human_tier: tiers } = conversation;
  const count = (key: "projects" | "sessions", total: number) =>
    `${String(total)} (${String(tiers.human[key])} human, ${String(tiers.sdk_allowlisted[key])} sdk_allowlisted)`;
  const lines = [
    "",
    `Conversation evidence · Sessions: ${count("sessions", conversation.session_count)} · Projects: ${count("projects", conversation.project_count)}`,
    `  Period: ${renderPeriod(conversation.period)}`,
  ];
  if (conversation.no_human_evidence) {
    lines.push(
      "  No human utterance supports this: all evidence came through sdkAllowlist.",
    );
  }
  lines.push(
    ...(conversation.evidence.length === 0
      ? ["  - No conversation evidence"]
      : conversation.evidence.flatMap((entry) =>
          renderConversationEvidence(entry, "  "),
        )),
  );
  if (
    conversation.enforcement_hint !== null ||
    conversation.recommended_enforcement !== null
  ) {
    lines.push("", "Enforcement");
    if (conversation.enforcement_hint !== null) {
      lines.push(
        `  Suggested: ${conversation.enforcement_hint.kind} · ${safeTerminalText(conversation.enforcement_hint.rationale)}`,
      );
    }
    if (conversation.recommended_enforcement !== null) {
      lines.push(
        `  Recommended: ${conversation.recommended_enforcement} · the user rejected a tool use at least twice, so prose alone may not hold`,
      );
    }
  }
  if (conversation.current_rule !== null) {
    lines.push(
      "",
      "Current rule, which this proposal changes",
      ...renderComparedRule(conversation.current_rule),
    );
  }
  const aboutCurrentRule = conversation.compared_text === "current_rule";
  const conflictLine = (other: string, newer: "other" | "this") =>
    aboutCurrentRule
      ? `The current rule conflicts with ${other} · newer evidence: ${newer === "this" ? "the current rule" : "the other rule"} · this proposal was not compared with it`
      : `WARNING: conflicts with ${other} · recommended: ${newer === "this" ? "this rule" : "the other rule"} (newer evidence)`;
  for (const conflict of conversation.conflicts) {
    lines.push(
      "",
      conflictLine("another rule", conflict.newer),
      ...renderComparedRule(conflict.other),
    );
  }
  let deprecations = 0;
  for (const relation of conversation.cross_store) {
    const { other } = relation;
    lines.push(
      "",
      relation.newer === null
        ? aboutCurrentRule
          ? "Rule in another store similar to the current rule"
          : "Similar rule in another store"
        : conflictLine("a rule in another store", relation.newer),
      ...(other.state === "found"
        ? renderComparedRule(other.rule)
        : [
            `  ${
              other.state === "missing"
                ? "Counterpart not found"
                : "Counterpart could not be read; run repo-knowledge doctor"
            } · ${safeTerminalText(other.store)} · ${safeTerminalText(other.id)}`,
          ]),
    );
    if (relation.deprecation !== null) {
      deprecations += 1;
      lines.push(
        `  [${String(deprecations)}] The global rule is newer. get_rules returns the repository rule until it is deprecated: choose deprecate to retire ${safeTerminalText(relation.deprecation.id)} in ${safeTerminalText(relation.deprecation.store)}.`,
      );
    }
  }
  if (conversation.same_cluster.length > 0) {
    lines.push(
      "",
      "Existing rules of the same cluster",
      ...conversation.same_cluster.map(
        (rule) => `  - ${relatedRuleLine(rule)}`,
      ),
    );
  }
  if (conversation.unrecorded_conflicts === null) {
    lines.push(
      "",
      "Note: the settings could not be read, so whether repoPolicies keeps conflicts with global rules from being recorded is unknown; run repo-knowledge doctor.",
    );
  } else if (conversation.unrecorded_conflicts.length > 0) {
    lines.push(
      "",
      `Note: repoPolicies refuses transmission for ${terminalList(conversation.unrecorded_conflicts)}, so conflicts between its rules and global rules are not recorded and get_rules returns both.`,
    );
  }
  if (!conversation.stores_listed) {
    lines.push(
      "",
      "Note: the other stores could not be listed, so conflicts recorded there may not be shown; run repo-knowledge doctor.",
    );
  } else if (conversation.unreadable_stores.length > 0) {
    lines.push(
      "",
      `Note: ${terminalList(conversation.unreadable_stores)} could not be read, so conflicts recorded there are not shown; run repo-knowledge doctor.`,
    );
  }
  return lines;
}

function relatedRuleLine(
  rule: ConversationReview["same_cluster"][number],
): string {
  return `${safeTerminalText(rule.rule)} · ${rule.severity} · ${rule.status} · ${safeTerminalText(rule.store)} · ${safeTerminalText(rule.id)}`;
}

function renderComparedRule(
  rule: NonNullable<ConversationReview["current_rule"]>,
): string[] {
  const hidden = rule.evidence_count - rule.evidence.length;
  return [
    `  ${relatedRuleLine(rule)}`,
    `    Period: ${renderPeriod(rule.period)}`,
    ...rule.evidence.flatMap((entry) =>
      renderConversationEvidence(entry, "    "),
    ),
    ...(hidden === 0 ? [] : [`    - ${String(hidden)} older not shown`]),
  ];
}

function renderPeriod(period: ConversationReview["period"]): string {
  return period === null
    ? "no active evidence"
    : `${safeTerminalText(period.from)} to ${safeTerminalText(period.to)}`;
}

function renderConversationEvidence(
  entry: ConversationReview["evidence"][number],
  indent: string,
): string[] {
  const { excerpt } = entry;
  const project =
    excerpt.state === "available" && excerpt.project !== null
      ? ` · ${safeTerminalText(excerpt.project)}`
      : "";
  return [
    `${indent}- ${safeTerminalText(entry.observed_at)} · ${entry.source}${project} · ${entry.human_tier} · ${entry.polarity} · Signals: ${terminalList(entry.signals)}`,
    ...renderExcerpt(excerpt).map((line) => `${indent}  ${line}`),
  ];
}

function renderExcerpt(
  excerpt: ConversationReview["evidence"][number]["excerpt"],
): string[] {
  switch (excerpt.state) {
    case "available":
      return [
        ...(excerpt.context === null
          ? []
          : [`Assistant: ${shortened(excerpt.context)}`]),
        `User: ${shortened(excerpt.text)}`,
      ];
    case "deleted":
      return ["Deleted: the user removed this utterance; it no longer counts"];
    case "expired":
      return ["Expired: past retentionDays; the evidence still counts"];
    case "unreadable":
      return [`Unavailable: ${safeTerminalText(excerpt.code)}`];
  }
}

/** Escaped after the cut, so no escape sequence is split. */
function shortened(value: string): string {
  const characters = [...value];
  const hidden = characters.length - EXCERPT_CHARACTERS;
  return hidden <= 0
    ? safeTerminalText(value)
    : `${safeTerminalText(characters.slice(0, EXCERPT_CHARACTERS).join(""))}… (${String(hidden)} more characters)`;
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
