import { randomBytes } from "node:crypto";

import { compareCodeUnits } from "./canonical.js";
import {
  characterTrigrams,
  type ClusterMergedRecord,
  jaccard,
} from "./conversation-clustering.js";
import { PROVIDER_MAX_CHARACTERS } from "./conversation-distillation-prompt.js";
import {
  isUsableLabel,
  jobAlias,
  LABEL_COMPARISON_CHUNK_SIZE,
  labelComparisonRequest,
  labelingRequest,
  MAX_LABELING_CLUSTERS,
  MAX_LISTED_LABELS,
  MAX_PENDING_LABELS,
  normalizeLabel,
  parseLabelComparisonOutput,
  parseLabelingOutput,
  REPRESENTATIVE_MAX_CHARACTERS,
} from "./conversation-grouping-prompt.js";
import {
  type GroupingLabel,
  type GroupingRecord,
  type GroupingState,
  readGroupingState,
} from "./conversation-grouping-state.js";
import type {
  ConversationClusterView,
  ConversationJobCoordinator,
  DistillConversationsRequest,
} from "./conversation-job-coordinator.js";
import { exclusionReason } from "./conversation-job-planner.js";
import { ConversationProviderOutputError } from "./conversation-provider-prompt.js";
import type { ConversationProviderSession } from "./conversation-provider-session.js";
import {
  type ExpiredTombstone,
  matchesExcludedProject,
  storedMatchTarget,
  type UtteranceRecord,
} from "./conversation-records.js";
import { truncateMaskedText } from "./conversation-redaction.js";
import type {
  ConversationPlanningArea,
  ConversationStore,
} from "./conversation-store.js";
import { createDomainId } from "./ids.js";
import { LlmProviderError } from "./llm-provider.js";
import {
  assertNoSensitiveContent,
  SensitiveContentTransmissionError,
} from "./sensitive-content.js";

/** Unlabeled clusters that start a labelling job on their own. */
const TRIGGER_CLUSTERS = 10;
/** Age (inclusive) of the oldest unlabeled cluster that starts one. */
const TRIGGER_AGE_MS = 7 * 24 * 60 * 60 * 1_000;

/** Why unlabeled clusters are labelled in this run (design: 起動の条件). */
export type GroupingTrigger = "age" | "carried_over" | "count" | "requested";

export interface ConversationGroupingReport {
  /** Requests answered with something unusable, or not answered. */
  readonly failed_jobs: number;
  readonly labeled_clusters: number;
  /** Clusters merged into an older one. */
  readonly merged_clusters: number;
  /** New labels not yet compared with every other label. */
  readonly pending_labels: number;
  /** What started labelling, or `null` when no condition held. */
  readonly trigger: GroupingTrigger | null;
  /** Clusters below their threshold without a label. */
  readonly unlabeled_clusters: number;
}

export interface ConversationGroupingRunOptions {
  readonly conversations: ConversationStore;
  readonly coordinator: ConversationJobCoordinator;
  readonly now: () => Date;
  readonly repoIdsNamed: (nameWithOwner: string) => readonly string[];
  readonly request: DistillConversationsRequest;
  /** `--group-pending`. */
  readonly requested: boolean;
  readonly session: Pick<ConversationProviderSession, "send">;
}

/** A cluster to label, by the utterance that stands for it. */
interface UnlabeledCluster {
  readonly createdAt: number;
  readonly id: string;
  readonly representative: UtteranceRecord;
}

interface LabelingJob {
  readonly clusters: readonly UnlabeledCluster[];
  readonly jobId: string;
  readonly kind: "labeling";
  readonly listed: readonly GroupingLabel[];
}

interface ComparisonJob {
  /** True when no other chunk is left for these labels. */
  readonly completes: boolean;
  readonly jobId: string;
  readonly kind: "comparison";
  readonly labels: readonly GroupingLabel[];
  readonly others: readonly GroupingLabel[];
}

/** The state of `grouping-runs.jsonl` against the clusters as they are. */
interface GroupingView {
  readonly clusterView: ConversationClusterView;
  /** Labels that may be sent now, oldest first (design: 送信できるラベル). */
  readonly sendable: ReadonlyMap<string, GroupingLabel>;
  readonly state: GroupingState;
  readonly trigger: GroupingTrigger | null;
  /** Oldest first. */
  readonly unlabeled: readonly UnlabeledCluster[];
}

