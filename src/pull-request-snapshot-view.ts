import { compareCodeUnits } from "./canonical.js";
import {
  GitHubNodeIdSchema,
  type PullRequestSnapshot,
} from "./domain-schemas.js";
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

/** The thread ID that stands for a review's summary. */
export function reviewSummaryThreadId(reviewId: string): string {
  return `review-summary:${GitHubNodeIdSchema.parse(reviewId)}`;
}

/** Every thread a snapshot lists, the review summaries' included. */
export function snapshotThreadIds(
  snapshot: PullRequestSnapshot,
): readonly string[] {
  return [
    ...snapshot.thread_ids,
    ...snapshot.review_summary_ids.map(reviewSummaryThreadId),
  ].sort(compareCodeUnits);
}

export function snapshotContainsThread(
  snapshot: PullRequestSnapshot,
  threadId: string,
): boolean {
  return snapshotThreadIds(snapshot).includes(threadId);
}
