/** A pseudo-session utterance this close (inclusive) to a real one is not counted. */
const PSEUDO_SESSION_OVERLAP_MS = 10 * 60 * 1_000;

/** One utterance, or the evidence made from it, as the thresholds see it. */
export interface ThresholdEntry {
  readonly project: string;
  /** False for a pseudo session. */
  readonly real: boolean;
  readonly session: string;
  /** Epoch milliseconds; `NaN` is never close to anything. */
  readonly time: number;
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
