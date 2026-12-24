import { compareCodeUnits, sha256Jcs } from "./canonical.js";
import {
  jobUniqueKey,
  type DistillationJobEventPayloadByType,
} from "./distill-job-state.js";
import type {
  CommentObservation,
  DistillJob,
  PullRequestObservation,
  PullRequestSnapshot,
  ThreadObservation,
} from "./domain-schemas.js";
import { reviewSummaryThreadId } from "./github-pull-request-client.js";
import type {
  NormalizedDistillationThread,
  NormalizedGitHubPullRequestSnapshot,
} from "./github-snapshot-normalizer.js";
import type { CanonicalProjectionSnapshot } from "./sqlite-projection.js";

export interface IngestThreadChanges {
  readonly changed: number;
  readonly new: number;
  readonly unchanged: number;
}

export interface RemovedThread {
  readonly previousSnapshotId: string;
  readonly threadId: string;
}

/** A job event to record, before it is given its IDs and timestamp. */
export type IngestJobChange =
  | {
      readonly job: Omit<
        DistillationJobEventPayloadByType["DistillationJobCreated"],
        "job_id"
      >;
      readonly kind: "created";
    }
  | {
      readonly jobUpdatedAt: string;
      readonly kind: "obsoleted";
      readonly payload: DistillationJobEventPayloadByType["DistillationJobObsoleted"];
    };

export type IngestPlan =
  | {
      readonly kind: "unchanged";
      readonly snapshotId: string;
      readonly threadChanges: IngestThreadChanges;
    }
  | { readonly kind: "stale"; readonly previousSnapshotId: string }
  | {
      readonly jobChanges: readonly IngestJobChange[];
      readonly jobsCreated: number;
      readonly kind: "changed";
      readonly removedThreads: readonly RemovedThread[];
      readonly threadChanges: IngestThreadChanges;
    };

/**
 * Decides what an ingest would commit against the locked canonical state. It
 * issues no IDs and reads no clock, so the same inputs give the same plan.
 */
export function planIngest(
  snapshot: CanonicalProjectionSnapshot,
  normalized: NormalizedGitHubPullRequestSnapshot,
): IngestPlan {
  const previousSnapshot = latestSnapshot(
    snapshot,
    normalized.snapshot.repo_id,
    normalized.snapshot.pr_number,
  );
  const removedThreads = removedThreadsSince(previousSnapshot, normalized);
  const existingJobKeys = new Set(
    snapshot.domain.distillJobs.map(jobUniqueKey),
  );
  const jobChanges = [
    ...normalized.threads.flatMap((thread) =>
      threadJobChanges(
        snapshot,
        normalized.snapshot.repo_id,
        thread,
        existingJobKeys,
      ),
    ),
    ...removedSourceJobChanges(
      snapshot,
      normalized.snapshot.repo_id,
      removedThreads,
    ),
  ];
  const threadChanges = countThreadChanges(
    snapshot,
    previousSnapshot,
    normalized,
  );
  const rawChanged =
    previousSnapshot === null ||
    currentSemanticDigest(normalized) !==
      previousSemanticDigest(snapshot, previousSnapshot);
  if (previousSnapshot !== null) {
    if (!rawChanged && jobChanges.length === 0) {
      return {
        kind: "unchanged",
        snapshotId: previousSnapshot.snapshot_id,
        threadChanges,
      };
    }
    if (
      Date.parse(normalized.snapshot.observed_at) <
      Date.parse(previousSnapshot.observed_at)
    ) {
      return {
        kind: "stale",
        previousSnapshotId: previousSnapshot.snapshot_id,
      };
    }
  }
  return {
    jobChanges,
    jobsCreated: jobChanges.filter((change) => change.kind === "created")
      .length,
    kind: "changed",
    removedThreads,
    threadChanges,
  };
}

function countThreadChanges(
  snapshot: CanonicalProjectionSnapshot,
  previousSnapshot: PullRequestSnapshot | null,
  normalized: NormalizedGitHubPullRequestSnapshot,
): IngestThreadChanges {
  const listedThreadIds = new Set(
    previousSnapshot === null
      ? []
      : completeSnapshotThreadIds(previousSnapshot),
  );
  const previousThreads = new Map(
    snapshot.domain.threads
      .filter(
        (thread) =>
          thread.repo_id === normalized.snapshot.repo_id &&
          listedThreadIds.has(thread.thread_id),
      )
      .map((thread) => [thread.thread_id, thread]),
  );
  const changes = normalized.threads.map((thread) =>
    threadChange(previousThreads.get(thread.threadId), thread),
  );
  const count = (kind: keyof IngestThreadChanges) =>
    changes.filter((change) => change === kind).length;
  return {
    changed: count("changed"),
    new: count("new"),
    unchanged: count("unchanged"),
  };
}

