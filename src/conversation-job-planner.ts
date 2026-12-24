import { createHash } from "node:crypto";

import { compareCodeUnits, sha256Jcs } from "./canonical.js";
import type { ConversationDistillationConfig } from "./conversation-config.js";
import {
  CONVERSATION_OUTPUT_SCHEMA_DIGEST,
  CONVERSATION_PROMPT_DIGEST,
} from "./conversation-distillation-prompt.js";
import {
  type ConversationDistillJob,
  isUnfinished,
} from "./conversation-job-state.js";
import type { ConversationKey } from "./conversation-key.js";
import {
  matchesExcludedProject,
  storedMatchTarget,
  type UtteranceRecord,
} from "./conversation-records.js";
import { GLOBAL_STORE_ID } from "./global-always-return.js";

/** A pseudo-session utterance this close (inclusive) to a real one is not counted. */
const PSEUDO_SESSION_OVERLAP_MS = 10 * 60 * 1_000;

/** Reasons a job's `last_error` takes when purge or reset-key ended it. */
const ABANDON_REASONS: ReadonlySet<string> = new Set([
  "utterances_purged",
  "key_reset",
]);

export type ExclusionReason =
  /** `excludeProjects` names it (added after the utterance was stored). */
  | "excluded_project"
  | "repository_policy_denied"
  | "unregistered"
  | "unresolved";

export type PlanReason =
  /** Planned: the cluster meets its threshold for the first time. */
  | "first"
  /** Planned: a session or project the last finished job did not have. */
  | "new_evidence"
  /** Planned: the last job failed or was superseded (design: 未完了の終了). */
  | "unfinished_end";

export type HoldReason =
  | "abandoned"
  | "below_threshold"
  | "in_progress"
  | "no_members"
  | "retries_exhausted"
  | "skipped_by_model"
  | "up_to_date";

export interface ClusterJobInput {
  readonly cluster_id: string;
  readonly distillation_key: string;
  readonly key_id: string;
  readonly member_utterance_ids: readonly string[];
  readonly project_keys: readonly string[];
  readonly session_keys: readonly string[];
  readonly store_id: string;
}

export type ClusterPlan =
  | {
      readonly action: "create";
      readonly excluded: Readonly<Partial<Record<ExclusionReason, number>>>;
      readonly job: ClusterJobInput;
      readonly reason: PlanReason;
    }
  | {
      readonly action: "retry";
      readonly excluded: Readonly<Partial<Record<ExclusionReason, number>>>;
      readonly job: ConversationDistillJob;
      readonly reason: "unfinished_end";
    }
  | {
      readonly action: "hold";
      readonly cluster_id: string;
      readonly excluded: Readonly<Partial<Record<ExclusionReason, number>>>;
      readonly reason: HoldReason;
      readonly store_id: string | null;
    };

export interface PlanContext {
  readonly config: ConversationDistillationConfig;
  /**
   * True when `repoPolicies` refuses transmission for a current name or an
   * alias of the repository: a stored name may be from before a rename.
   */
  readonly isDenied: (repoId: string) => boolean;
  /** True when an `excludeProjects` name entry is a current name or an alias. */
  readonly isExcluded: (repoId: string) => boolean;
  /** True when the `repo_id` is in the registry and has a store. */
  readonly isRegistered: (repoId: string) => boolean;
  /**
   * Every conversation job in every store, each under the cluster its own
   * was merged into.
   */
  readonly jobs: readonly ConversationDistillJob[];
  readonly key: ConversationKey;
}

/** `repo_id` for a repository, else a hash of the path prefix HMACs. */
export function projectKeyOf(record: UtteranceRecord): string {
  if (record.project.kind === "repository") return record.project.repo_id!;
  return `prj_${createHash("sha256")
    .update(
      `repo-knowledge/project\0${record.project.path_prefix_hmacs.join(",")}`,
      "utf8",
    )
    .digest("hex")
    .slice(0, 32)}`;
}

/** Prefix HMACs by key: an entry is matched against every member. */
const PREFIX_HMACS = new WeakMap<ConversationKey, Map<string, string>>();

function cachedPrefixHmac(key: ConversationKey, prefix: string): string {
  let cache = PREFIX_HMACS.get(key);
  if (cache === undefined) {
    cache = new Map();
    PREFIX_HMACS.set(key, cache);
  }
  let value = cache.get(prefix);
  if (value === undefined) {
    value = key.pathPrefixHmac(prefix);
    cache.set(prefix, value);
  }
  return value;
}

