import { createHash } from "node:crypto";

import { z } from "zod";

import { compareCodeUnits } from "./canonical.js";
import {
  UtteranceIdSchema,
  type ConversationDataRecord,
  type UtteranceRecord,
} from "./conversation-records.js";
import { ClusterIdSchema } from "./conversation-job-state.js";

/** Candidates in one session this close (inclusive) form one episode. */
const EPISODE_GAP_MS = 10 * 60 * 1_000;
/** Jaccard similarity (inclusive) at which two episodes share a cluster. */
export const SIMILARITY_THRESHOLD = 0.35;

const EpisodeIdSchema = z
  .string()
  .regex(/^ep_[0-9a-f]{32}$/u, "must be ep_ + 32 lowercase hex digits");

/**
 * One episode and the cluster it was assigned to, in `episodes.jsonl`. The
 * file is a union on `type` so that PR5 can add `ClusterMerged` records
 * (design: 閾値未満のクラスタの統合) beside these without a new file.
 */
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

export const EpisodesFileRecordSchema = z.discriminatedUnion("type", [
  EpisodeRecordSchema,
]);
export type EpisodesFileRecord = z.infer<typeof EpisodesFileRecordSchema>;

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
/** A path: `~/…`, `/…`, `./…`, `../…`, or `a/b/…` with two or more parts. */
const PATH =
  /(?:^|(?<=[\s(["'=:]))(?:~|\.{1,2})?\/[^\s)"'\]]*|\b[\w.-]+(?:\/[\w.-]+){2,}/gu;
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
 * Existing clusters are never rebuilt or split. A stored episode whose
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
  for (const episode of stored) {
    for (const id of episode.utterance_ids) assigned.add(id);
    const present = episode.utterance_ids.filter((id) => candidates.has(id));
    if (present.length === 0) continue;
    existing.push({
      clusterId: episode.cluster_id,
      grams: episodeGrams(present, candidates),
    });
    const set = members.get(episode.cluster_id) ?? new Set<string>();
    for (const id of present) set.add(id);
    members.set(episode.cluster_id, set);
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
  for (const episode of fresh) {
    let best: { clusterId: string; score: number } | null = null;
    for (const candidate of existing) {
      const score = jaccard(episode.grams, candidate.grams);
      if (
        score >= SIMILARITY_THRESHOLD &&
        (best === null ||
          score > best.score ||
          (score === best.score &&
            compareCodeUnits(candidate.clusterId, best.clusterId) < 0))
      ) {
        best = { clusterId: candidate.clusterId, score };
      }
    }
    if (best === null) {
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
  for (let left = 0; left < unmatched.length; left += 1) {
    for (let right = left + 1; right < unmatched.length; right += 1) {
      const a = find(left);
      const b = find(right);
      // Already joined: the pair cannot change the result, so skip it.
      if (
        a !== b &&
        jaccard(unmatched[left]!.grams, unmatched[right]!.grams) >=
          SIMILARITY_THRESHOLD
      ) {
        // The lower index (lower episode ID) stays the root: the cluster is
        // named after its first episode.
        parent[Math.max(a, b)] = Math.min(a, b);
      }
    }
  }
  unmatched.forEach((episode, index) => {
    const root = unmatched[find(index)]!;
    newEpisodes.push(record(episode.id, clusterIdFor(root.id), episode.ids));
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
