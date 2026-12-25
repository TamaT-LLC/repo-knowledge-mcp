import { lstat } from "node:fs/promises";
import { compareCodeUnits } from "./canonical.js";
import type { CanonicalJsonlRecord } from "./canonical-jsonl.js";
import {
  assignEpisodes,
  clusteringCandidates,
  clusterResolver,
} from "./conversation-clustering.js";
import type { ConversationDistillationConfig } from "./conversation-config.js";
import {
  CONVERSATION_EVIDENCE_EVENTS_FILE,
  CONVERSATION_RECORD_TYPES,
  type ConversationEvidence,
} from "./conversation-evidence.js";
import {
  type ClusterPlan,
  type ExclusionReason,
  type HoldReason,
  type PlanContext,
  type PlanReason,
  planCluster,
} from "./conversation-job-planner.js";
import {
  CONVERSATION_DISTILL_JOB_TYPES,
  CONVERSATION_DISTILLATION_EVENTS_FILE,
  type ConversationDistillJob,
  conversationJobUniqueKey,
  createConversationDistillJobEventRecord,
  isUnfinished,
} from "./conversation-job-state.js";
import {
  ConversationStoreError,
  type ConversationKey,
} from "./conversation-key.js";
import type {
  ConversationDataRecord,
  UtteranceRecord,
} from "./conversation-records.js";
import type {
  ConversationCanonicalFollowUp,
  ConversationKeyState,
  ConversationPlanningArea,
  ConversationStore,
  ConversationWarning,
} from "./conversation-store.js";
import { reduceDomainRecords } from "./domain-projection.js";
import { GLOBAL_STORE_ID } from "./global-always-return.js";
import { GlobalStore, openStore, type StoreReference } from "./global-store.js";
import { createDomainId } from "./ids.js";
import {
  captureCanonicalStateReadOnly,
  readCanonicalJsonlReadOnly,
} from "./sqlite-projection.js";

/** Jobs created or retried per run unless `--limit` says otherwise. */
export const DEFAULT_CONVERSATION_JOB_LIMIT = 20;

export type ConversationStoreScope = "all" | "global" | "repository";

/** A store a conversation job can live in. */
export type ConversationJobStore = StoreReference;

/** The stores of one storage root; repository stores come from the registry. */
export interface ConversationJobStores {
  /** Every store that exists, global included when it does. */
  existing(): Promise<readonly ConversationJobStore[]>;
  /** Creates the global store if it is not there yet. */
  initializeGlobal(): Promise<ConversationJobStore>;
}

/** Settings that name repositories, resolved through the registry. */
export interface ConversationPolicies {
  /** True when `repoPolicies` refuses transmission for a name of the repository. */
  readonly isDenied: (repoId: string) => boolean;
  /** True when an `excludeProjects` name entry is a name of the repository. */
  readonly isExcluded: (repoId: string) => boolean;
  /** The repositories a current name or an alias names. */
  readonly repoIdsNamed: (nameWithOwner: string) => readonly string[];
}

export interface DistillConversationsRequest
  extends Pick<ConversationPolicies, "isDenied" | "isExcluded"> {
  readonly config: ConversationDistillationConfig;
  /** Jobs created and retried together; the rest wait for the next run. */
  readonly limit: number;
  /** Reports what would happen and writes nothing. */
  readonly plan: boolean;
  /** Only this repository's store (implies `scope: "repository"`). */
  readonly repoId?: string;
  readonly scope: ConversationStoreScope;
}

/** The clusters as they are now, and the plan of each. */
export interface ConversationClusterView {
  readonly candidates: ReadonlyMap<string, UtteranceRecord>;
  /** Every cluster's candidate members; merged clusters are one. */
  readonly clusters: ReadonlyMap<string, readonly string[]>;
  /** `null` when nothing was ever stored: there is no cluster either. */
  readonly context: PlanContext | null;
  readonly newEpisodes: number;
  readonly plans: readonly ClusterPlan[];
  /** The cluster an earlier cluster ID was merged into. */
  readonly resolveCluster: (clusterId: string) => string;
}

/** The settings that decide which utterances a plan may use. */
export type ClusterViewSettings = Pick<
  DistillConversationsRequest,
  "config" | "isDenied" | "isExcluded"
>;