/** What decides whether an utterance may be sent, apart from any job. */
export type ExclusionContext = Pick<
  PlanContext,
  "config" | "isDenied" | "isExcluded" | "isRegistered" | "key"
>;

/** Why an utterance may not go into a job yet, or `null` when it may. */
export function exclusionReason(
  record: UtteranceRecord,
  context: ExclusionContext,
): ExclusionReason | null {
  const { project } = record;
  if (project.kind === "unresolved") return "unresolved";
  if (project.kind === "unregistered") return "unregistered";
  // Ingest drops what the list names; this catches entries added later
  // (design: 保存済みの発言への照合), paths through the current key's HMACs.
  const target = storedMatchTarget(record, (prefix) =>
    cachedPrefixHmac(context.key, prefix),
  );
  if (
    context.config.excludeProjects.some((entry) =>
      matchesExcludedProject(entry, target),
    ) ||
    (project.kind === "repository" && context.isExcluded(project.repo_id!))
  ) {
    return "excluded_project";
  }
  if (project.kind === "repository") {
    // A repository removed from the registry has no store to put a job in.
    if (!context.isRegistered(project.repo_id!)) return "unregistered";
    if (context.isDenied(project.repo_id!)) return "repository_policy_denied";
  }
  return null;
}

interface CountedMember {
  readonly project: string;
  readonly real: boolean;
  readonly record: UtteranceRecord;
  readonly session: string;
}

/**
 * Members the thresholds count: a pseudo-session utterance within
 * {@link PSEUDO_SESSION_OVERLAP_MS} of a real-session utterance of the same
 * project is the same message seen twice (history and transcript), so it is
 * left out of the count. It stays a job member.
 */
export function countedMembers(
  members: readonly UtteranceRecord[],
  key: ConversationKey,
): CountedMember[] {
  const all = members.map((record) => ({
    project: projectKeyOf(record),
    real: record.session_kind === "real",
    record,
    session: key.sessionKey(record.source, record.session_id),
  }));
  // Sorted real-session times per project, so each pseudo-session member
  // is a binary search rather than a scan of every member.
  const realTimes = new Map<string, number[]>();
  for (const member of all) {
    if (!member.real) continue;
    const time = Date.parse(member.record.timestamp);
    if (Number.isNaN(time)) continue;
    const times = realTimes.get(member.project) ?? [];
    times.push(time);
    realTimes.set(member.project, times);
  }
  for (const times of realTimes.values()) times.sort((a, b) => a - b);
  return all.filter((member) => {
    if (member.real) return true;
    const times = realTimes.get(member.project);
    const time = Date.parse(member.record.timestamp);
    if (times === undefined || Number.isNaN(time)) return true;
    return !hasTimeWithin(times, time, PSEUDO_SESSION_OVERLAP_MS);
  });
}

/** True when sorted `times` holds a value within `window` of `time`. */
function hasTimeWithin(
  times: readonly number[],
  time: number,
  window: number,
): boolean {
  let low = 0;
  let high = times.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if ((times[middle] as number) < time - window) low = middle + 1;
    else high = middle;
  }
  return low < times.length && (times[low] as number) <= time + window;
}

/** True when one session carries an explicit, repeated or post-reject ask. */
function hasStrongSession(members: readonly CountedMember[]): boolean {
  const signals = new Map<string, Set<string>>();
  for (const member of members) {
    const set = signals.get(member.session) ?? new Set<string>();
    for (const signal of member.record.signals) set.add(signal);
    signals.set(member.session, set);
  }
  return [...signals.values()].some(
    (set) =>
      set.has("explicit_future") &&
      (set.has("after_reject") || set.has("repeated_instruction")),
  );
}

/** The threshold table (design: 閾値), for the store the members go to. */
function meetsThreshold(
  members: readonly CountedMember[],
  allMembers: readonly UtteranceRecord[],
  storeId: string,
  thresholds: ConversationDistillationConfig["thresholds"],
): boolean {
  const sessions = new Set(members.map((member) => member.session)).size;
  if (storeId !== GLOBAL_STORE_ID) {
    // Pseudo sessions alone never meet a repository threshold.
    if (!members.some((member) => member.real)) return false;
    return (
      sessions >= thresholds.repository.minSessions || hasStrongSession(members)
    );
  }
  const projects = new Set(members.map((member) => member.project)).size;
  const multiProject =
    projects >= thresholds.global.minProjects &&
    sessions >= thresholds.global.minSessions;
  const noRepositoryOnly = allMembers.every(
    (record) => record.project.kind === "no_repository",
  );
  return (
    multiProject ||
    (noRepositoryOnly && sessions >= thresholds.noRepository.minSessions)
  );
}

