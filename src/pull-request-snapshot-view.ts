import { compareCodeUnits } from "./canonical.js";
import type { PullRequestSnapshot } from "./domain-schemas.js";
import { reviewSummaryThreadId } from "./github-pull-request-client.js";
import type { CanonicalProjectionSnapshot } from "./sqlite-projection.js";

/** The snapshot a pull request currently points at, or its latest one. */
export function currentPullRequestSnapshotId(
  snapshot: CanonicalProjectionSnapshot,
  repoId: string,
  prNumber: number,
): string | null {
  const pullRequest = snapshot.domain.pullRequests.find(
    (candidate) =>
      candidate.repo_id === repoId && candidate.pr_number === prNumber,
  );
  if (pullRequest !== undefined) return pullRequest.snapshot_id;
  return (
    snapshot.domain.pullRequestSnapshots
      .filter(
        (candidate) =>
          candidate.repo_id === repoId && candidate.pr_number === prNumber,
      )
      .sort(
        (first, second) =>
          compareCodeUnits(second.observed_at, first.observed_at) ||
          compareCodeUnits(second.snapshot_id, first.snapshot_id),
      )[0]?.snapshot_id ?? null
  );
}

/** Whether a snapshot lists a review thread or a review summary's thread. */
export function snapshotContainsThread(
  snapshot: PullRequestSnapshot,
  threadId: string,
): boolean {
  return (
    snapshot.thread_ids.includes(threadId) ||
    snapshot.review_summary_ids.some(
      (reviewId) => reviewSummaryThreadId(reviewId) === threadId,
    )
  );
}