/**
 * Groups clusters below their threshold for one `distill-conversations` run
 * (design: 閾値未満のクラスタの統合): a model labels each cluster once, new
 * labels are compared with all others, and clusters with the same label are
 * merged here. No lock is held while the provider answers; the caller keeps
 * a second run from working on the same clusters.
 */
export class ConversationGroupingRun {
  readonly #options: ConversationGroupingRunOptions;
  readonly #runId = createDomainId("job");
  /** Clusters sent in this run: a failed one waits for the next. */
  readonly #sentClusters = new Set<string>();
  /** Comparisons that failed in this run, by {@link comparisonKey}. */
  readonly #failedComparisons = new Set<string>();
  /** A condition that held once holds until every cluster is labelled. */
  #trigger: GroupingTrigger | null = null;
  #failedJobs = 0;
  #labeled = 0;
  #merged = 0;

  constructor(options: ConversationGroupingRunOptions) {
    this.#options = options;
  }

  /** Clusters merged so far: what tells the caller to plan again. */
  get mergedClusters(): number {
    return this.#merged;
  }

  /** Sends up to `limit` jobs; returns how many were sent. */
  async run(limit: number): Promise<number> {
    let sent = 0;
    // One step past the limit merges what the last answer tied together.
    for (;;) {
      const job = await this.#next(sent < limit);
      if (job === null) return sent;
      sent += 1;
      await (job.kind === "labeling" ? this.#label(job) : this.#compare(job));
    }
  }

  /** What is left, recorded so the next run goes on without a trigger. */
  async finish(): Promise<ConversationGroupingReport> {
    return this.#withView(async (view, area) => {
      const clusters = view.unlabeled.filter(
        (cluster) => !this.#sentClusters.has(cluster.id),
      );
      const labels = pendingLabels(view);
      if ((view.trigger !== null && clusters.length > 0) || labels.length > 0) {
        await area.appendGroupingRecords([
          {
            cluster_ids:
              view.trigger === null ? [] : clusters.map(({ id }) => id),
            label_ids: labels,
            run_id: this.#runId,
            type: "deferred",
          },
        ]);
      }
      return this.#report(view);
    });
  }

  /** What a run would start from; for `--plan`, which writes nothing. */
  async preview(): Promise<ConversationGroupingReport> {
    return this.#withView(async (view) => this.#report(view));
  }

  #report(view: GroupingView): ConversationGroupingReport {
    return {
      failed_jobs: this.#failedJobs,
      labeled_clusters: this.#labeled,
      merged_clusters: this.#merged,
      pending_labels: pendingLabels(view).length,
      trigger: this.#trigger,
      unlabeled_clusters: view.unlabeled.length,
    };
  }

  /**
   * Merges what the records already tie together, then picks the next job.
   * The merge comes first so a run stopped after an answer was recorded is
   * finished by the next one.
   */
  async #next(maySend: boolean): Promise<ComparisonJob | LabelingJob | null> {
    for (;;) {
      const step = await this.#withView(async (view, area) => {
        const merges = mergesByLabel(view);
        if (merges.length > 0) {
          await area.appendEpisodes(merges);
          for (const merge of merges) {
            this.#merged += merge.merged_cluster_ids.length;
          }
          return "merged" as const;
        }
        if (!maySend) return null;
        return (
          (await this.#nextLabeling(view, area)) ??
          (await this.#nextComparison(view, area))
        );
      });
      if (step !== "merged") return step;
    }
  }

  async #nextLabeling(
    view: GroupingView,
    area: ConversationPlanningArea,
  ): Promise<LabelingJob | null> {
    if (view.trigger === null) return null;
    const clusters = view.unlabeled
      .filter((cluster) => !this.#sentClusters.has(cluster.id))
      .slice(0, MAX_LABELING_CLUSTERS);
    if (clusters.length === 0) return null;
    const jobId = createDomainId("job", this.#options.now().getTime());
    await area.appendGroupingRecords([
      {
        cluster_ids: clusters.map(({ id }) => id),
        job_id: jobId,
        sent_at: this.#options.now().toISOString(),
        type: "sent",
      },
    ]);
    for (const { id } of clusters) this.#sentClusters.add(id);
    return {
      clusters,
      jobId,
      kind: "labeling",
      listed: listedLabels([...view.sendable.values()], clusters),
    };
  }

  async #label(job: LabelingJob): Promise<void> {
    const input = {
      clusters: job.clusters.map((cluster, index) => ({
        id: jobAlias("cluster", index),
        utterance: representativeText(cluster),
      })),
      existing_labels: job.listed.map((label) => label.text),
    };
    const answer = await this.#ask(
      labelingRequest(input),
      countCharacters([
        ...input.clusters.map((cluster) => cluster.utterance),
        ...input.existing_labels,
      ]),
      parseLabelingOutput,
    );
    const labels = new Map(
      answer.output?.labels.map(({ cluster_id, label }) => [cluster_id, label]),
    );
    await this.#withView(async (view, area) => {
      // Reset meanwhile: these clusters are gone with the rest.
      if (!view.state.sentJobIds.has(job.jobId)) return;
      // An answer may repeat any text the request held. When some of it was
      // purged meanwhile, nothing of the answer is kept.
      const stored = new Set(view.clusterView.candidates.keys());
      const usable =
        job.clusters.every(({ representative }) =>
          stored.has(representative.utterance_id),
        ) && job.listed.every((label) => view.state.labels.has(label.id));
      const labeled: { cluster: UnlabeledCluster; label: string }[] = [];
      const failed: string[] = [];
      for (const [index, cluster] of job.clusters.entries()) {
        const label = labels.get(jobAlias("cluster", index))?.trim();
        if (usable && label !== undefined && isUsableLabel(label)) {
          labeled.push({ cluster, label });
        } else {
          failed.push(cluster.id);
        }
      }
      await area.appendGroupingRecords([
        ...labelRecords(job.jobId, labeled, view),
        ...(failed.length === 0
          ? []
          : [
              {
                cluster_ids: failed,
                job_id: job.jobId,
                type: "failed" as const,
              },
            ]),
      ]);
      this.#labeled += labeled.length;
      if (labeled.length === 0) this.#failedJobs += 1;
    });
    if (answer.stop !== undefined) throw answer.stop;
  }

  async #nextComparison(
    view: GroupingView,
    area: ConversationPlanningArea,
  ): Promise<ComparisonJob | null> {
    const { state } = view;
    const fresh = sendableOnly(state.uncomparedLabelIds, view);
    const groups = state.openComparisons.map((ids) => sendableOnly(ids, view));
    for (let start = 0; start < fresh.length; start += MAX_PENDING_LABELS) {
      groups.push(fresh.slice(start, start + MAX_PENDING_LABELS));
    }
    for (const labels of groups) {
      if (labels.length === 0) continue;
      const ids = new Set(labels.map((label) => label.id));
      const uncompared = [...view.sendable.values()].filter(
        (other) =>
          !ids.has(other.id) &&
          !labels.every((label) => state.wereCompared(label.id, other.id)),
      );
      const others = uncompared
        .filter(
          (other) =>
            !this.#failedComparisons.has(comparisonKey(labels, other.id)),
        )
        .slice(0, LABEL_COMPARISON_CHUNK_SIZE);
      const jobId = createDomainId("job", this.#options.now().getTime());
      if (others.length > 0) {
        return {
          completes: others.length === uncompared.length,
          jobId,
          kind: "comparison",
          labels,
          others,
        };
      }
      // What is left failed in this run.
      if (uncompared.length > 0) continue;
      const together = labels.every((left) =>
        labels.every(
          (right) => left === right || state.wereCompared(left.id, right.id),
        ),
      );
      if (!together) {
        if (this.#failedComparisons.has(comparisonKey(labels, null))) continue;
        return {
          completes: true,
          jobId,
          kind: "comparison",
          labels,
          others: [],
        };
      }
      // Nothing left to compare with: a single first label, or the rest of
      // the labels can no longer be sent.
      await area.appendGroupingRecords([
        {
          completed: true,
          job_id: jobId,
          label_ids: labels.map((label) => label.id),
          other_label_ids: [],
          outcome: "succeeded",
          type: "label_compared",
        },
      ]);
    }
    return null;
  }

  async #compare(job: ComparisonJob): Promise<void> {
    const alias =
      (prefix: string) => (label: GroupingLabel, index: number) => ({
        id: jobAlias(prefix, index),
        label: label.text,
      });
    const input = {
      new_labels: job.labels.map(alias("new")),
      other_labels: job.others.map(alias("other")),
    };
    const byAlias = new Map([
      ...job.labels.map(
        (label, index) => [jobAlias("new", index), label.id] as const,
      ),
      ...job.others.map(
        (label, index) => [jobAlias("other", index), label.id] as const,
      ),
    ]);
    const answer = await this.#ask(
      labelComparisonRequest(input),
      countCharacters([...job.labels, ...job.others].map(({ text }) => text)),
      parseLabelComparisonOutput,
    );
    await this.#withView(async (view, area) => {
      const succeeded = answer.output !== undefined;
      const compared = new Set(job.labels.map((label) => label.id));
      // Purged or reset meanwhile: there is nothing to keep about it.
      const labelIds = [...compared].filter((id) => view.state.labels.has(id));
      if (labelIds.length > 0) {
        const pairs = (answer.output?.same_pairs ?? []).flatMap(
          ({ left_id, right_id }) => {
            const left = byAlias.get(left_id);
            const right = byAlias.get(right_id);
            // Only the pairs asked about: one label of each is new.
            return left !== undefined &&
              right !== undefined &&
              (compared.has(left) || compared.has(right))
              ? [[left, right] as const]
              : [];
          },
        );
        await area.appendGroupingRecords([
          ...aliasRecords(job.jobId, pairs, view.state),
          {
            completed: succeeded && job.completes,
            job_id: job.jobId,
            label_ids: labelIds,
            other_label_ids: job.others.map((label) => label.id),
            outcome: succeeded ? "succeeded" : "failed",
            type: "label_compared",
          },
        ]);
      }
      if (succeeded) return;
      this.#failedJobs += 1;
      const others = job.others.map((label) => label.id);
      for (const id of others.length === 0 ? [null] : others) {
        this.#failedComparisons.add(comparisonKey(job.labels, id));
      }
    });
    if (answer.stop !== undefined) throw answer.stop;
  }

  /**
   * One request. An answer nobody can use only fails this job; anything
   * else is returned to be thrown once the job is recorded as failed.
   */
  async #ask<T>(
    request: Parameters<ConversationProviderSession["send"]>[0],
    characters: number,
    parse: (outputText: string) => T,
  ): Promise<{ readonly output?: T; readonly stop?: unknown }> {
    try {
      const response = await this.#options.session.send(request, characters);
      return { output: parse(response.outputText) };
    } catch (error) {
      return error instanceof ConversationProviderOutputError ||
        error instanceof SensitiveContentTransmissionError ||
        (error instanceof LlmProviderError && error.failureKind === "model")
        ? {}
        : { stop: error };
    }
  }

  async #withView<T>(
    work: (view: GroupingView, area: ConversationPlanningArea) => Promise<T>,
  ): Promise<T> {
    const { conversations, coordinator, request } = this.#options;
    return coordinator.withClusterView(
      conversations,
      request,
      async (clusterView, area) => {
        const state = readGroupingState(await area.readGroupingRecords());
        const maySend = await this.#sendableUtterances(clusterView, area);
        const sendable = new Map(
          [...state.labels].filter(([, label]) =>
            label.originUtteranceIds.every(maySend),
          ),
        );
        const unlabeled = unlabeledClusters(clusterView, state, maySend);
        this.#trigger ??= this.#triggerOf(unlabeled, clusterView, state);
        const trigger = unlabeled.length === 0 ? null : this.#trigger;
        return work({ clusterView, sendable, state, trigger, unlabeled }, area);
      },
    );
  }

  #triggerOf(
    unlabeled: readonly UnlabeledCluster[],
    view: ConversationClusterView,
    state: GroupingState,
  ): GroupingTrigger | null {
    const [oldest] = unlabeled;
    if (oldest === undefined) return null;
    if (this.#options.requested) return "requested";
    const carried = new Set(
      [...state.carriedClusterIds].map(view.resolveCluster),
    );
    if (unlabeled.some((cluster) => carried.has(cluster.id))) {
      return "carried_over";
    }
    if (unlabeled.length >= TRIGGER_CLUSTERS) return "count";
    return this.#options.now().getTime() - oldest.createdAt >= TRIGGER_AGE_MS
      ? "age"
      : null;
  }

  /**
   * Whether an utterance, or a label written from it, may be sent now. Text
   * removed by the retention period alone leaves its label sendable, so a
   * tombstone is judged by what it kept.
   */
  async #sendableUtterances(
    { context }: ConversationClusterView,
    area: ConversationPlanningArea,
  ): Promise<(utteranceId: string) => boolean> {
    if (context === null) return () => false;
    const { conversations, repoIdsNamed } = this.#options;
    const records = new Map<string, ExpiredTombstone | UtteranceRecord>();
    for (const record of await area.readRecords()) {
      if (record.type !== "superseded") {
        records.set(record.utterance_id, record);
      }
    }
    const filters = await conversations.readEffectivePurgeFilters();
    const purged = new Set(
      filters.length === 0
        ? []
        : await conversations.findMatchingIds({ filters }),
    );
    const mayExpiredSend = (record: ExpiredTombstone) => {
      const target = storedMatchTarget(record, (prefix) =>
        context.key.pathPrefixHmac(prefix),
      );
      const name = record.project.name_with_owner;
      const repoIds = name === null ? [] : repoIdsNamed(name);
      return (
        !context.config.excludeProjects.some((entry) =>
          matchesExcludedProject(entry, target),
        ) &&
        (name === null || repoIds.length > 0) &&
        repoIds.every(
          (id) =>
            context.isRegistered(id) &&
            !context.isDenied(id) &&
            !context.isExcluded(id),
        )
      );
    };
    return (utteranceId) => {
      const record = records.get(utteranceId);
      if (record === undefined || purged.has(utteranceId)) return false;
      return record.type === "utterance"
        ? exclusionReason(record, context) === null
        : mayExpiredSend(record);
    };
  }
}

