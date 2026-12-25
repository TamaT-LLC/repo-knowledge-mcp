import { createHash } from "node:crypto";

import { z } from "zod";

import { compareCodeUnits } from "./canonical.js";
import { ClusterIdSchema } from "./conversation-job-state.js";
import {
  type ConversationDataRecord,
  UtteranceIdSchema,
  type UtteranceRecord,
} from "./conversation-records.js";
import { JobIdSchema } from "./domain-schemas.js";

/** Candidates in one session this close (inclusive) form one episode. */
const EPISODE_GAP_MS = 10 * 60 * 1_000;
/** Jaccard similarity (inclusive) at which two episodes share a cluster. */
export const SIMILARITY_THRESHOLD = 0.35;

/** Random, never derived from the label's text. */
export const LabelIdSchema = z
  .string()
  .regex(/^lbl_[0-9a-f]{32}$/u, "must be lbl_ + 32 lowercase hex digits");

const EpisodeIdSchema = z
  .string()
  .regex(/^ep_[0-9a-f]{32}$/u, "must be ep_ + 32 lowercase hex digits");

/** One episode and the cluster it was assigned to, in `episodes.jsonl`. */
const EpisodeRecordSchema = z.strictObject({
  type: z.literal("episode"),
  episode_id: EpisodeIdSchema,
  cluster_id: ClusterIdSchema,
  /** Code-unit order; an episode is never extended once written. */
  utterance_ids: z
    .array(UtteranceIdSchema)
    .min(1)
    .refine(
      (values) =>
        values.every(
          (value, index) => index === 0 || values[index - 1]! < value,
        ),
      "must be sorted and unique",
    ),
});
export type EpisodeRecord = z.infer<typeof EpisodeRecordSchema>;

/**
 * `ClusterMerged` (design: 閾値未満のクラスタの統合): clusters a grouping
 * label tied together, beside the episodes they hold. The label is named by
 * ID only; its text is in `grouping-runs.jsonl`.
 */
const ClusterMergedRecordSchema = z.strictObject({
  type: z.literal("cluster_merged"),
  /** The oldest cluster: the one that stays. */
  cluster_id: ClusterIdSchema,
  merged_cluster_ids: z.array(ClusterIdSchema).min(1),
  job_id: JobIdSchema,
  label_id: LabelIdSchema,
});
export type ClusterMergedRecord = z.infer<typeof ClusterMergedRecordSchema>;

export const EpisodesFileRecordSchema = z.discriminatedUnion("type", [
  EpisodeRecordSchema,
  ClusterMergedRecordSchema,
]);
export type EpisodesFileRecord = z.infer<typeof EpisodesFileRecordSchema>;

/**
 * Follows the recorded merges from a cluster to the one that stays. Merges
 * name clusters as they are at the time, so the links form chains without a
 * cycle; the guard only keeps a hand-edited file from looping.
 */
export function clusterResolver(
  records: readonly EpisodesFileRecord[],
): (clusterId: string) => string {
  const mergedInto = new Map<string, string>();
  for (const record of records) {
    if (record.type !== "cluster_merged") continue;
    for (const id of record.merged_cluster_ids) {
      mergedInto.set(id, record.cluster_id);
    }
  }
  return (clusterId) => followLinks(clusterId, mergedInto);
}

/** The end of a chain of links; stops where a damaged chain would repeat. */
export function followLinks(
  start: string,
  links: ReadonlyMap<string, string>,
): string {
  const seen = new Set<string>();
  let current = start;
  for (
    let next = links.get(current);
    next !== undefined && !seen.has(current);
    next = links.get(current)
  ) {
    seen.add(current);
    current = next;
  }
  return current;
}

/**
 * Utterances distillation may use: `high` human confidence, and `medium`
 * whose only reason is the SDK allowlist (design: 人間度の規則).
 */
export function isDistillableUtterance(record: UtteranceRecord): boolean {
  return (
    record.human_confidence === "high" ||
    (record.human_confidence === "medium" &&
      record.human_reasons.length === 1 &&
      record.human_reasons[0] === "H-SDK-ALLOWLISTED")
  );
}

/**
 * Stored utterances that clustering may use: distillable, and not the
 * history copy of an utterance a transcript copy superseded.
 */
export function clusteringCandidates(
  records: readonly ConversationDataRecord[],
): Map<string, UtteranceRecord> {
  const superseded = new Set<string>();
  for (const record of records) {
    if (record.type === "superseded") superseded.add(record.utterance_id);
  }
  const candidates = new Map<string, UtteranceRecord>();
  for (const record of records) {
    if (
      record.type === "utterance" &&
      !superseded.has(record.utterance_id) &&
      isDistillableUtterance(record)
    ) {
      candidates.set(record.utterance_id, record);
    }
  }
  return candidates;
}

