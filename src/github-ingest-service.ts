import type { CanonicalJsonlRecord } from "./canonical-jsonl.js";
import {
  CanonicalTransactionStore,
  type CanonicalAppendRecordRequest,
  type CanonicalLockedMutation,
} from "./canonical-transaction-store.js";
import {
  ObservationIdSchema,
  PullRequestSnapshotSchema,
  ThreadRemovedObservationSchema,
  type PullRequestSnapshot,
  type ThreadRemovedObservation,
  type TrustConfig,
} from "./domain-schemas.js";
import {
  DISTILLATION_JOB_CREATED,
  DISTILLATION_JOB_OBSOLETED,
  createDistillationJobEventRecord,
} from "./distill-job-state.js";
import { DISTILL_JOB_EVENT_PATH } from "./distill-job-coordinator.js";
import {
  type CompleteGitHubPullRequestSnapshot,
  type FetchGitHubPullRequestRequest,
} from "./github-pull-request-client.js";
import {
  planIngest,
  type IngestJobChange,
  type IngestPlan,
  type IngestThreadChanges,
  type RemovedThread,
} from "./github-ingest-plan.js";
import {
  normalizeGitHubPullRequestSnapshot,
  type NormalizedGitHubPullRequestSnapshot,
  type UnknownBotWarning,
} from "./github-snapshot-normalizer.js";
import { createDomainId } from "./ids.js";
import type {
  RepositoryResolution,
  RepositoryResolutionInput,
} from "./repository-resolver.js";

export const RAW_PULL_REQUEST_PATH = "raw/pull_requests.jsonl";
export const RAW_THREAD_OBSERVATION_PATH = "raw/thread_observations.jsonl";
export const RAW_COMMENT_PATH = "raw/comments.jsonl";
export const RAW_PULL_REQUEST_SNAPSHOT_PATH =
  "raw/pull_request_snapshots.jsonl";
export const PULL_REQUEST_SNAPSHOT_RECORD_TYPE = "PullRequestSnapshot";
export const THREAD_REMOVED_RECORD_TYPE = "ThreadRemoved";

export interface IngestPullRequestRequest {
  readonly pr_number: number;
  readonly repo?: string;
  readonly workspace_path?: string;
}

export interface IngestPullRequestSummary {
  readonly changed_threads: number;
  readonly distilled: number;
  readonly jobs_created: number;
  readonly new_threads: number;
  readonly pending: number;
  readonly unchanged: number;
}

export interface IngestPullRequestResult extends IngestPullRequestSummary {
  readonly repo_id: string;
  readonly snapshot_id: string;
  readonly warnings: readonly UnknownBotWarning[];
}

export interface CompleteSnapshotFetcher {
  fetchCompleteSnapshot(
    request: FetchGitHubPullRequestRequest,
  ): Promise<CompleteGitHubPullRequestSnapshot>;
}

export interface IngestRepositoryResolver {
  resolve(input?: RepositoryResolutionInput): Promise<RepositoryResolution>;
}

export interface GitHubIngestServiceOptions {
  readonly nextEventId?: () => string;
  readonly nextJobId?: () => string;
  readonly nextObservationId?: () => string;
  readonly nextTransactionId?: () => string;
  readonly outputSchemaDigest: string;
  readonly promptDigest: string;
  readonly repositoryContext: unknown;
  readonly repositoryResolver: IngestRepositoryResolver;
  readonly snapshotClient: CompleteSnapshotFetcher;
  readonly storeFactory?: (repositoryRoot: string) => CanonicalTransactionStore;
  readonly trust: TrustConfig;
}

export type GitHubIngestErrorCode =
  | "REPOSITORY_SNAPSHOT_MISMATCH"
  | "STALE_SNAPSHOT";

export class GitHubIngestError extends Error {
  constructor(
    readonly code: GitHubIngestErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "GitHubIngestError";
  }
}

/**
 * Fetches and normalizes a complete PR outside the writer lock, then commits
 * every raw observation, snapshot, removal, and new job in one transaction.
 */
export class GitHubIngestService {
  private readonly nextEventId: () => string;
  private readonly nextJobId: () => string;
  private readonly nextObservationId: () => string;
  private readonly nextTransactionId: () => string;
  private readonly options: GitHubIngestServiceOptions;
  private readonly storeFactory: (
    repositoryRoot: string,
  ) => CanonicalTransactionStore;