/** Oldest first; a cluster is as old as its first utterance that may go. */
function unlabeledClusters(
  view: ConversationClusterView,
  state: GroupingState,
  maySend: (utteranceId: string) => boolean,
): UnlabeledCluster[] {
  const labeled = new Set(
    [...state.labelOfCluster.keys()].map(view.resolveCluster),
  );
  return view.plans
    .flatMap((plan): UnlabeledCluster[] => {
      if (
        plan.action !== "hold" ||
        plan.reason !== "below_threshold" ||
        labeled.has(plan.cluster_id)
      ) {
        return [];
      }
      const [representative] = view.clusters
        .get(plan.cluster_id)!
        .filter(maySend)
        .map((id) => view.candidates.get(id)!)
        .sort(byTimestamp)
        .filter(hasNoSensitiveText);
      return representative === undefined
        ? []
        : [
            {
              createdAt: Date.parse(representative.timestamp),
              id: plan.cluster_id,
              representative,
            },
          ];
    })
    .sort(
      (left, right) =>
        left.createdAt - right.createdAt || compareCodeUnits(left.id, right.id),
    );
}

function byTimestamp(left: UtteranceRecord, right: UtteranceRecord): number {
  return (
    Date.parse(left.timestamp) - Date.parse(right.timestamp) ||
    compareCodeUnits(left.utterance_id, right.utterance_id)
  );
}

