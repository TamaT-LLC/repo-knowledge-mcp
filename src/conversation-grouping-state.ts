import { randomBytes } from "node:crypto";

import { z } from "zod";

import { followLinks, LabelIdSchema } from "./conversation-clustering.js";
import { normalizeLabel } from "./conversation-grouping-prompt.js";
import { ClusterIdSchema } from "./conversation-job-state.js";
import { UtteranceIdSchema } from "./conversation-records.js";
import {
  IsoDateTimeSchema,
  JobIdSchema,
  NonEmptyStringSchema,
} from "./domain-schemas.js";

const LabelIdsSchema = z.array(LabelIdSchema);
const ClusterIdsSchema = z.array(ClusterIdSchema);

/**
 * One line of `grouping-runs.jsonl` (design: 閾値未満のクラスタの統合). The
 * file is not canonical: it only affects how clusters are joined.
 */
export const GroupingRecordSchema = z.discriminatedUnion("type", [
  /** Written before a labelling request leaves, so a crash still shows it. */
  z.strictObject({
    type: z.literal("sent"),
    job_id: JobIdSchema,
    cluster_ids: ClusterIdsSchema.min(1),
    sent_at: IsoDateTimeSchema,
  }),
  /** The only record that holds a label's text. */
  z.strictObject({
    type: z.literal("labeled"),
    label_id: LabelIdSchema,
    cluster_id: ClusterIdSchema,
    /** The representative utterance sent for this cluster. */
    utterance_id: UtteranceIdSchema,
    /**
     * Every utterance the text may have been written from: the
     * representatives of the clusters it was first given to. Purging one
     * removes the text wherever it is, and a label is sent only while all
     * of them may be.
     */
    origin_utterance_ids: z.array(UtteranceIdSchema).min(1),
    label: NonEmptyStringSchema,
    normalized_label: NonEmptyStringSchema,
    job_id: JobIdSchema,
  }),
  /** Left for the next run by the job limit. */
  z.strictObject({
    type: z.literal("deferred"),
    run_id: NonEmptyStringSchema,
    cluster_ids: ClusterIdsSchema,
    label_ids: LabelIdsSchema,
  }),
  /** Clusters of a labelling job that got no usable label. */
  z.strictObject({
    type: z.literal("failed"),
    job_id: JobIdSchema,
    cluster_ids: ClusterIdsSchema.min(1),
  }),
  /** A new label, to be compared with every other one. */
  z.strictObject({
    type: z.literal("label_pending"),
    label_id: LabelIdSchema,
    utterance_ids: z.array(UtteranceIdSchema).min(1),
  }),
  /** One comparison job: the pending labels against one chunk of others. */
  z.strictObject({
    type: z.literal("label_compared"),
    job_id: JobIdSchema,
    label_ids: LabelIdsSchema.min(1),
    /** The chunk, by label ID: positions would move as labels come and go. */
    other_label_ids: LabelIdsSchema,
    outcome: z.enum(["failed", "succeeded"]),
    /** Every chunk succeeded: `label_ids` are no longer pending. */
    completed: z.boolean(),
  }),
  /** `label_id` means the same as the older `alias_of`. */
  z.strictObject({
    type: z.literal("aliased"),
    label_id: LabelIdSchema,
    alias_of: LabelIdSchema,
    job_id: JobIdSchema,
  }),
]);
export type GroupingRecord = z.infer<typeof GroupingRecordSchema>;

export interface GroupingLabel {
  readonly id: string;
  readonly normalized: string;
  readonly originUtteranceIds: readonly string[];
  readonly text: string;
}

/** What `grouping-runs.jsonl` says now. */
export interface GroupingState {
  /** Clusters sent or deferred before; the unlabeled among them carry over. */
  readonly carriedClusterIds: ReadonlySet<string>;
  /** Labelling jobs with a `sent` record. */
  readonly sentJobIds: ReadonlySet<string>;
  /** Labels that still have their text, oldest first. */
  readonly labels: ReadonlyMap<string, GroupingLabel>;
  /** The label each cluster was given, by the cluster's ID at the time. */
  readonly labelOfCluster: ReadonlyMap<string, string>;
  /** The latest job that gave a label or an alias to it. */
  readonly latestJobOfLabel: ReadonlyMap<string, string>;
  /** Pending labels of each comparison left part-way, oldest first. */
  readonly openComparisons: readonly (readonly string[])[];
  /** Pending labels no comparison has been sent for. */
  readonly uncomparedLabelIds: readonly string[];
  /** True when the two labels were in one successful comparison. */
  readonly wereCompared: (left: string, right: string) => boolean;
  /** Follows aliases to the oldest label. */
  readonly resolveLabel: (labelId: string) => string;
}