export interface PlannedJobSummary {
  readonly action: "create" | "retry";
  readonly cluster_id: string;
  /** Assigned when the job is written; `null` in a plan. */
  readonly job_id: string | null;
  readonly members: number;
  readonly reason: PlanReason;
  readonly store_id: string;
}

export interface DistillConversationsReport {
  readonly clusters: number;
  /** Utterances left out of jobs, by reason, over all clusters. */
  readonly excluded: Readonly<Record<ExclusionReason, number>>;
  /** Clusters without a job this run, by reason. */
  readonly held: Readonly<Partial<Record<HoldReason, number>>>;
  readonly jobs: readonly PlannedJobSummary[];
  /** Jobs the limit or the scope deferred to another run. */
  readonly deferred: number;
  readonly new_episodes: number;
  readonly plan: boolean;
}

export interface ConversationJobCoordinatorOptions {
  readonly now?: () => Date;
  readonly nextEventId?: (timestamp: number) => string;
  readonly nextJobId?: (timestamp: number) => string;
  readonly nextTransactionId?: (timestamp: number) => string;
}

/** Registry repositories plus the global store, under one storage root. */
export function storageRootJobStores(
  storageRoot: string,
  repositories: () => Promise<
    readonly {
      readonly absolutePath: string;
      readonly repoId: string;
    }[]
  >,
): ConversationJobStores {
  const global = new GlobalStore(storageRoot);
  return {
    async existing() {
      const stores: ConversationJobStore[] = [];
      for (const repository of await repositories()) {
        if (await isDirectory(repository.absolutePath)) {
          stores.push({
            absolutePath: repository.absolutePath,
            kind: "repository",
            repoId: repository.repoId,
          });
        }
      }
      if (await global.exists()) stores.push(global.reference);
      return stores;
    },
    async initializeGlobal() {
      await global.initialize();
      return global.reference;
    },
  };
}

/**
 * A job names the key its members' path hashes were made with. Under another
 * key (one restored from a backup, say) no path condition matches them, so
 * an excluded project would be planned and sent. Every path has the hash of
 * the root among its own, which tells the key.
 */