  constructor(options: GitHubIngestServiceOptions) {
    this.options = options;
    this.nextEventId = options.nextEventId ?? (() => createDomainId("event"));
    this.nextJobId = options.nextJobId ?? (() => createDomainId("job"));
    this.nextObservationId =
      options.nextObservationId ?? (() => createDomainId("observation"));
    this.nextTransactionId =
      options.nextTransactionId ?? (() => createDomainId("transaction"));
    this.storeFactory =
      options.storeFactory ??
      ((repositoryRoot) => new CanonicalTransactionStore(repositoryRoot));
  }

  /**
   * Resolves a repository name to its stable node ID through this service's
   * own resolver, without fetching or mutating anything. Sync uses this to
   * verify the ingester's binding before the first mutation.
   */
  async resolveRepoId(repo: string): Promise<string> {
    const repository = await this.options.repositoryResolver.resolve({ repo });
    return repository.repoId;
  }

  async ingest(
    request: IngestPullRequestRequest,
  ): Promise<IngestPullRequestResult> {
    if (!Number.isSafeInteger(request.pr_number) || request.pr_number < 1) {
      throw new TypeError("pr_number must be a positive safe integer");
    }
    const repository = await this.options.repositoryResolver.resolve({
      ...(request.repo === undefined ? {} : { repo: request.repo }),
      ...(request.workspace_path === undefined
        ? {}
        : { workspacePath: request.workspace_path }),
    });
    const complete = await this.options.snapshotClient.fetchCompleteSnapshot({
      prNumber: request.pr_number,
      repo: repository.currentName,
    });
    assertResolvedSnapshot(repository, complete, request.pr_number);

    const transactionId = this.nextTransactionId();
    const observationIds = uniqueObservationIdAllocator(this.nextObservationId);
    const normalized = normalizeGitHubPullRequestSnapshot(
      {
        outputSchemaDigest: this.options.outputSchemaDigest,
        promptDigest: this.options.promptDigest,
        repositoryContext: this.options.repositoryContext,
        snapshot: complete,
        transactionId,
        trust: this.options.trust,
      },
      { nextObservationId: observationIds.next },
    );
    const store = this.storeFactory(repository.absolutePath);

    return store.runLockedMutation((snapshot) =>
      this.ingestMutation(
        planIngest(snapshot, normalized),
        normalized,
        transactionId,
        observationIds.next,
      ),
    );
  }

  /** Turns the plan into the records to commit and the result to report. */
  private ingestMutation(
    plan: IngestPlan,
    normalized: NormalizedGitHubPullRequestSnapshot,
    transactionId: string,
    nextObservationId: () => string,
  ): CanonicalLockedMutation<IngestPullRequestResult> {
    const { snapshot } = normalized;
    switch (plan.kind) {
      case "stale":
        throw new GitHubIngestError(
          "STALE_SNAPSHOT",
          `snapshot ${snapshot.snapshot_id} predates ${plan.previousSnapshotId}`,
        );
      case "unchanged":
        return {
          transaction: null,
          value: ingestResult(
            normalized,
            plan.snapshotId,
            plan.threadChanges,
            0,
          ),
        };
      case "changed": {
        const jobEvents = plan.jobChanges.map((change) =>
          this.jobEventRecord(change, snapshot.observed_at, transactionId),
        );
        const removedRecords = plan.removedThreads.map((removed) =>
          threadRemovedRecord(
            snapshot,
            removed,
            nextObservationId(),
            transactionId,
          ),
        );
        return {
          transaction: {
            appendRecords: ingestAppendRecords(
              normalized,
              removedRecords,
              jobEvents,
              transactionId,
            ),
            createdAt: latestRecordedAt(snapshot.observed_at, jobEvents),
            fileWrites: [],
            transactionId,
          },
          value: ingestResult(
            normalized,
            snapshot.snapshot_id,
            plan.threadChanges,
            plan.jobChanges.filter((change) => change.kind === "created")
              .length,
          ),
        };
      }
    }
  }

  /** Issues IDs in event order; a created job takes its job ID first. */
  private jobEventRecord(
    change: IngestJobChange,
    observedAt: string,
    transactionId: string,
  ): CanonicalJsonlRecord {
    if (change.kind === "created") {
      const payload = { ...change.job, job_id: this.nextJobId() };
      return createDistillationJobEventRecord({
        eventId: this.nextEventId(),
        payload,
        recordedAt: observedAt,
        transactionId,
        type: DISTILLATION_JOB_CREATED,
      });
    }
    return createDistillationJobEventRecord({
      eventId: this.nextEventId(),
      payload: change.payload,
      recordedAt: latestIso(observedAt, change.jobUpdatedAt),
      transactionId,
      type: DISTILLATION_JOB_OBSOLETED,
    });
  }
}