const CODE_FENCE = /```[\s\S]*?(?:```|$)/gu;
const INLINE_CODE = /`[^`\n]*`/gu;
const URL = /\b[a-z][a-z0-9+.-]*:\/\/\S+/giu;
/**
 * A path: `~/…`, `/…`, `./…`, `../…`, `a/b/c…` with three or more parts, or
 * `a/b.ext` (two parts, the last with an extension). Two parts without an
 * extension are prose as often as a path (`and/or`, `client/server`).
 */
const PATH =
  /(?:^|(?<=[\s(["'=:]))(?:~|\.{1,2})?\/[^\s)"'\]]*|\b[\w.-]+(?:\/[\w.-]+){2,}|\b[\w.-]+\/[\w.-]*\.[a-z0-9]{1,10}\b/gu;
const PLACEHOLDER = /\[REDACTED\]/gu;

/**
 * Text as similarity sees it: NFKC, lower case, and without code, URLs,
 * paths, or masking placeholders, which say little about intent.
 */
export function normalizeForSimilarity(text: string): string {
  // Placeholders first: lower-casing would hide them from the pattern.
  return text
    .replace(PLACEHOLDER, " ")
    .normalize("NFKC")
    .toLowerCase()
    .replace(CODE_FENCE, " ")
    .replace(INLINE_CODE, " ")
    .replace(URL, " ")
    .replace(PATH, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/** Character 3-grams of the normalized text, by code point. */
export function characterTrigrams(text: string): Set<string> {
  return trigramsOfNormalized(normalizeForSimilarity(text));
}

function trigramsOfNormalized(normalized: string): Set<string> {
  const characters = [...normalized];
  const grams = new Set<string>();
  for (let index = 0; index + 3 <= characters.length; index += 1) {
    grams.add(characters.slice(index, index + 3).join(""));
  }
  return grams;
}

/** |A ∩ B| / |A ∪ B|; two empty sets are not similar. */
export function jaccard(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): number {
  if (left.size === 0 && right.size === 0) return 0;
  const [small, large] =
    left.size <= right.size ? [left, right] : [right, left];
  let shared = 0;
  for (const gram of small) if (large.has(gram)) shared += 1;
  return shared / (left.size + right.size - shared);
}

/**
 * Pairs that may reach {@link SIMILARITY_THRESHOLD}, found without comparing
 * every pair (prefix filtering): with the grams of every set in one global
 * order, rarest first, two sets whose Jaccard is at least `t` share a gram
 * among the first `n - ⌈t·n⌉ + 1` grams of each. The prefix kept here is one
 * gram longer than that bound, so floating-point rounding cannot cut a
 * qualifying pair. Candidates are still checked with {@link jaccard}, so the
 * result is exactly the pairs at or above the threshold.
 *
 * `right` omitted pairs `left` with itself (each unordered pair once, the
 * lower index first). Each pair goes to `visit` as it is found, so none is
 * kept; `skip` lets the caller pass over a pair before it is verified (one
 * already joined, say).
 */
function forEachSimilarPair(
  left: readonly ReadonlySet<string>[],
  right: readonly ReadonlySet<string>[] | undefined,
  visit: (left: number, right: number) => void,
  skip?: (left: number, right: number) => boolean,
): void {
  // One global order: rarest gram first, then the gram seen first (the
  // inputs come in a fixed order). Each set becomes the keys of its grams in
  // ascending order; a key is unique to its gram.
  const counts = new Map<string, { count: number; first: number }>();
  const entriesOf = (sets: readonly ReadonlySet<string>[]) =>
    sets.map((grams) => {
      const entries: { count: number; first: number }[] = [];
      for (const gram of grams) {
        let entry = counts.get(gram);
        if (entry === undefined) {
          entry = { count: 0, first: counts.size };
          counts.set(gram, entry);
        }
        entry.count += 1;
        entries.push(entry);
      }
      return entries;
    });
  const leftEntries = entriesOf(left);
  const rightEntries = right === undefined ? null : entriesOf(right);
  const stride = counts.size;
  const ranked = (
    sets: readonly { count: number; first: number }[][],
  ): Float64Array[] =>
    sets.map((entries) =>
      Float64Array.from(
        entries,
        (entry) => entry.count * stride + entry.first,
      ).sort(),
    );
  const leftRanks = ranked(leftEntries);
  const rightRanks = rightEntries === null ? leftRanks : ranked(rightEntries);
  const prefixLength = (size: number): number =>
    Math.min(size, size - Math.floor(SIMILARITY_THRESHOLD * size) + 2);
  const postings = new Map<number, number[]>();
  const addPostings = (ranks: Float64Array, index: number): void => {
    for (const value of ranks.subarray(0, prefixLength(ranks.length))) {
      const list = postings.get(value);
      if (list === undefined) postings.set(value, [index]);
      else list.push(index);
    }
  };
  if (right !== undefined) rightRanks.forEach(addPostings);
  // The last probe that reached each set, so a set is checked once per probe.
  const seen = new Int32Array(rightRanks.length).fill(-1);
  leftRanks.forEach((ranks, index) => {
    for (const value of ranks.subarray(0, prefixLength(ranks.length))) {
      const list = postings.get(value);
      if (list === undefined) continue;
      for (const other of list) {
        if (seen[other] === index) continue;
        seen[other] = index;
        const [a, b] = right === undefined ? [other, index] : [index, other];
        if (skip?.(a, b) === true) continue;
        if (similarEnough(ranks, rightRanks[other]!)) visit(a, b);
      }
    }
    // A self-join indexes each set after probing it: every pair once, the
    // lower index first.
    if (right === undefined) addPostings(ranks, index);
  });
}

/**
 * Whether {@link jaccard} of two ascending key arrays of distinct values
 * reaches the threshold. The merge stops once the grams left cannot bring
 * the overlap up to it; the bound is rounded down, so a qualifying pair is
 * never cut, and the answer is the same comparison {@link jaccard} makes.
 */
function similarEnough(left: Float64Array, right: Float64Array): boolean {
  const total = left.length + right.length;
  if (total === 0) return false;
  const needed = Math.floor(
    (SIMILARITY_THRESHOLD * total) / (1 + SIMILARITY_THRESHOLD) - 1,
  );
  let shared = 0;
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    if (shared + Math.min(left.length - i, right.length - j) < needed) {
      return false;
    }
    if (left[i] === right[j]) {
      shared += 1;
      i += 1;
      j += 1;
    } else if (left[i]! < right[j]!) i += 1;
    else j += 1;
  }
  return shared / (total - shared) >= SIMILARITY_THRESHOLD;
}

function hex32(label: string, value: string): string {
  return createHash("sha256")
    .update(`${label}\0${value}`, "utf8")
    .digest("hex")
    .slice(0, 32);
}

/** Derived from the members, so the same candidates give the same ID. */
export function episodeId(utteranceIds: readonly string[]): string {
  return `ep_${hex32("repo-knowledge/episode", utteranceIds.join(","))}`;
}

/** Derived from the episode the cluster was created with. */
export function clusterIdFor(firstEpisodeId: string): string {
  return `cl_${hex32("repo-knowledge/cluster", firstEpisodeId)}`;
}

/**
 * Joins candidates not yet in an episode: same source and session, each
 * within {@link EPISODE_GAP_MS} of the previous one. Stored episodes are
 * never extended, so a late candidate starts an episode of its own.
 */
export function joinNewEpisodes(
  candidates: ReadonlyMap<string, UtteranceRecord>,
  assigned: ReadonlySet<string>,
): string[][] {
  const bySession = new Map<string, UtteranceRecord[]>();
  for (const record of candidates.values()) {
    if (assigned.has(record.utterance_id)) continue;
    const session = JSON.stringify([record.source, record.session_id]);
    const list = bySession.get(session) ?? [];
    list.push(record);
    bySession.set(session, list);
  }
  const episodes: string[][] = [];
  for (const list of bySession.values()) {
    list.sort(
      (left, right) =>
        Date.parse(left.timestamp) - Date.parse(right.timestamp) ||
        compareCodeUnits(left.utterance_id, right.utterance_id),
    );
    let current: string[] = [];
    let last = Number.NEGATIVE_INFINITY;
    for (const record of list) {
      const time = Date.parse(record.timestamp);
      if (current.length > 0 && time - last > EPISODE_GAP_MS) {
        episodes.push(current);
        current = [];
      }
      current.push(record.utterance_id);
      last = time;
    }
    if (current.length > 0) episodes.push(current);
  }
  return episodes.map((ids) => [...ids].sort(compareCodeUnits));
}

interface Fingerprint {
  readonly clusterId: string;
  readonly grams: ReadonlySet<string>;
}

/** The text of an episode, from the members that are still candidates. */
function episodeGrams(
  utteranceIds: readonly string[],
  candidates: ReadonlyMap<string, UtteranceRecord>,
): Set<string> {
  // Each member is normalized on its own, so an unclosed code fence ends
  // with its utterance instead of removing the members after it.
  const text = utteranceIds
    .map((id) => candidates.get(id)?.text)
    .filter((value) => value !== undefined)
    .map(normalizeForSimilarity)
    .filter((value) => value !== "")
    .join(" ");
  return trigramsOfNormalized(text);
}

export interface ClusteringResult {
  /** Every cluster's current candidate members, in code-unit order. */
  readonly clusters: ReadonlyMap<string, readonly string[]>;
  /** Episodes to append to `episodes.jsonl`, in assignment order. */
  readonly newEpisodes: readonly EpisodeRecord[];
}

/**
 * Assigns new episodes (design: 割り当て), in code-unit order of their IDs:
 *
 * 1. to the existing cluster with the highest Jaccard (≥ 0.35) to any of its
 *    episodes, the lower cluster ID winning a tie;
 * 2. the rest are joined pairwise (≥ 0.35) with union-find into new clusters;
 * 3. what is left alone becomes a cluster of its own.
 *
 * Merged clusters count as the one they were merged into. Existing clusters
 * are never rebuilt or split. A stored episode whose
 * members are all gone (superseded, or no longer distillable) no longer
 * takes part in matching.
 */
export function assignEpisodes(
  candidates: ReadonlyMap<string, UtteranceRecord>,
  stored: readonly EpisodesFileRecord[],
): ClusteringResult {
  const assigned = new Set<string>();
  const existing: Fingerprint[] = [];
  const members = new Map<string, Set<string>>();
  const resolve = clusterResolver(stored);
  for (const episode of stored) {
    if (episode.type !== "episode") continue;
    for (const id of episode.utterance_ids) assigned.add(id);
    const present = episode.utterance_ids.filter((id) => candidates.has(id));
    if (present.length === 0) continue;
    const clusterId = resolve(episode.cluster_id);
    existing.push({ clusterId, grams: episodeGrams(present, candidates) });
    const set = members.get(clusterId) ?? new Set<string>();
    for (const id of present) set.add(id);
    members.set(clusterId, set);
  }

  const fresh = joinNewEpisodes(candidates, assigned)
    .map((ids) => ({
      grams: episodeGrams(ids, candidates),
      id: episodeId(ids),
      ids,
    }))
    .sort((left, right) => compareCodeUnits(left.id, right.id));

  const newEpisodes: EpisodeRecord[] = [];
  const unmatched: typeof fresh = [];
  // Only the best match of each new episode is kept: the highest score,
  // then the lowest cluster ID.
  const bestMatch: ({ clusterId: string; score: number } | null)[] = fresh.map(
    () => null,
  );
  forEachSimilarPair(
    fresh.map((episode) => episode.grams),
    existing.map((candidate) => candidate.grams),
    (index, other) => {
      const candidate = existing[other]!;
      const score = jaccard(fresh[index]!.grams, candidate.grams);
      const best = bestMatch[index];
      if (
        best === null ||
        best === undefined ||
        score > best.score ||
        (score === best.score &&
          compareCodeUnits(candidate.clusterId, best.clusterId) < 0)
      ) {
        bestMatch[index] = { clusterId: candidate.clusterId, score };
      }
    },
  );
  for (const [index, episode] of fresh.entries()) {
    const best = bestMatch[index];
    if (best === null || best === undefined) {
      unmatched.push(episode);
      continue;
    }
    newEpisodes.push(record(episode.id, best.clusterId, episode.ids));
  }

  // Union-find over the episodes no existing cluster took.
  const parent = unmatched.map((_, index) => index);
  const find = (index: number): number => {
    while (parent[index] !== index) {
      parent[index] = parent[parent[index]!]!;
      index = parent[index]!;
    }
    return index;
  };
  // Only pairs at or above the threshold, found without comparing every
  // pair. Joining is order-independent: the lower index (lower episode ID)
  // stays the root, so the cluster is named after its first episode.
  // A pair already in one cluster is skipped before it is verified, so
  // many copies of one text join in about linear time.
  forEachSimilarPair(
    unmatched.map((episode) => episode.grams),
    undefined,
    (left, right) => {
      const a = find(left);
      const b = find(right);
      if (a !== b) parent[Math.max(a, b)] = Math.min(a, b);
    },
    (left, right) => find(left) === find(right),
  );
  unmatched.forEach((episode, index) => {
    const root = unmatched[find(index)]!;
    // Resolved too: an episode rebuilt after a purge can give the ID of a
    // cluster that was merged away.
    newEpisodes.push(
      record(episode.id, resolve(clusterIdFor(root.id)), episode.ids),
    );
  });

  for (const episode of newEpisodes) {
    const set = members.get(episode.cluster_id) ?? new Set<string>();
    for (const id of episode.utterance_ids) set.add(id);
    members.set(episode.cluster_id, set);
  }
  const clusters = new Map<string, readonly string[]>(
    [...members.entries()]
      .sort(([left], [right]) => compareCodeUnits(left, right))
      .map(([id, set]) => [id, [...set].sort(compareCodeUnits)]),
  );
  return { clusters, newEpisodes };
}

function record(
  episodeId: string,
  clusterId: string,
  utteranceIds: readonly string[],
): EpisodeRecord {
  return {
    type: "episode",
    episode_id: episodeId,
    cluster_id: clusterId,
    utterance_ids: [...utteranceIds],
  };
}