function assertHashedWithKey(
  records: readonly ConversationDataRecord[],
  key: ConversationKey,
): void {
  const rootHmac = key.pathPrefixHmac("/");
  if (
    records.every(
      (record) =>
        record.type === "superseded" ||
        record.project.path_prefix_hmacs.length === 0 ||
        record.project.path_prefix_hmacs.includes(rootHmac),
    )
  ) {
    return;
  }
  throw new ConversationStoreError(
    "CONVERSATION_KEY_MISMATCH",
    "stored utterances were saved with another local.key; restore that key, or run repo-knowledge conversations reset-key (the only way out once two keys have saved utterances)",
  );
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * Creates conversation jobs (pipeline step 7) and ends them when purge or
 * reset-key removes their inputs. Lock order is always the conversation
 * `.lock`, then one store writer lock at a time (design: 同時実行).
 */
export class ConversationJobCoordinator
  implements ConversationCanonicalFollowUp
{
  readonly #now: () => Date;
  readonly #nextEventId: (timestamp: number) => string;
  readonly #nextJobId: (timestamp: number) => string;
  readonly #nextTransactionId: (timestamp: number) => string;
  readonly #stores: ConversationJobStores;

  constructor(
    stores: ConversationJobStores,
    options: ConversationJobCoordinatorOptions = {},
  ) {
    this.#stores = stores;
    this.#now = options.now ?? (() => new Date());
    this.#nextEventId =
      options.nextEventId ?? ((time) => createDomainId("event", time));
    this.#nextJobId =
      options.nextJobId ?? ((time) => createDomainId("job", time));
    this.#nextTransactionId =
      options.nextTransactionId ??
      ((time) => createDomainId("transaction", time));
  }

  /** Purge stage 5: fails unfinished jobs with a purged member. */
  async failJobsFor(utteranceIds: readonly string[]): Promise<void> {
    const ids = new Set(utteranceIds);
    await this.#abandon(
      (job) => job.member_utterance_ids.some((id) => ids.has(id)),
      "utterances_purged",
    );
  }

  /** Reset-key stage 3: fails unfinished jobs from an earlier key. */
  async failJobsNotFromKey(keyId: string): Promise<void> {
    await this.#abandon((job) => job.key_id !== keyId, "key_reset");
  }

  /**
   * Purge stage 4: withdraws active evidence citing a purged utterance. The
   * evidence is listed only once the store lock is held, so a submit cannot
   * add evidence for these utterances between listing and writing.
   */
  async withdrawEvidenceFor(utteranceIds: readonly string[]): Promise<void> {
    const ids = new Set(utteranceIds);
    await this.#withdraw(
      (evidence) => ids.has(evidence.utterance_id),
      (job) => job.member_utterance_ids.some((id) => ids.has(id)),
    );
  }

  /** Reset-key stage 3: withdraws active evidence keyed by another key. */
  async withdrawEvidenceNotFromKey(keyId: string): Promise<void> {
    await this.#withdraw(
      (evidence) => evidence.key_id !== keyId,
      // Evidence carries the key of the job that submitted it.
      (job) => job.key_id !== keyId,
    );
  }

  /**
   * `couldSubmit` names the jobs whose submit could still add evidence that
   * `matches`: an unfinished one among them keeps the store in the write.
   */
  async #withdraw(
    matches: (evidence: ConversationEvidence) => boolean,
    couldSubmit: (job: ConversationDistillJob) => boolean,
  ): Promise<void> {
    for (const store of await this.#stores.existing()) {
      // As in #abandon, the store is opened for writing only when, after
      // recovery under its lock, its own events show something to withdraw
      // or an unfinished job that could still submit some.
      const needed = await openStore(store).readRecovered(async () => {
        const domain = await readConversationDomain(store);
        return (
          domain.conversationEvidence.some(
            (evidence) => evidence.status === "active" && matches(evidence),
          ) ||
          domain.conversationJobs.some(
            (job) => isUnfinished(job) && couldSubmit(job),
          )
        );
      });
      if (!needed) continue;
      await openStore(store).runLockedMutation((snapshot) => {
        const time = this.#time(snapshot.domain.conversationJobs);
        const transactionId = this.#nextTransactionId(time.timestamp);
        const records = snapshot.domain.conversationEvidence
          .filter(
            (evidence) => evidence.status === "active" && matches(evidence),
          )
          .map(
            (evidence): CanonicalJsonlRecord => ({
              payload: { ...evidence, status: "withdrawn" },
              record_id: this.#nextEventId(time.timestamp),
              record_type: CONVERSATION_RECORD_TYPES.evidenceWithdrawn,
              recorded_at: time.recordedAt,
              schema_version: 1,
              transaction_id: transactionId,
            }),
          );
        return {
          transaction:
            records.length === 0
              ? null
              : {
                  appendRecords: records.map((record) => ({
                    record,
                    targetPath: CONVERSATION_EVIDENCE_EVENTS_FILE,
                  })),
                  createdAt: time.recordedAt,
                  fileWrites: [],
                  transactionId,
                },
          value: undefined,
        };
      });
    }
  }

  async #abandon(
    matches: (job: ConversationDistillJob) => boolean,
    reason: "key_reset" | "utterances_purged",
  ): Promise<void> {
    for (const store of await this.#stores.existing()) {
      // The decision is made under the store lock after recovery, from the
      // jobs' own events file: refreshing the projection would parse every
      // knowledge document, so a broken rule in an unrelated repository
      // would stop purge and reset-key. Jobs are created only under the
      // conversation lock the caller holds, and recovery left no
      // transaction for another reader to apply, so none appears between
      // this read and the write.
      const needed = await openStore(store).readRecovered(async () =>
        (await readConversationJobs(store)).some(
          (job) => isUnfinished(job) && matches(job),
        ),
      );
      if (!needed) continue;
      await openStore(store).runLockedMutation((snapshot) => {
        const records: CanonicalJsonlRecord[] = [];
        const time = this.#time(snapshot.domain.conversationJobs);
        const transactionId = this.#nextTransactionId(time.timestamp);
        for (const job of snapshot.domain.conversationJobs) {
          if (!isUnfinished(job) || !matches(job)) continue;
          records.push(
            this.#record(time, transactionId, "abandoned", {
              job_id: job.job_id,
              lease_generation: job.lease_generation,
              reason,
            }),
          );
        }
        return {
          transaction: transaction(time.recordedAt, transactionId, records),
          value: undefined,
        };
      });
    }
  }

  /**
   * `distill-conversations`: assigns new episodes, plans each cluster, and
   * creates or retries jobs, up to the limit. With `plan`, nothing is
   * written: episodes are assigned in memory only.
   */
  async distill(
    conversations: ConversationStore,
    request: DistillConversationsRequest,
  ): Promise<DistillConversationsReport> {
    const read = { plan: request.plan, settings: async () => request };
    return this.withClusterView(conversations, read, async (view) => {
      const { report, selected } = summarize(view, request);
      if (request.plan) return report;
      return {
        ...report,
        jobs: await this.#write(selected, view.resolveCluster),
      };
    });
  }

  /**
   * Hands over the current clusters, new episodes included, under `.lock`.
   * With `plan`, nothing is locked and the area's writes do nothing.
   * `settings` are read under the lock: they can change during the wait.
   */
  async withClusterView<T, TSettings extends ClusterViewSettings>(
    conversations: ConversationStore,
    {
      plan,
      settings: readSettings,
    }: {
      readonly plan: boolean;
      readonly settings: () => Promise<TSettings>;
    },
    work: (
      view: ConversationClusterView,
      area: ConversationPlanningArea,
      settings: TSettings,
    ) => Promise<T>,
  ): Promise<T> {
    const withArea = async (area: ConversationPlanningArea): Promise<T> => {
      const settings = await readSettings();
      return work(
        await this.#clusterView(area, plan, settings),
        area,
        settings,
      );
    };
    return plan
      ? withArea(await conversations.readOnlyPlanningArea())
      : conversations.withJobPlanningLock(withArea);
  }

  async #clusterView(
    area: ConversationPlanningArea,
    plan: boolean,
    settings: ClusterViewSettings,
  ): Promise<ConversationClusterView> {
    const key = await area.key();
    const records = key === null ? [] : await area.readRecords();
    if (key !== null) assertHashedWithKey(records, key);
    const candidates = clusteringCandidates(records);
    const stored = await area.readEpisodes();
    const { clusters, newEpisodes } = assignEpisodes(candidates, stored);
    // A no-op in the read-only area of --plan.
    await area.appendEpisodes(newEpisodes);
    const resolveCluster = clusterResolver(stored);
    const view = {
      candidates,
      clusters,
      newEpisodes: newEpisodes.length,
      resolveCluster,
    };
    if (key === null) return { ...view, context: null, plans: [] };

    const stores = await this.#stores.existing();
    // A real run recovers each store first, as its writes will, so a job
    // log left mid-append does not stop the plan; --plan only reads.
    const read = plan
      ? readConversationJobs
      : (store: ConversationJobStore) =>
          openStore(store).readRecovered(() => readConversationJobs(store));
    const jobs = (await Promise.all(stores.map(read))).flat();
    const registered = new Set(
      stores
        .filter((store) => store.kind === "repository")
        .map((store) => store.repoId),
    );
    const context: PlanContext = {
      config: settings.config,
      isDenied: settings.isDenied,
      isExcluded: settings.isExcluded,
      isRegistered: (repoId) => registered.has(repoId),
      jobs: underMergedClusters(jobs, resolveCluster),
      key,
    };
    return {
      ...view,
      context,
      plans: [...clusters].map(([clusterId, ids]) =>
        planCluster(
          clusterId,
          ids.map((id) => candidates.get(id)!),
          context,
        ),
      ),
    };
  }

  /**
   * Writes the selected plans, one store writer lock at a time. Each store
   * is checked again under its lock, so a job another process wrote since
   * the plan was read is not duplicated.
   */
  async #write(
    selected: readonly SelectedPlan[],
    resolveCluster: ConversationClusterView["resolveCluster"],
  ): Promise<PlannedJobSummary[]> {
    const stores = await this.#stores.existing();
    const byStore = new Map<string, SelectedPlan[]>();
    for (const plan of selected) {
      const list = byStore.get(plan.summary.store_id) ?? [];
      list.push(plan);
      byStore.set(plan.summary.store_id, list);
    }
    const written: PlannedJobSummary[] = [];
    for (const [storeId, plans] of [...byStore].sort(([left], [right]) =>
      compareCodeUnits(left, right),
    )) {
      const store =
        stores.find((candidate) => candidate.repoId === storeId) ??
        // Only the global store can be missing: a job's repository store is
        // one of the existing stores by construction.
        (await this.#stores.initializeGlobal());
      written.push(
        ...(await openStore(store).runLockedMutation((snapshot) =>
          this.#writePlans(
            underMergedClusters(
              snapshot.domain.conversationJobs,
              resolveCluster,
            ),
            plans,
          ),
        )),
      );
    }
    return written;
  }

  #writePlans(
    existing: readonly ConversationDistillJob[],
    plans: readonly SelectedPlan[],
  ) {
    const time = this.#time(existing);
    const transactionId = this.#nextTransactionId(time.timestamp);
    const records: CanonicalJsonlRecord[] = [];
    const value: PlannedJobSummary[] = [];
    const keys = new Set(existing.map(conversationJobUniqueKey));
    for (const { plan, summary } of plans) {
      if (plan.action === "retry") {
        const current = existing.find((job) => job.job_id === plan.job.job_id);
        // Retried meanwhile, or no longer failed: nothing to do.
        if (current?.state !== "failed") continue;
        records.push(
          this.#record(time, transactionId, "redistillRequested", {
            distillation_key: current.distillation_key,
            job_id: current.job_id,
            lease_generation: current.lease_generation,
          }),
        );
        value.push(summary);
        continue;
      }
      const busy = existing.some(
        (job) => job.cluster_id === plan.job.cluster_id && isUnfinished(job),
      );
      const uniqueKey = conversationJobUniqueKey(plan.job);
      if (busy || keys.has(uniqueKey)) continue;
      keys.add(uniqueKey);
      const jobId = this.#nextJobId(time.timestamp);
      records.push(
        this.#record(time, transactionId, "created", {
          ...plan.job,
          job_id: jobId,
        }),
      );
      value.push({ ...summary, job_id: jobId });
    }
    return {
      transaction: transaction(time.recordedAt, transactionId, records),
      value,
    };
  }

  /** Never before the last update of a job in the store. */
  #time(jobs: readonly ConversationDistillJob[]) {
    // A loop, not Math.max(...): a store can hold more jobs than arguments.
    let timestamp = this.#now().getTime();
    for (const job of jobs) {
      timestamp = Math.max(timestamp, Date.parse(job.updated_at));
    }
    return { recordedAt: new Date(timestamp).toISOString(), timestamp };
  }

  #record(
    time: { readonly recordedAt: string; readonly timestamp: number },
    transactionId: string,
    type: keyof typeof CONVERSATION_DISTILL_JOB_TYPES,
    payload: unknown,
  ): CanonicalJsonlRecord {
    return createConversationDistillJobEventRecord({
      eventId: this.#nextEventId(time.timestamp),
      payload,
      recordedAt: time.recordedAt,
      transactionId,
      type: CONVERSATION_DISTILL_JOB_TYPES[type],
    });
  }
}

