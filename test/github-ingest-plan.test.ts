import { describe, expect, it } from "vitest";

import { buildDomainProjectionSnapshot } from "../src/domain-projection.js";
import { TrustConfigSchema, type DistillJob } from "../src/domain-schemas.js";
import { planIngest } from "../src/github-ingest-plan.js";
import type {
  CompleteGitHubPullRequestSnapshot,
  GitHubReviewThread,
} from "../src/github-pull-request-client.js";
import {
  normalizeGitHubPullRequestSnapshot,
  type NormalizedGitHubPullRequestSnapshot,
} from "../src/github-snapshot-normalizer.js";
import type { CanonicalProjectionSnapshot } from "../src/sqlite-projection.js";

const REPO_ID = "R_repo_node";
const FIRST_SNAPSHOT_ID = "snap_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const SECOND_SNAPSHOT_ID = "snap_01ARZ3NDEKTSV4RRFFQ69G5FAW";
const JOB_ID = "job_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const EARLIER = "2026-08-06T10:00:00.000Z";
const LATER = "2026-08-06T12:00:00.000Z";

describe("planIngest", () => {
  it("creates one job per distillable thread on the first ingest", () => {
    const current = normalized([thread("a"), thread("b")]);

    expect(planIngest(emptyStore(), current)).toEqual({
      jobChanges: current.threads.map(({ distillationKey, threadId }) => ({
        job: {
          distillation_key: distillationKey,
          repo_id: REPO_ID,
          thread_id: threadId,
        },
        kind: "created",
      })),
      jobsCreated: 2,
      kind: "changed",
      removedThreads: [],
      threadChanges: { changed: 0, new: 2, unchanged: 0 },
    });
  });

  it("is unchanged when the same review was already ingested", () => {
    const first = normalized([thread("a")]);
    const again = normalized([thread("a")], {
      observedAt: LATER,
      snapshotId: SECOND_SNAPSHOT_ID,
    });

    expect(planIngest(storeHolding(first, [jobFor(first)]), again)).toEqual({
      kind: "unchanged",
      snapshotId: FIRST_SNAPSHOT_ID,
      threadChanges: { changed: 0, new: 0, unchanged: 1 },
    });
  });

  it("retires the job of an edited thread before queueing the new one", () => {
    const first = normalized([thread("a")]);
    const edited = normalized([thread("a", "Edited feedback")], {
      observedAt: LATER,
      snapshotId: SECOND_SNAPSHOT_ID,
    });

    const plan = planIngest(storeHolding(first, [jobFor(first)]), edited);

    expect(plan).toMatchObject({
      jobChanges: [
        {
          jobUpdatedAt: EARLIER,
          kind: "obsoleted",
          payload: {
            job_id: JOB_ID,
            reason: "superseded_context",
            superseded_by_distillation_key: edited.threads[0]!.distillationKey,
          },
        },
        { kind: "created" },
      ],
      jobsCreated: 1,
      kind: "changed",
      threadChanges: { changed: 1, new: 0, unchanged: 0 },
    });
  });

  it("obsoletes the unfinished job of a thread that disappeared", () => {
    const first = normalized([thread("a")]);
    const emptied = normalized([], {
      observedAt: LATER,
      snapshotId: SECOND_SNAPSHOT_ID,
    });

    expect(
      planIngest(storeHolding(first, [jobFor(first)]), emptied),
    ).toMatchObject({
      jobChanges: [
        {
          kind: "obsoleted",
          payload: { job_id: JOB_ID, reason: "source_removed" },
        },
      ],
      jobsCreated: 0,
      kind: "changed",
      removedThreads: [
        { previousSnapshotId: FIRST_SNAPSHOT_ID, threadId: "thread-a" },
      ],
    });
  });

  it("leaves a finished job alone when its thread disappears", () => {
    const first = normalized([thread("a")]);
    const emptied = normalized([], {
      observedAt: LATER,
      snapshotId: SECOND_SNAPSHOT_ID,
    });
    const finished: DistillJob = { ...jobFor(first), state: "done" };

    expect(planIngest(storeHolding(first, [finished]), emptied)).toMatchObject({
      jobChanges: [],
      kind: "changed",
    });
  });

  it("refuses changes observed before the stored snapshot", () => {
    const stored = normalized([thread("a")], {
      observedAt: LATER,
      snapshotId: SECOND_SNAPSHOT_ID,
    });
    const late = normalized([thread("a", "Older text")]);

    expect(planIngest(storeHolding(stored, [jobFor(stored)]), late)).toEqual({
      kind: "stale",
      previousSnapshotId: SECOND_SNAPSHOT_ID,
    });
  });
});

