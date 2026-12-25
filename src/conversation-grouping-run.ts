import { compareCodeUnits } from "./canonical.js";
import {
  characterTrigrams,
  type ClusterMergedRecord,
  jaccard,
} from "./conversation-clustering.js";
import type { LoadedConversationConfig } from "./conversation-config.js";
import { PROVIDER_MAX_CHARACTERS } from "./conversation-distillation-prompt.js";
import {
  LABEL_COMPARISON_CHUNK_SIZE,
  labelComparisonRequest,
  labelingRequest,
  MAX_LABELING_CLUSTERS,
  MAX_LISTED_LABELS,
  MAX_PENDING_LABELS,
  parseLabelComparisonOutput,
  parseLabelingOutput,
  REPRESENTATIVE_MAX_CHARACTERS,
  samePairs,
  usableLabels,
} from "./conversation-grouping-prompt.js";
import {
  aliasRecords,
  type GroupingLabel,
  type GroupingState,
  type LabeledCluster,
  labelRecords,
  readGroupingState,
} from "./conversation-grouping-state.js";
import type {
  ConversationClusterView,
  ConversationJobCoordinator,
  ConversationPolicies,
  DistillConversationsRequest,
} from "./conversation-job-coordinator.js";
import { exclusionReason } from "./conversation-job-planner.js";
import { ConversationStoreError } from "./conversation-key.js";
import { ConversationProviderOutputError } from "./conversation-provider-prompt.js";
import {
  ConversationContentWithheldError,
  isUnusableAnswer,
  type ConversationProviderSession,
} from "./conversation-provider-session.js";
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

/** Unlabeled clusters that start a labeling job on their own. */
const TRIGGER_CLUSTERS = 10;
/** Age (inclusive) of the oldest unlabeled cluster that starts one. */
const TRIGGER_AGE_MS = 7 * 24 * 60 * 60 * 1_000;

/** Why unlabeled clusters are labeled in this run (design: 起動の条件). */
export type GroupingTrigger = "age" | "carried_over" | "count" | "requested";

export interface ConversationGroupingReport {
  /** Requests answered with something unusable, or not answered. */
  readonly failed_jobs: number;
  readonly labeled_clusters: number;
  /** Clusters merged into an older one. */
  readonly merged_clusters: number;
  /** New labels not yet compared with every other label. */
  readonly pending_labels: number;
  /** What started labeling, or `null` when no condition held. */
  readonly trigger: GroupingTrigger | null;
  /** Clusters below their threshold without a label. */
  readonly unlabeled_clusters: number;
}

export interface ConversationGroupingRunOptions {
  readonly conversations: ConversationStore;
  readonly coordinator: ConversationJobCoordinator;
  readonly loadConfig: () => Promise<LoadedConversationConfig>;
  readonly now: () => Date;
  readonly policies: () => Promise<ConversationPolicies>;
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
  /** Whether an utterance, or a label written from it, may be sent now. */
  readonly maySend: (utteranceId: string) => boolean;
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
  /** A condition that held once holds until every cluster is labeled. */
  #trigger: GroupingTrigger | null = null;
  /** A request failed without an answer: grouping sends no more. */
  #requestFailed = false;
  #failedJobs = 0;
  #labeled = 0;
  #merged = 0;
  #newEpisodes = 0;

  constructor(options: ConversationGroupingRunOptions) {
    this.#options = options;
  }

  /** Clusters merged so far: what tells the caller to plan again. */
  get mergedClusters(): number {
    return this.#merged;
  }

  /** Episodes this run stored: a plan made after it finds them assigned. */
  get newEpisodes(): number {
    return this.#newEpisodes;
  }