/** A plan to write, with the summary the report shows for it. */
interface SelectedPlan {
  readonly plan: Exclude<ClusterPlan, { readonly action: "hold" }>;
  readonly summary: PlannedJobSummary;
}

/** Jobs keep the cluster ID they were made with; a merge moves the cluster. */
function underMergedClusters(
  jobs: readonly ConversationDistillJob[],
  resolveCluster: ConversationClusterView["resolveCluster"],
): ConversationDistillJob[] {
  return jobs.map((job) => ({
    ...job,
    cluster_id: resolveCluster(job.cluster_id),
  }));
}

function summarize(
  view: ConversationClusterView,
  request: DistillConversationsRequest,
): {
  readonly report: DistillConversationsReport;
  readonly selected: readonly SelectedPlan[];
} {
  const excluded: Record<ExclusionReason, number> = {
    excluded_project: 0,
    repository_policy_denied: 0,
    unregistered: 0,
    unresolved: 0,
  };
  const held: Partial<Record<HoldReason, number>> = {};
  const selected: SelectedPlan[] = [];
  let deferred = 0;
  for (const plan of view.plans) {
    for (const [reason, count] of Object.entries(plan.excluded)) {
      excluded[reason as ExclusionReason] += count;
    }
    if (plan.action === "hold") {
      held[plan.reason] = (held[plan.reason] ?? 0) + 1;
      continue;
    }
    const storeId = plan.job.store_id;
    if (!inConversationJobScope(storeId, request)) {
      deferred += 1;
      continue;
    }
    if (selected.length >= request.limit) {
      deferred += 1;
      continue;
    }
    selected.push({
      plan,
      summary: {
        action: plan.action,
        cluster_id: plan.job.cluster_id,
        job_id: plan.action === "retry" ? plan.job.job_id : null,
        members: plan.job.member_utterance_ids.length,
        reason: plan.reason,
        store_id: storeId,
      },
    });
  }
  return {
    report: {
      clusters: view.clusters.size,
      deferred,
      excluded,
      held,
      jobs: selected.map((plan) => plan.summary),
      new_episodes: view.newEpisodes,
      plan: request.plan,
    },
    selected,
  };
}