function emptyStore(): CanonicalProjectionSnapshot {
  return {
    canonicalDigest: "digest",
    checkpointTransactionId: null,
    domain: buildDomainProjectionSnapshot([], []),
    knowledge: [],
    records: [],
  };
}

function storeHolding(
  { records, snapshot }: NormalizedGitHubPullRequestSnapshot,
  distillJobs: readonly DistillJob[],
): CanonicalProjectionSnapshot {
  const store = emptyStore();
  return {
    ...store,
    domain: {
      ...store.domain,
      comments: records.comments.map((record) => record.payload),
      distillJobs,
      pullRequestSnapshots: [snapshot],
      pullRequests: records.pullRequests.map((record) => record.payload),
      threads: records.threadObservations.map((record) => record.payload),
    },
  };
}

function jobFor({ threads }: NormalizedGitHubPullRequestSnapshot): DistillJob {
  return {
    attempts: 0,
    distillation_key: threads[0]!.distillationKey,
    job_id: JOB_ID,
    lease_generation: 0,
    repo_id: REPO_ID,
    state: "pending",
    thread_id: threads[0]!.threadId,
    updated_at: EARLIER,
    validation_failures: 0,
  };
}

function normalized(
  threads: readonly GitHubReviewThread[],
  { observedAt = EARLIER, snapshotId = FIRST_SNAPSHOT_ID } = {},
): NormalizedGitHubPullRequestSnapshot {
  const snapshot: CompleteGitHubPullRequestSnapshot = {
    pullRequest: {
      baseRefOid: "base-oid",
      headRefOid: "head-oid",
      id: "PR_pull_node",
      mergedAt: null,
      number: 7,
      title: "Plan fixture",
    },
    repository: { id: REPO_ID, nameWithOwner: "owner/repository" },
    reviewSummaries: [],
    snapshot: {
      complete: true,
      observed_at: observedAt,
      pr_number: 7,
      repo_id: REPO_ID,
      review_summary_ids: [],
      snapshot_id: snapshotId,
      thread_ids: threads.map(({ id }) => id),
    },
    threads,
  };
  return normalizeGitHubPullRequestSnapshot({
    outputSchemaDigest: `sha256:${"a".repeat(64)}`,
    promptDigest: `sha256:${"b".repeat(64)}`,
    repositoryContext: {},
    snapshot,
    transactionId: "txn_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    trust: TrustConfigSchema.parse({ trustedActorIds: ["U_trusted"] }),
  });
}

function thread(name: string, body = "Use the helper"): GitHubReviewThread {
  return {
    comments: [
      {
        author: { __typename: "User", id: "U_trusted", login: "alice" },
        authorAssociation: "MEMBER",
        body,
        createdAt: "2026-08-05T23:59:00.000Z",
        diffHunk: "@@ -1 +1 @@",
        id: `comment-${name}`,
        updatedAt: "2026-08-05T23:59:30.000Z",
        url: `https://github.com/owner/repository/pull/7#${name}`,
      },
    ],
    id: `thread-${name}`,
    isOutdated: false,
    isResolved: false,
    path: `src/${name}.ts`,
  };
}