export function readGroupingState(
  records: readonly GroupingRecord[],
): GroupingState {
  const carried = new Set<string>();
  const sentJobs = new Set<string>();
  const labels = new Map<string, GroupingLabel>();
  const labelOfCluster = new Map<string, string>();
  const latestJob = new Map<string, string>();
  const pending = new Set<string>();
  const aliases = new Map<string, string>();
  const compared = new Map<string, Set<string>>();
  const open = new Map<string, readonly string[]>();
  for (const record of records) {
    switch (record.type) {
      case "sent":
        sentJobs.add(record.job_id);
        for (const id of record.cluster_ids) carried.add(id);
        break;
      case "deferred":
        for (const id of record.cluster_ids) carried.add(id);
        break;
      case "labeled":
        labelOfCluster.set(record.cluster_id, record.label_id);
        latestJob.set(record.label_id, record.job_id);
        if (!labels.has(record.label_id)) {
          labels.set(record.label_id, {
            id: record.label_id,
            normalized: record.normalized_label,
            originUtteranceIds: record.origin_utterance_ids,
            text: record.label,
          });
        }
        break;
      case "label_pending":
        pending.add(record.label_id);
        break;
      case "label_compared": {
        const group = record.label_ids.join(",");
        if (record.outcome === "succeeded") {
          for (const id of record.label_ids) {
            const others = compared.get(id) ?? new Set<string>();
            for (const other of record.label_ids) others.add(other);
            for (const other of record.other_label_ids) others.add(other);
            compared.set(id, others);
          }
        }
        if (record.completed) {
          for (const id of record.label_ids) pending.delete(id);
          open.delete(group);
        } else {
          open.set(group, record.label_ids);
        }
        break;
      }
      case "aliased":
        aliases.set(record.label_id, record.alias_of);
        latestJob.set(record.label_id, record.job_id);
        latestJob.set(record.alias_of, record.job_id);
        break;
      case "failed":
        break;
    }
  }
  // A pending label without its text was purged: there is nothing to send.
  const waiting = new Set([...labels.keys()].filter((id) => pending.has(id)));
  const openComparisons: string[][] = [];
  for (const group of open.values()) {
    const left = group.filter((id) => waiting.delete(id));
    if (left.length > 0) openComparisons.push(left);
  }
  return {
    carriedClusterIds: carried,
    labelOfCluster,
    labels,
    latestJobOfLabel: latestJob,
    openComparisons,
    resolveLabel: (labelId) => followLinks(labelId, aliases),
    sentJobIds: sentJobs,
    uncomparedLabelIds: [...waiting],
    wereCompared: (left, right) =>
      compared.get(left)?.has(right) === true ||
      compared.get(right)?.has(left) === true,
  };
}

/** A cluster a labelling job answered for. */
export interface LabeledCluster {
  readonly clusterId: string;
  readonly label: string;
  /** Its representative utterance. */
  readonly utteranceId: string;
}

/** Records for the labels of one job; equal labels get one ID. */
export function labelRecords(
  jobId: string,
  labeled: readonly LabeledCluster[],
  known: {
    /** The labels a new one may be equal to. */
    readonly sendable: ReadonlyMap<string, GroupingLabel>;
    readonly state: GroupingState;
  },
  nextLabelId: () => string = () => `lbl_${randomBytes(16).toString("hex")}`,
): GroupingRecord[] {
  const groups = new Map<string, LabeledCluster[]>();
  for (const entry of labeled) {
    const normalized = normalizeLabel(entry.label);
    groups.set(normalized, [...(groups.get(normalized) ?? []), entry]);
  }
  return [...groups].flatMap(([normalized, entries]) => {
    const equal = (label: GroupingLabel) => label.normalized === normalized;
    const reused = [...known.sendable.values()].find(equal);
    const label = reused ?? {
      id: nextLabelId(),
      normalized,
      originUtteranceIds: entries.map((entry) => entry.utteranceId),
      text: entries[0]!.label,
    };
    const records: GroupingRecord[] = entries.map((entry) => ({
      cluster_id: entry.clusterId,
      job_id: jobId,
      label: label.text,
      label_id: label.id,
      normalized_label: normalized,
      origin_utterance_ids: [...label.originUtteranceIds],
      type: "labeled",
      utterance_id: entry.utteranceId,
    }));
    if (reused !== undefined) return records;
    records.push({
      label_id: label.id,
      type: "label_pending",
      utterance_ids: [...label.originUtteranceIds],
    });
    // The same words written from an utterance that may no longer be sent:
    // the clusters belong together, but only the new label may be sent.
    const withheld = [...known.state.labels.values()].find(equal);
    if (withheld !== undefined) {
      records.push({
        alias_of: known.state.resolveLabel(withheld.id),
        job_id: jobId,
        label_id: label.id,
        type: "aliased",
      });
    }
    return records;
  });
}

/**
 * Aliases the newer label of each pair to the older one. Both are followed
 * to the end of their chains first, so aliases never form a cycle.
 */
export function aliasRecords(
  jobId: string,
  pairs: readonly (readonly [string, string])[],
  state: GroupingState,
): GroupingRecord[] {
  const order = [...state.labels.keys()];
  const added = new Map<string, string>();
  const resolve = (id: string) => followLinks(state.resolveLabel(id), added);
  return pairs.flatMap(([left, right]): GroupingRecord[] => {
    const roots = [resolve(left), resolve(right)];
    if (roots[0] === roots[1]) return [];
    // A root without its text was purged: -1 makes it older than any other.
    const [older, newer] = roots.sort(
      (a, b) => order.indexOf(a) - order.indexOf(b),
    ) as [string, string];
    added.set(newer, older);
    return [
      { alias_of: older, job_id: jobId, label_id: newer, type: "aliased" },
    ];
  });
}