/** True when the run may create, or send, jobs of this store. */
export function inConversationJobScope(
  storeId: string,
  request: Pick<DistillConversationsRequest, "repoId" | "scope">,
): boolean {
  if (request.repoId !== undefined) return storeId === request.repoId;
  if (request.scope === "global") return storeId === GLOBAL_STORE_ID;
  if (request.scope === "repository") return storeId !== GLOBAL_STORE_ID;
  return true;
}

function transaction(
  createdAt: string,
  transactionId: string,
  records: readonly CanonicalJsonlRecord[],
) {
  return records.length === 0
    ? null
    : {
        appendRecords: records.map((record) => ({
          record,
          targetPath: CONVERSATION_DISTILLATION_EVENTS_FILE,
        })),
        createdAt,
        fileWrites: [],
        transactionId,
      };
}

async function readDomainReadOnly(
  store: Pick<ConversationJobStore, "absolutePath">,
) {
  const capture = await captureCanonicalStateReadOnly(store.absolutePath);
  return reduceDomainRecords(capture.records.map((entry) => entry.record));
}

/**
 * Reads a store's conversation jobs without writing to it, from their own
 * events file only: a damaged knowledge document or other log of the store
 * does not hide them.
 */
export async function readConversationJobs(
  store: Pick<ConversationJobStore, "absolutePath">,
): Promise<readonly ConversationDistillJob[]> {
  return reduceDomainRecords(
    await readCanonicalJsonlReadOnly(
      store.absolutePath,
      CONVERSATION_DISTILLATION_EVENTS_FILE,
    ),
  ).conversationJobs;
}

