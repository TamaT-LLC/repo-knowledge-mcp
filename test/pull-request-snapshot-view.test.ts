import { describe, expect, it } from "vitest";

import { buildDomainProjectionSnapshot } from "../src/domain-projection.js";
import type { PullRequestSnapshot } from "../src/domain-schemas.js";
import { reviewSummaryThreadId } from "../src/github-pull-request-client.js";
import {
  currentPullRequestSnapshotId,
  snapshotContainsThread,
} from "../src/pull-request-snapshot-view.js";
import type { CanonicalProjectionSnapshot } from "../src/sqlite-projection.js";

const REPO_ID = "R_repo";
const NOON = "2026-08-06T12:00:00.000Z";

describe("currentPullRequestSnapshotId", () => {
  it("follows the snapshot the pull request points at", () => {
    const store = storeWith(
      [
        pullRequestSnapshot("snap_new"),
        pullRequestSnapshot("snap_old", "2026-08-06T11:00:00.000Z"),
      ],
      "snap_old",
    );

    expect(currentPullRequestSnapshotId(store, REPO_ID, 7)).toBe("snap_old");
  });

  it("falls back to the last observed snapshot", () => {
    const store = storeWith([
      pullRequestSnapshot("snap_last"),
      pullRequestSnapshot("snap_first", "2026-08-06T11:00:00.000Z"),
    ]);

    expect(currentPullRequestSnapshotId(store, REPO_ID, 7)).toBe("snap_last");
  });

  it("orders snapshots observed at the same time by ID", () => {
    const store = storeWith([
      pullRequestSnapshot("snap_a"),
      pullRequestSnapshot("snap_b"),
    ]);

    expect(currentPullRequestSnapshotId(store, REPO_ID, 7)).toBe("snap_b");
  });

  it("does not fall back past the snapshot the pull request points at", () => {
    const store = storeWith([pullRequestSnapshot("snap_a")], "snap_missing");

    expect(currentPullRequestSnapshotId(store, REPO_ID, 7)).toBe(
      "snap_missing",
    );
  });

  it("returns null for another repository or pull request", () => {
    const store = storeWith([pullRequestSnapshot("snap_a")], "snap_a");

    expect(currentPullRequestSnapshotId(store, "R_other", 7)).toBeNull();
    expect(currentPullRequestSnapshotId(store, REPO_ID, 8)).toBeNull();
  });
});

describe("snapshotContainsThread", () => {
  const snapshot = {
    ...pullRequestSnapshot("snap_a"),
    review_summary_ids: ["review-1", "review-2"],
    thread_ids: ["thread-1"],
  };

  it.each([
    ["a review thread", "thread-1", true],
    ["a review summary's thread", reviewSummaryThreadId("review-1"), true],
    ["an unlisted thread", "thread-2", false],
    ["a bare review ID", "review-1", false],
  ])("answers for %s", (_, threadId, expected) => {
    expect(snapshotContainsThread(snapshot, threadId)).toBe(expected);
  });
});

function pullRequestSnapshot(
  snapshotId: string,
  observedAt = NOON,
): PullRequestSnapshot {
  return {
    complete: true,
    observed_at: observedAt,
    pr_number: 7,
    repo_id: REPO_ID,
    review_summary_ids: [],
    snapshot_id: snapshotId,
    thread_ids: [],
  };
}

function storeWith(
  pullRequestSnapshots: readonly PullRequestSnapshot[],
  currentSnapshotId?: string,
): CanonicalProjectionSnapshot {
  return {
    canonicalDigest: "digest",
    checkpointTransactionId: null,
    domain: {
      ...buildDomainProjectionSnapshot([], []),
      pullRequestSnapshots,
      pullRequests:
        currentSnapshotId === undefined
          ? []
          : [
              {
                base_ref_oid: "base",
                head_ref_oid: "head",
                merged_at: null,
                name_with_owner: "owner/repository",
                observation_id: "obs_01ARZ3NDEKTSV4RRFFQ69G5FAV",
                observation_type: "pull_request",
                observed_at: NOON,
                pr_number: 7,
                pull_request_id: "PR_node",
                repo_id: REPO_ID,
                snapshot_id: currentSnapshotId,
                title: "Title",
              },
            ],
    },
    knowledge: [],
    records: [],
  };
}