  /** Sends up to `limit` jobs; returns how many were sent. */
  async run(limit: number): Promise<number> {
    let sent = 0;
    // One step past the limit merges what the last answer tied together.
    for (;;) {
      const job = await this.#next(sent < limit && !this.#requestFailed);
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
        const job =
          (await this.#nextLabeling(view, area)) ??
          (await this.#nextComparison(view, area));
        if (job !== null) {
          await area.recordTransmission(
            "provider",
            countCharacters(contentOf(job)),
          );
        }
        return job;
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
    const { listed, utterances } = labelingTexts(job);
    const answer = await this.#ask(
      job,
      labelingRequest(utterances, listed),
      parseLabelingOutput,
    );
    const labels = usableLabels(answer.output, job.clusters.length);
    await this.#withView(async (view, area) => {
      // Reset meanwhile: these clusters are gone with the rest.
      if (!view.state.sentJobIds.has(job.jobId)) return;
      // An answer may repeat any text the request held, and a label is kept
      // as written from its own cluster's utterance alone. When some of the
      // text was purged or denied meanwhile, nothing of the answer is kept.
      const usable =
        job.clusters.every(({ representative }) =>
          view.clusterView.candidates.has(representative.utterance_id),
        ) && contentMayBeSent(job, view);
      const labeled: LabeledCluster[] = [];
      const failed: string[] = [];
      for (const [index, cluster] of job.clusters.entries()) {
        const label = usable ? labels[index] : undefined;
        if (label === undefined) failed.push(cluster.id);
        else {
          labeled.push({
            clusterId: cluster.id,
            label,
            utteranceId: cluster.representative.utterance_id,
          });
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
    const answer = await this.#ask(
      job,
      labelComparisonRequest(job.labels, job.others),
      parseLabelComparisonOutput,
    );
    await this.#withView(async (view, area) => {
      // One of them was purged, or all were reset, meanwhile: the answer
      // could tie the others together through it. They are compared again.
      if (
        ![...job.labels, ...job.others].every(({ id }) =>
          view.state.labels.has(id),
        )
      ) {
        this.#failedJobs += 1;
        return;
      }
      const succeeded = answer.output !== undefined;
      const pairs = samePairs(answer.output, job.labels, job.others);
      await area.appendGroupingRecords([
        ...aliasRecords(job.jobId, pairs, view.state),
        {
          completed: succeeded && job.completes,
          job_id: job.jobId,
          label_ids: job.labels.map((label) => label.id),
          other_label_ids: job.others.map((label) => label.id),
          outcome: succeeded ? "succeeded" : "failed",
          type: "label_compared",
        },
      ]);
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
   * One request. An answer nobody can use only fails this job. A request
   * without an answer (a timeout, an outage) also ends grouping, but not the
   * run: ready jobs are still tried. Anything else is returned to be thrown
   * once the job is recorded as failed.
   */
  async #ask<T>(
    job: ComparisonJob | LabelingJob,
    request: Parameters<ConversationProviderSession["send"]>[0],
    parse: (outputText: string) => T,
  ): Promise<{ readonly output?: T; readonly stop?: unknown }> {
    try {
      const response = await this.#options.session.send(request, () =>
        this.#mayStillSend(job),
      );
      return { output: parse(response.outputText) };
    } catch (error) {
      if (
        error instanceof LlmProviderError &&
        error.code === "PROVIDER_REQUEST_FAILED"
      ) {
        this.#requestFailed = true;
        return {};
      }
      return error instanceof ConversationProviderOutputError ||
        error instanceof ConversationContentWithheldError ||
        error instanceof SensitiveContentTransmissionError ||
        (error instanceof LlmProviderError && isUnusableAnswer(error))
        ? {}
        : { stop: error };
    }
  }

  /** Asked right before the request, so without waiting for a lock. */
  async #mayStillSend(job: ComparisonJob | LabelingJob): Promise<boolean> {
    try {
      return await this.#withView(async (view) => contentMayBeSent(job, view), {
        plan: true,
      });
    } catch (error) {
      // A purge or a key reset is under way: what it removes is not known.
      if (error instanceof ConversationStoreError) return false;
      throw error;
    }
  }

  async #withView<T>(
    work: (view: GroupingView, area: ConversationPlanningArea) => Promise<T>,
    /** With `plan`, waits for no lock and writes nothing. */
    { plan } = { plan: this.#options.request.plan },
  ): Promise<T> {
    const { conversations, coordinator, loadConfig, policies } = this.#options;
    return coordinator.withClusterView(
      conversations,
      {
        plan,
        // Read again for each job: a repository denied during the run is
        // left out of the next request.
        settings: async () => ({
          ...(await policies()),
          config: (await loadConfig()).config,
        }),
      },
      async (clusterView, area, { repoIdsNamed }) => {
        if (!plan) this.#newEpisodes += clusterView.newEpisodes;
        const state = readGroupingState(await area.readGroupingRecords());
        const maySend = await this.#sendableUtterances(
          clusterView,
          area,
          repoIdsNamed,
        );
        const sendable = new Map(
          [...state.labels].filter(([, label]) =>
            label.originUtteranceIds.every(maySend),
          ),
        );
        const unlabeled = unlabeledClusters(clusterView, state, maySend);
        this.#trigger ??= this.#triggerOf(unlabeled, clusterView, state);
        const trigger = unlabeled.length === 0 ? null : this.#trigger;
        return work(
          { clusterView, maySend, sendable, state, trigger, unlabeled },
          area,
        );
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
    repoIdsNamed: ConversationPolicies["repoIdsNamed"],
  ): Promise<(utteranceId: string) => boolean> {
    if (context === null) return () => false;
    const { conversations } = this.#options;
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

function labelingTexts(job: LabelingJob) {
  return {
    listed: job.listed.map(({ text }) => text),
    utterances: job.clusters.map(representativeText),
  };
}

/** The conversation content a job sends: utterances, and labels from them. */
function contentOf(job: ComparisonJob | LabelingJob): readonly string[] {
  return job.kind === "labeling"
    ? Object.values(labelingTexts(job)).flat()
    : [...job.labels, ...job.others].map(({ text }) => text);
}

/** Whether everything {@link contentOf} the job may be sent now. */
function contentMayBeSent(
  job: ComparisonJob | LabelingJob,
  { maySend, sendable }: GroupingView,
): boolean {
  const labels =
    job.kind === "labeling" ? job.listed : [...job.labels, ...job.others];
  return (
    labels.every((label) => sendable.has(label.id)) &&
    (job.kind === "comparison" ||
      job.clusters.every(({ representative }) =>
        maySend(representative.utterance_id),
      ))
  );
}

function countCharacters(texts: readonly string[]): number {
  return texts.reduce((sum, text) => sum + [...text].length, 0);
}

/**
 * The labels a labeling job offers for reuse: all of them, or those closest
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