/** Conversation jobs and evidence, from their own events files only. */
async function readConversationDomain(
  store: Pick<ConversationJobStore, "absolutePath">,
) {
  const records = [];
  for (const file of [
    CONVERSATION_DISTILLATION_EVENTS_FILE,
    CONVERSATION_EVIDENCE_EVENTS_FILE,
  ]) {
    records.push(
      ...(await readCanonicalJsonlReadOnly(store.absolutePath, file)),
    );
  }
  return reduceDomainRecords(records);
}

/**
 * Warns when active conversation evidence exists without a key, or was
 * written under another key (design: 鍵の世代). Reads stores without
 * writing; an unusable key is already its own warning.
 */
export async function conversationEvidenceKeyWarnings(
  stores: Pick<ConversationJobStores, "existing">,
  key: ConversationKeyState,
): Promise<ConversationWarning[]> {
  if (key.state === "unusable") return [];
  let active = 0;
  let otherKey = 0;
  let unreadable = 0;
  for (const store of await stores.existing()) {
    // One unreadable store must not hide what the others hold.
    let domain: Awaited<ReturnType<typeof readDomainReadOnly>>;
    try {
      domain = await readDomainReadOnly(store);
    } catch {
      unreadable += 1;
      continue;
    }
    for (const evidence of domain.conversationEvidence) {
      if (evidence.status !== "active") continue;
      active += 1;
      if (evidence.key_id !== key.key_id) otherKey += 1;
    }
  }
  const unchecked: ConversationWarning[] =
    unreadable === 0
      ? []
      : [
          {
            code: "CONVERSATION_EVIDENCE_UNCHECKED",
            message: `${String(unreadable)} store(s) could not be read; their conversation evidence was not checked against the conversation key.`,
            remedy: "repo-knowledge doctor",
          },
        ];
  if (active === 0) return unchecked;
  const remedy = "repo-knowledge conversations reset-key";
  if (key.state === "missing") {
    return [
      ...unchecked,
      {
        code: "CONVERSATION_EVIDENCE_KEY_MISSING",
        message: `${String(active)} active conversation evidence record(s) exist but the conversation key is missing.`,
        remedy,
      },
    ];
  }
  return otherKey === 0
    ? unchecked
    : [
        ...unchecked,
        {
          code: "CONVERSATION_EVIDENCE_KEY_MISMATCH",
          message: `${String(otherKey)} active conversation evidence record(s) were written under a different conversation key.`,
          remedy,
        },
      ];
}