/** One utterance the check refuses would fail the other clusters' job too. */
function hasNoSensitiveText(record: UtteranceRecord): boolean {
  try {
    assertNoSensitiveContent(record.text, "conversation_provider_payload");
    return true;
  } catch (error) {
    if (error instanceof SensitiveContentTransmissionError) return false;
    throw error;
  }
}

function representativeText({ representative }: UnlabeledCluster): string {
  return truncateMaskedText(representative.text, REPRESENTATIVE_MAX_CHARACTERS);
}

function countCharacters(texts: readonly string[]): number {
  return texts.reduce((sum, text) => sum + [...text].length, 0);
}

/**
 * The labels a labelling job offers for reuse: all of them, or those closest
 * to the clusters when they are too many or too long together. A label left
 * out is still compared with every new one afterwards.
 */
function listedLabels(
  labels: readonly GroupingLabel[],
  clusters: readonly UnlabeledCluster[],
): GroupingLabel[] {
  const texts = clusters.map(representativeText);
  const room = PROVIDER_MAX_CHARACTERS - countCharacters(texts);
  const fits =
    labels.length <= MAX_LISTED_LABELS &&
    countCharacters(labels.map((label) => label.text)) <= room;
  if (fits) return [...labels];
  const grams = texts.map(characterTrigrams);
  const ranked = labels
    .map((label) => {
      const own = characterTrigrams(label.text);
      return {
        label,
        score: Math.max(...grams.map((other) => jaccard(own, other))),
      };
    })
    // Stable: labels equally close stay oldest first.
    .sort((left, right) => right.score - left.score)
    .slice(0, MAX_LISTED_LABELS);
  const listed: GroupingLabel[] = [];
  let used = 0;
  for (const { label } of ranked) {
    used += countCharacters([label.text]);
    if (used > room) break;
    listed.push(label);
  }
  return listed;
}

