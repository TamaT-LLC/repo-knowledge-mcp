import type { ConversationDistillationConfig } from "./conversation-config.js";
import { GLOBAL_STORE_ID } from "./global-always-return.js";

/** A pseudo-session utterance this close (inclusive) to a real one is not counted. */
const PSEUDO_SESSION_OVERLAP_MS = 10 * 60 * 1_000;

export type ConversationThresholds =
  ConversationDistillationConfig["thresholds"];

/** One utterance, or the evidence made from it, as the thresholds see it. */
export interface ThresholdEntry {
  readonly project: string;
  /** False for a pseudo session. */
  readonly real: boolean;
  /** False for a project that belongs to no repository. */
  readonly repository: boolean;
  readonly session: string;
  readonly signals: readonly string[];
  /** Epoch milliseconds; `NaN` is never close to anything. */
  readonly time: number;
}

/** What the thresholds compare; independent of the configured numbers. */
export interface ThresholdCounts {
  /** One session carries an explicit ask that was repeated or followed a reject. */
  readonly has_strong_session: boolean;
  readonly no_repository_only: boolean;
  readonly project_count: number;
  readonly real_session_count: number;
  readonly session_count: number;
}

/**
 * Leaves out a pseudo-session entry within {@link PSEUDO_SESSION_OVERLAP_MS}
 * of a real-session entry of the same project: it is the same message seen
 * twice (history and transcript).
 */
export function withoutPseudoSessionCopies<
  T extends Pick<ThresholdEntry, "project" | "real" | "time">,
>(entries: readonly T[]): T[] {
  // Sorted real-session times per project, so each pseudo-session entry
  // is a binary search rather than a scan of every entry.
  const realTimes = new Map<string, number[]>();
  for (const entry of entries) {
    if (!entry.real || Number.isNaN(entry.time)) continue;
    const times = realTimes.get(entry.project) ?? [];
    times.push(entry.time);
    realTimes.set(entry.project, times);
  }
  for (const times of realTimes.values()) times.sort((a, b) => a - b);
  return entries.filter((entry) => {
    if (entry.real) return true;
    const times = realTimes.get(entry.project);
    if (times === undefined || Number.isNaN(entry.time)) return true;
    return !hasTimeWithin(times, entry.time, PSEUDO_SESSION_OVERLAP_MS);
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

/** Counts entries that {@link withoutPseudoSessionCopies} left. */
export function thresholdCounts(
  entries: readonly ThresholdEntry[],
): ThresholdCounts {
  const signals = new Map<string, Set<string>>();
  for (const entry of entries) {
    const set = signals.get(entry.session) ?? new Set<string>();
    for (const signal of entry.signals) set.add(signal);
    signals.set(entry.session, set);
  }
  return {
    has_strong_session: [...signals.values()].some(
      (set) =>
        set.has("explicit_future") &&
        (set.has("after_reject") || set.has("repeated_instruction")),
    ),
    no_repository_only: entries.every((entry) => !entry.repository),
    project_count: new Set(entries.map((entry) => entry.project)).size,
    real_session_count: new Set(
      entries.filter((entry) => entry.real).map((entry) => entry.session),
    ).size,
    session_count: signals.size,
  };
}

/**
 * The threshold table (design: 閾値). Job planning applies it to a cluster's
 * members, and the review inbox to a rule's active supporting evidence.
 */
export function meetsThreshold(
  counts: ThresholdCounts,
  storeId: string,
  thresholds: ConversationThresholds,
): boolean {
  if (storeId !== GLOBAL_STORE_ID) {
    // Pseudo sessions alone never meet a repository threshold.
    return (
      counts.real_session_count > 0 &&
      (counts.session_count >= thresholds.repository.minSessions ||
        counts.has_strong_session)
    );
  }
  return (
    (counts.project_count >= thresholds.global.minProjects &&
      counts.session_count >= thresholds.global.minSessions) ||
    (counts.no_repository_only &&
      counts.session_count >= thresholds.noRepository.minSessions)
  );
}