function threadChange(
  previous: ThreadObservation | undefined,
  current: NormalizedDistillationThread,
): keyof IngestThreadChanges {
  if (previous === undefined) return "new";
  return previous.content_fingerprint === current.contentFingerprint &&
    previous.state_fingerprint === current.stateFingerprint
    ? "unchanged"
    : "changed";
}

function removedThreadsSince(
  previousSnapshot: PullRequestSnapshot | null,
  normalized: NormalizedGitHubPullRequestSnapshot,
): readonly RemovedThread[] {
  if (previousSnapshot === null) return [];
  const currentThreadIds = new Set(
    normalized.threads.map((thread) => thread.threadId),
  );
  return completeSnapshotThreadIds(previousSnapshot)
    .filter((threadId) => !currentThreadIds.has(threadId))
    .map((threadId) => ({
      previousSnapshotId: previousSnapshot.snapshot_id,
      threadId,
    }));
}

/** Retires jobs built from an older context, then queues the current one. */
function threadJobChanges(
  snapshot: CanonicalProjectionSnapshot,
  repoId: string,
  thread: NormalizedDistillationThread,
  existingJobKeys: ReadonlySet<string>,
): readonly IngestJobChange[] {
  const obsoleted = unfinishedJobs(
    snapshot,
    repoId,
    (job) =>
      job.thread_id === thread.threadId &&
      job.distillation_key !== thread.distillationKey,
  ).map(
    (job): IngestJobChange => ({
      jobUpdatedAt: job.updated_at,
      kind: "obsoleted",
      payload: {
        job_id: job.job_id,
        reason: "superseded_context",
        superseded_by_distillation_key: thread.distillationKey,
      },
    }),
  );
  const job = {
    distillation_key: thread.distillationKey,
    repo_id: repoId,
    thread_id: thread.threadId,
  };
  if (
    thread.disposition !== "distill" ||
    existingJobKeys.has(jobUniqueKey(job))
  ) {
    return obsoleted;
  }
  return [...obsoleted, { job, kind: "created" }];
}

function removedSourceJobChanges(
  snapshot: CanonicalProjectionSnapshot,
  repoId: string,
  removedThreads: readonly RemovedThread[],
): readonly IngestJobChange[] {
  const removedThreadIds = new Set(
    removedThreads.map((removed) => removed.threadId),
  );
  return unfinishedJobs(snapshot, repoId, (job) =>
    removedThreadIds.has(job.thread_id),
  ).map((job) => ({
    jobUpdatedAt: job.updated_at,
    kind: "obsoleted",
    payload: { job_id: job.job_id, reason: "source_removed" },
  }));
}

function unfinishedJobs(
  snapshot: CanonicalProjectionSnapshot,
  repoId: string,
  matches: (job: DistillJob) => boolean,
): readonly DistillJob[] {
  return snapshot.domain.distillJobs
    .filter(
      (job) =>
        job.repo_id === repoId && isUnfinishedJob(job.state) && matches(job),
    )
    .sort((left, right) => compareCodeUnits(left.job_id, right.job_id));
}

function isUnfinishedJob(state: DistillJob["state"]): boolean {
  return (
    state === "pending" ||
    state === "processing" ||
    state === "awaiting_finalize"
  );
}

function latestSnapshot(
  snapshot: CanonicalProjectionSnapshot,
  repoId: string,
  prNumber: number,
): PullRequestSnapshot | null {
  const latestPullRequest = snapshot.domain.pullRequests.find(
    (candidate) =>
      candidate.repo_id === repoId && candidate.pr_number === prNumber,
  );
  if (latestPullRequest !== undefined) {
    const linkedSnapshot = snapshot.domain.pullRequestSnapshots.find(
      (candidate) =>
        candidate.snapshot_id === latestPullRequest.snapshot_id &&
        candidate.repo_id === repoId &&
        candidate.pr_number === prNumber,
    );
    if (linkedSnapshot !== undefined) return linkedSnapshot;
  }
  return (
    snapshot.domain.pullRequestSnapshots
      .filter(
        (candidate) =>
          candidate.repo_id === repoId && candidate.pr_number === prNumber,
      )
      .sort((first, second) => {
        const timeOrder =
          Date.parse(second.observed_at) - Date.parse(first.observed_at);
        return timeOrder === 0
          ? compareCodeUnits(second.snapshot_id, first.snapshot_id)
          : timeOrder;
      })[0] ?? null
  );
}