/** Records for the labels of one job; equal labels get one ID. */
function labelRecords(
  jobId: string,
  labeled: readonly {
    readonly cluster: UnlabeledCluster;
    readonly label: string;
  }[],
  view: GroupingView,
): GroupingRecord[] {
  const groups = new Map<string, (typeof labeled)[number][]>();
  for (const entry of labeled) {
    const normalized = normalizeLabel(entry.label);
    groups.set(normalized, [...(groups.get(normalized) ?? []), entry]);
  }
  return [...groups].flatMap(([normalized, entries]) => {
    const equal = (label: GroupingLabel) => label.normalized === normalized;
    const reused = [...view.sendable.values()].find(equal);
    const label = reused ?? {
      id: `lbl_${randomBytes(16).toString("hex")}`,
      normalized,
      originUtteranceIds: entries.map(
        ({ cluster }) => cluster.representative.utterance_id,
      ),
      text: entries[0]!.label,
    };
    const records: GroupingRecord[] = entries.map(({ cluster }) => ({
      cluster_id: cluster.id,
      job_id: jobId,
      label: label.text,
      label_id: label.id,
      normalized_label: normalized,
      origin_utterance_ids: [...label.originUtteranceIds],
      type: "labeled",
      utterance_id: cluster.representative.utterance_id,
    }));
    if (reused !== undefined) return records;
    records.push({
      label_id: label.id,
      type: "label_pending",
      utterance_ids: [...label.originUtteranceIds],
    });
    // The same words written from an utterance that may no longer be sent:
    // the clusters belong together, but only the new label may be sent.
    const withheld = [...view.state.labels.values()].find(equal);
    if (withheld !== undefined) {
      records.push({
        alias_of: view.state.resolveLabel(withheld.id),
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
function aliasRecords(
  jobId: string,
  pairs: readonly (readonly [string, string])[],
  state: GroupingState,
): GroupingRecord[] {
  const order = [...state.labels.keys()];
  // A label without its text is one that was purged: older than any other.
  const age = (id: string) => order.indexOf(id);
  const added = new Map<string, string>();
  const resolve = (id: string): string => {
    const root = state.resolveLabel(id);
    const next = added.get(root);
    return next === undefined ? root : resolve(next);
  };
  return pairs.flatMap(([left, right]): GroupingRecord[] => {
    const roots = [resolve(left), resolve(right)] as const;
    if (roots[0] === roots[1]) return [];
    const [older, newer] =
      age(roots[0]) <= age(roots[1]) ? roots : ([roots[1], roots[0]] as const);
    added.set(newer, older);
    return [
      { alias_of: older, job_id: jobId, label_id: newer, type: "aliased" },
    ];
  });
}

/** Clusters whose labels are now the same, each merged into the oldest. */
function mergesByLabel({
  clusterView,
  state,
}: GroupingView): ClusterMergedRecord[] {
  const clustersOf = new Map<string, Set<string>>();
  for (const [clusterId, labelId] of state.labelOfCluster) {
    const cluster = clusterView.resolveCluster(clusterId);
    // Every member expired or purged: there is nothing to merge.
    if (!clusterView.clusters.has(cluster)) continue;
    const label = state.resolveLabel(labelId);
    clustersOf.set(label, (clustersOf.get(label) ?? new Set()).add(cluster));
  }
  const createdAt = (clusterId: string) =>
    Math.min(
      ...clusterView.clusters
        .get(clusterId)!
        .map((id) => Date.parse(clusterView.candidates.get(id)!.timestamp)),
    );
  return [...clustersOf].flatMap(([labelId, ids]): ClusterMergedRecord[] => {
    if (ids.size < 2) return [];
    const [oldest, ...merged] = [...ids]
      .map((id) => ({ createdAt: createdAt(id), id }))
      .sort(
        (left, right) =>
          left.createdAt - right.createdAt ||
          compareCodeUnits(left.id, right.id),
      );
    return [
      {
        cluster_id: oldest!.id,
        job_id: state.latestJobOfLabel.get(labelId)!,
        label_id: labelId,
        merged_cluster_ids: merged.map(({ id }) => id),
        type: "cluster_merged",
      },
    ];
  });
}

function sendableOnly(
  labelIds: readonly string[],
  view: GroupingView,
): GroupingLabel[] {
  return labelIds.flatMap((id) => view.sendable.get(id) ?? []);
}

/** Labels still to be compared that may be sent. */
function pendingLabels(view: GroupingView): string[] {
  return sendableOnly(
    [...view.state.openComparisons.flat(), ...view.state.uncomparedLabelIds],
    view,
  ).map((label) => label.id);
}

/** `other` is `null` when the labels are compared among themselves only. */
function comparisonKey(
  labels: readonly GroupingLabel[],
  other: string | null,
): string {
  return JSON.stringify([labels.map((label) => label.id), other]);
}