function ingestResult(
  normalized: NormalizedGitHubPullRequestSnapshot,
  snapshotId: string,
  threadChanges: IngestThreadChanges,
  jobsCreated: number,
): IngestPullRequestResult {
  return {
    changed_threads: threadChanges.changed,
    distilled: 0,
    jobs_created: jobsCreated,
    new_threads: threadChanges.new,
    pending: jobsCreated,
    repo_id: normalized.snapshot.repo_id,
    snapshot_id: snapshotId,
    unchanged: threadChanges.unchanged,
    warnings: normalized.warnings,
  };
}

function latestIso(first: string, second: string): string {
  return Date.parse(first) >= Date.parse(second) ? first : second;
}

function latestRecordedAt(
  fallback: string,
  records: readonly CanonicalJsonlRecord[],
): string {
  return records.reduce(
    (latest, record) => latestIso(latest, record.recorded_at),
    fallback,
  );
}

function ingestAppendRecords(
  normalized: NormalizedGitHubPullRequestSnapshot,
  removedRecords: readonly CanonicalJsonlRecord<ThreadRemovedObservation>[],
  jobEvents: readonly CanonicalJsonlRecord[],
  transactionId: string,
): CanonicalAppendRecordRequest[] {
  const snapshotRecord: CanonicalJsonlRecord<PullRequestSnapshot> = {
    payload: PullRequestSnapshotSchema.parse(normalized.snapshot),
    record_id: normalized.snapshot.snapshot_id,
    record_type: PULL_REQUEST_SNAPSHOT_RECORD_TYPE,
    recorded_at: normalized.snapshot.observed_at,
    schema_version: 1,
    transaction_id: transactionId,
  };
  return [
    ...normalized.records.pullRequests.map((record) => ({
      record,
      targetPath: RAW_PULL_REQUEST_PATH,
    })),
    { record: snapshotRecord, targetPath: RAW_PULL_REQUEST_SNAPSHOT_PATH },
    ...normalized.records.threadObservations.map((record) => ({
      record,
      targetPath: RAW_THREAD_OBSERVATION_PATH,
    })),
    ...removedRecords.map((record) => ({
      record,
      targetPath: RAW_THREAD_OBSERVATION_PATH,
    })),
    ...normalized.records.comments.map((record) => ({
      record,
      targetPath: RAW_COMMENT_PATH,
    })),
    ...jobEvents.map((record) => ({
      record,
      targetPath: DISTILL_JOB_EVENT_PATH,
    })),
  ];
}

function threadRemovedRecord(
  current: PullRequestSnapshot,
  removed: RemovedThread,
  observationId: string,
  transactionId: string,
): CanonicalJsonlRecord<ThreadRemovedObservation> {
  const payload = ThreadRemovedObservationSchema.parse({
    observation_id: observationId,
    observation_type: "thread_removed",
    observed_at: current.observed_at,
    pr_number: current.pr_number,
    previous_snapshot_id: removed.previousSnapshotId,
    repo_id: current.repo_id,
    snapshot_id: current.snapshot_id,
    thread_id: removed.threadId,
  });
  return {
    payload,
    record_id: payload.observation_id,
    record_type: THREAD_REMOVED_RECORD_TYPE,
    recorded_at: payload.observed_at,
    schema_version: 1,
    transaction_id: transactionId,
  };
}

function uniqueObservationIdAllocator(generate: () => string): {
  readonly next: () => string;
} {
  const seen = new Set<string>();
  return {
    next: () => {
      const id = ObservationIdSchema.parse(generate());
      if (seen.has(id)) {
        throw new TypeError(
          `observation ID generator returned duplicate ${id}`,
        );
      }
      seen.add(id);
      return id;
    },
  };
}

function assertResolvedSnapshot(
  repository: RepositoryResolution,
  snapshot: CompleteGitHubPullRequestSnapshot,
  requestedPrNumber: number,
): void {
  if (
    snapshot.repository.id !== repository.repoId ||
    snapshot.repository.nameWithOwner !== repository.currentName ||
    snapshot.pullRequest.number !== requestedPrNumber ||
    snapshot.snapshot.pr_number !== requestedPrNumber
  ) {
    throw new GitHubIngestError(
      "REPOSITORY_SNAPSHOT_MISMATCH",
      "resolved repository identity does not match the complete snapshot",
    );
  }
}