/** design: ストアの決定, on the members left after exclusion. */
export function decideStore(members: readonly UtteranceRecord[]): string {
  const projects = new Set(members.map(projectKeyOf));
  const [first] = members;
  return projects.size === 1 && first!.project.kind === "repository"
    ? first!.project.repo_id!
    : GLOBAL_STORE_ID;
}

/** Settings that change what a job is asked; part of every key. */
function conversationPolicyDigest(
  config: ConversationDistillationConfig,
): string {
  return sha256Jcs({
    assistant_context: {
      enabled: config.assistantContext.enabled,
      max_characters: config.assistantContext.maxCharacters,
    },
    human_tier: "high+medium_sdk_allowlisted_only",
    sdk_allowlist: config.sdkAllowlist.map((entry) => ({
      cwd_prefix: entry.cwdPrefix ?? null,
      entrypoint: entry.entrypoint ?? null,
    })),
    thresholds: {
      global: {
        min_projects: config.thresholds.global.minProjects,
        min_sessions: config.thresholds.global.minSessions,
      },
      no_repository: {
        min_sessions: config.thresholds.noRepository.minSessions,
      },
      repository: { min_sessions: config.thresholds.repository.minSessions },
    },
  });
}

/**
 * design: distillation key. A cluster can mix detector or masking versions
 * (records keep the versions they were written with), so each is the
 * code-unit-sorted list of distinct versions among the members.
 */
export function conversationDistillationKey(
  storeId: string,
  members: readonly UtteranceRecord[],
  config: ConversationDistillationConfig,
): { readonly distillation_key: string; readonly input_digest: string } {
  const sorted = [...members].sort((left, right) =>
    compareCodeUnits(left.utterance_id, right.utterance_id),
  );
  const distinct = (values: readonly string[]) =>
    [...new Set(values)].sort(compareCodeUnits);
  const inputDigest = `sha256:${sha256Jcs({
    detector_version: distinct(sorted.map((record) => record.detector_version)),
    masking_version: distinct(sorted.map((record) => record.masking_version)),
    members: sorted.map((record) => ({
      // Context is not sent when assistantContext is off (PR4b), so it is
      // not part of what the job is about either.
      context_digest: config.assistantContext.enabled
        ? (record.context?.text_digest ?? null)
        : null,
      text_digest: record.text_digest,
      utterance_id: record.utterance_id,
    })),
    store_id: storeId,
    subject_kind: "conversation_cluster",
  })}`;
  return {
    distillation_key: `sha256:${sha256Jcs({
      conversation_input_digest: inputDigest,
      conversation_policy_digest: conversationPolicyDigest(config),
      output_schema_digest: CONVERSATION_OUTPUT_SCHEMA_DIGEST,
      prompt_digest: CONVERSATION_PROMPT_DIGEST,
    })}`,
    input_digest: inputDigest,
  };
}

/** Ended by purge or reset-key; never re-pended with the same key. */
function isAbandoned(job: ConversationDistillJob): boolean {
  return (
    job.state === "failed" &&
    job.last_error != null &&
    ABANDON_REASONS.has(job.last_error)
  );
}

/**
 * Leases a failed job may have had before it is no longer re-pended with the
 * same key: the first run and two retries. Every lease counts, an expired
 * one included.
 */
export const MAX_CONVERSATION_JOB_ATTEMPTS = 3;

/**
 * `last_error` codes that say nothing about the job: no provider could be
 * used. Failing with one leaves the job retryable whatever its lease count,
 * so days without a login do not retire it.
 */
export const PROVIDER_UNAVAILABLE_ERRORS: ReadonlySet<string> = new Set([
  "AUTHENTICATION_MISSING",
  "INVALID_CONFIGURATION",
  "TRANSMISSION_NOT_ALLOWED",
]);

/**
 * The job's retries are used up: the one JSON-validation retry, or
 * {@link MAX_CONVERSATION_JOB_ATTEMPTS} leases for any other failure but
 * {@link PROVIDER_UNAVAILABLE_ERRORS}. A job ended by purge or reset-key
 * keeps its lease count but is never exhausted: it is rebuilt as an
 * unfinished end.
 */
function retriesExhausted(job: ConversationDistillJob): boolean {
  return (
    job.state === "failed" &&
    !isAbandoned(job) &&
    (job.validation_failures > 1 ||
      (job.attempts >= MAX_CONVERSATION_JOB_ATTEMPTS &&
        !PROVIDER_UNAVAILABLE_ERRORS.has(job.last_error ?? "")))
  );
}