function completeSnapshotThreadIds(snapshot: PullRequestSnapshot): string[] {
  return [
    ...snapshot.thread_ids,
    ...snapshot.review_summary_ids.map(reviewSummaryThreadId),
  ].sort(compareCodeUnits);
}

function currentSemanticDigest(
  normalized: NormalizedGitHubPullRequestSnapshot,
): string {
  return sha256Jcs({
    comments: [...normalized.records.comments]
      .sort((first, second) =>
        compareCodeUnits(first.payload.comment_id, second.payload.comment_id),
      )
      .map((record) => stableComment(record.payload)),
    pull_request: stablePullRequest(
      normalized.records.pullRequests[0]!.payload,
    ),
    snapshot: stableSnapshot(normalized.snapshot),
    threads: [...normalized.records.threadObservations]
      .sort((first, second) =>
        compareCodeUnits(first.payload.thread_id, second.payload.thread_id),
      )
      .map((record) => stableThread(record.payload)),
  });
}

function previousSemanticDigest(
  snapshot: CanonicalProjectionSnapshot,
  previousSnapshot: PullRequestSnapshot,
): string | null {
  const pullRequest = snapshot.domain.pullRequests.find(
    (candidate) =>
      candidate.repo_id === previousSnapshot.repo_id &&
      candidate.pr_number === previousSnapshot.pr_number,
  );
  if (pullRequest === undefined) return null;
  const threadsById = new Map(
    snapshot.domain.threads
      .filter((thread) => thread.repo_id === previousSnapshot.repo_id)
      .map((thread) => [thread.thread_id, thread]),
  );
  const commentsById = new Map(
    snapshot.domain.comments.map((comment) => [comment.comment_id, comment]),
  );
  const threads: ThreadObservation[] = [];
  const comments = new Map<string, CommentObservation>();
  for (const threadId of completeSnapshotThreadIds(previousSnapshot)) {
    const thread = threadsById.get(threadId);
    if (thread === undefined) return null;
    threads.push(thread);
    for (const commentId of thread.comment_ids) {
      const comment = commentsById.get(commentId);
      if (comment === undefined) return null;
      comments.set(commentId, comment);
    }
  }
  return sha256Jcs({
    comments: [...comments.values()]
      .sort((first, second) =>
        compareCodeUnits(first.comment_id, second.comment_id),
      )
      .map(stableComment),
    pull_request: stablePullRequest(pullRequest),
    snapshot: stableSnapshot(previousSnapshot),
    threads: threads
      .sort((first, second) =>
        compareCodeUnits(first.thread_id, second.thread_id),
      )
      .map(stableThread),
  });
}

function stablePullRequest(value: PullRequestObservation): unknown {
  return {
    base_ref_oid: value.base_ref_oid,
    head_ref_oid: value.head_ref_oid,
    merged_at: value.merged_at,
    name_with_owner: value.name_with_owner,
    observation_type: value.observation_type,
    pr_number: value.pr_number,
    pull_request_id: value.pull_request_id,
    repo_id: value.repo_id,
    title: value.title,
  };
}

function stableThread(value: ThreadObservation): unknown {
  return {
    comment_ids: value.comment_ids,
    content_fingerprint: value.content_fingerprint,
    is_outdated: value.is_outdated,
    is_resolved: value.is_resolved,
    observation_type: value.observation_type,
    ...(value.path === undefined ? {} : { path: value.path }),
    pr_number: value.pr_number,
    repo_id: value.repo_id,
    state_fingerprint: value.state_fingerprint,
    thread_id: value.thread_id,
  };
}

function stableComment(value: CommentObservation): unknown {
  return {
    actor: value.actor,
    body: value.body,
    comment_id: value.comment_id,
    created_at: value.created_at,
    ...(value.diff_hunk === undefined ? {} : { diff_hunk: value.diff_hunk }),
    observation_type: value.observation_type,
    thread_id: value.thread_id,
    updated_at: value.updated_at,
    url: value.url,
  };
}

function stableSnapshot(value: PullRequestSnapshot): unknown {
  return {
    complete: value.complete,
    pr_number: value.pr_number,
    repo_id: value.repo_id,
    review_summary_ids: value.review_summary_ids,
    thread_ids: value.thread_ids,
  };
}