function isModelSkip(job: ConversationDistillJob): boolean {
  return job.state === "skipped" && job.skip_reason !== "superseded_context";
}

/**
 * Plans one cluster (design: ストアの決定, 閾値, 再蒸留の条件). `members`
 * are the cluster's current candidates.
 */
export function planCluster(
  clusterId: string,
  members: readonly UtteranceRecord[],
  context: PlanContext,
): ClusterPlan {
  const excluded: Partial<Record<ExclusionReason, number>> = {};
  const included: UtteranceRecord[] = [];
  for (const record of members) {
    const reason = exclusionReason(record, context);
    if (reason === null) included.push(record);
    else excluded[reason] = (excluded[reason] ?? 0) + 1;
  }
  const hold = (reason: HoldReason, storeId: string | null): ClusterPlan => ({
    action: "hold",
    cluster_id: clusterId,
    excluded,
    reason,
    store_id: storeId,
  });
  if (included.length === 0) return hold("no_members", null);

  const storeId = decideStore(included);
  const counted = countedMembers(included, context.key);
  if (!meetsThreshold(counted, included, storeId, context.config.thresholds)) {
    return hold("below_threshold", storeId);
  }

  const { distillation_key } = conversationDistillationKey(
    storeId,
    included,
    context.config,
  );
  const sessionKeys = [
    ...new Set(counted.map((member) => member.session)),
  ].sort(compareCodeUnits);
  // From the counted members, like the sessions: a pseudo-session copy left
  // out of the count has a real copy of the same project, so the set is
  // the same, and both keys say what the thresholds counted.
  const projectKeys = [
    ...new Set(counted.map((member) => member.project)),
  ].sort(compareCodeUnits);
  const jobs = context.jobs
    .filter((job) => job.cluster_id === clusterId)
    .sort((left, right) => compareCodeUnits(left.job_id, right.job_id));

  const same = jobs.find(
    (job) =>
      job.store_id === storeId && job.distillation_key === distillation_key,
  );
  if (same !== undefined) {
    if (isUnfinished(same)) return hold("in_progress", storeId);
    if (same.state !== "failed") return hold("up_to_date", storeId);
    if (isAbandoned(same)) return hold("abandoned", storeId);
    if (retriesExhausted(same)) return hold("retries_exhausted", storeId);
    // Another store's job of the cluster may still run: the cluster can
    // move to the global store and back to this key.
    if (jobs.some(isUnfinished)) return hold("in_progress", storeId);
    return { action: "retry", excluded, job: same, reason: "unfinished_end" };
  }
  // One job at a time per cluster: a running job finishes (or is purged)
  // before the cluster is planned again.
  if (jobs.some(isUnfinished)) return hold("in_progress", storeId);

  const create = (reason: PlanReason): ClusterPlan => ({
    action: "create",
    excluded,
    job: {
      cluster_id: clusterId,
      distillation_key,
      key_id: context.key.keyId,
      member_utterance_ids: included
        .map((record) => record.utterance_id)
        .sort(compareCodeUnits),
      project_keys: projectKeys,
      session_keys: sessionKeys,
      store_id: storeId,
    },
    reason,
  });
  if (jobs.length === 0) return create("first");

  // New evidence is measured against the last job that is waiting for it:
  // done, skipped for one of the model's own reasons, or failed with its
  // retries used up. A job purged, reset, superseded, or failed with
  // retries left is not a baseline: it is rebuilt as an unfinished end.
  const baseline = jobs.filter(
    (job) => job.state === "done" || isModelSkip(job) || retriesExhausted(job),
  );
  const last = baseline.at(-1);
  if (last !== undefined) {
    // Only utterances the last job did not have are news: one of its
    // inputs can enter the count later, as a pseudo-session copy does when
    // the real utterance next to it expires, without being new evidence.
    const inputs = new Set(last.member_utterance_ids);
    const sessions = new Set(last.session_keys);
    const projects = new Set(last.project_keys);
    if (
      counted.some(
        (member) =>
          !inputs.has(member.record.utterance_id) &&
          (!sessions.has(member.session) || !projects.has(member.project)),
      )
    ) {
      return create("new_evidence");
    }
  }

  const latest = jobs.at(-1)!;
  if (latest.state === "failed") {
    return retriesExhausted(latest)
      ? hold("retries_exhausted", storeId)
      : create("unfinished_end");
  }
  if (latest.state === "skipped" && latest.skip_reason === "superseded_context")
    return create("unfinished_end");
  return hold(
    latest.state === "done" ? "up_to_date" : "skipped_by_model",
    storeId,
  );
}
