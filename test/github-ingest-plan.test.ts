import { describe, expect, it } from "vitest";

import { buildDomainProjectionSnapshot } from "../src/domain-projection.js";
import {
  TrustConfigSchema,
  type CommentObservation,
  type DistillJob,
  type PullRequestSnapshot,
  type ThreadObservation,
} from "../src/domain-schemas.js";
import { planIngest } from "../src/github-ingest-plan.js";
import {
  reviewSummaryThreadId,
  type CompleteGitHubPullRequestSnapshot,
  type GitHubReviewThread,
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

  it("compares again after an equal observation time", () => {
    const stored = normalized([thread("a")]);
    const edited = normalized([thread("a", "Edited feedback")], {
      snapshotId: SECOND_SNAPSHOT_ID,
    });

    expect(planIngest(storeHolding(stored, []), edited).kind).toBe("changed");
  });

  it.each([
    ["the title", { title: "Renamed" }],
    ["the base commit", { baseRefOid: "new-base" }],
    ["the head commit", { headRefOid: "new-head" }],
    ["the merge time", { mergedAt: LATER }],
    ["the repository name", { nameWithOwner: "owner/renamed" }],
    ["the pull request ID", { id: "PR_other" }],
  ])("is changed when only %s changed", (_, pullRequest) => {
    const first = normalized([thread("a")]);
    const next = laterReview([thread("a")], pullRequest);

    expect(
      planIngest(storeHolding(first, [jobFor(first)]), next),
    ).toMatchObject({
      jobChanges: [],
      kind: "changed",
      threadChanges: { unchanged: 1 },
    });
  });

  it.each<[string, Partial<GitHubReviewThread>]>([
    ["its path", { path: "src/moved.ts" }],
    ["its resolution", { isResolved: true }],
    ["its outdated mark", { isOutdated: true }],
  ])("is changed when a thread changed %s", (_, difference) => {
    const first = normalized([thread("a")]);
    const next = laterReview([{ ...thread("a"), ...difference }]);

    expect(planIngest(storeHolding(first, [jobFor(first)]), next).kind).toBe(
      "changed",
    );
  });

  it.each<[string, Partial<CommentObservation>]>([
    ["body", { body: "Reworded" }],
    ["hunk", { diff_hunk: "@@ -2 +2 @@" }],
    ["missing hunk", { diff_hunk: undefined }],
    ["update time", { updated_at: EARLIER }],
    ["creation time", { created_at: EARLIER }],
    ["link", { url: "https://github.com/owner/repository/pull/7#moved" }],
    ["author", { actor: { kind: "unknown" } as never }],
  ])("is changed when only the stored comment has another %s", (_, change) => {
    const first = normalized([thread("a")]);
    const store = storeHolding(first, [jobFor(first)]);
    const comments = store.domain.comments.map((comment) => ({
      ...comment,
      ...change,
    })) as CommentObservation[];

    expect(
      planIngest(
        { ...store, domain: { ...store.domain, comments } },
        laterReview([thread("a")]),
      ).kind,
    ).toBe("changed");
  });

  it.each([
    ["another path", "src/moved.ts"],
    ["no path", undefined],
  ])("is changed when only the stored thread has %s", (_, path) => {
    const first = normalized([thread("a")]);
    const store = storeHolding(first, [jobFor(first)]);
    const threads = store.domain.threads.map((stored) => ({
      ...stored,
      path,
    })) as ThreadObservation[];

    expect(
      planIngest(
        { ...store, domain: { ...store.domain, threads } },
        laterReview([thread("a")]),
      ).kind,
    ).toBe("changed");
  });

  it("does not depend on the order records are stored or listed in", () => {
    // Comment IDs run against thread IDs, so each needs its own sorting.
    const threads = [thread("a", "Text", "z"), thread("b", "Text", "y")];
    const first = normalized(threads);
    const jobs = first.threads.map((_, index) => jobFor(first, index));
    const store = storeHolding(first, jobs);
    const again = laterReview(threads);
    const reversed = {
      ...again,
      records: {
        ...again.records,
        comments: again.records.comments.toReversed(),
        threadObservations: again.records.threadObservations.toReversed(),
      },
    };

    expect(planIngest(store, again).kind).toBe("unchanged");
    expect(planIngest(store, reversed).kind).toBe("unchanged");
  });

  it("finds its pull request behind another repository's", () => {
    const first = normalized([thread("a")]);
    const store = storeHolding(first, [jobFor(first)]);
    const [own] = store.domain.pullRequests;
    const pullRequests = [{ ...own!, repo_id: "R_other", title: "Else" }, own!];

    expect(
      planIngest(
        { ...store, domain: { ...store.domain, pullRequests } },
        laterReview([thread("a")]),
      ).kind,
    ).toBe("unchanged");
  });

  it("lists removed threads and review summaries in ID order", () => {
    const first = normalized([thread("z"), thread("a")]);
    const store = storeHolding(first, []);
    const pullRequestSnapshots = [
      { ...first.snapshot, review_summary_ids: ["review"] },
    ];

    const plan = planIngest(
      { ...store, domain: { ...store.domain, pullRequestSnapshots } },
      laterReview([]),
    );

    expect(
      plan.kind === "changed" &&
        plan.removedThreads.map((removed) => removed.threadId),
    ).toEqual([reviewSummaryThreadId("review"), "thread-a", "thread-z"]);
  });

  it.each(["comments", "pullRequests", "threads"] as const)(
    "records the review again when stored %s are missing",
    (missing) => {
      const first = normalized([thread("a")]);
      const store = storeHolding(first, [jobFor(first)]);

      expect(
        planIngest(
          { ...store, domain: { ...store.domain, [missing]: [] } },
          laterReview([thread("a")]),
        ).kind,
      ).toBe("changed");
    },
  );

  it("ignores threads the previous snapshot did not list", () => {
    const first = normalized([thread("a")]);
    const both = normalized([thread("a"), thread("b")]);
    const store = storeHolding(first, [jobFor(first)]);
    const threads = both.records.threadObservations.map(
      (record) => record.payload,
    );

    expect(
      planIngest(
        { ...store, domain: { ...store.domain, threads } },
        laterReview([thread("a"), thread("b")]),
      ),
    ).toMatchObject({ threadChanges: { changed: 0, new: 1, unchanged: 1 } });
  });

  it("does not take another repository's thread for its own", () => {
    const first = normalized([thread("a")]);
    const store = storeHolding(first, [jobFor(first)]);
    const own = store.domain.threads[0]!;
    const foreign = {
      ...own,
      content_fingerprint: `sha256:${"f".repeat(64)}`,
      repo_id: "R_other",
    };

    expect(
      planIngest(
        {
          ...store,
          domain: { ...store.domain, threads: [own, foreign] },
        },
        laterReview([thread("a")]),
      ),
    ).toMatchObject({
      kind: "unchanged",
      threadChanges: { changed: 0, new: 0, unchanged: 1 },
    });
  });

  it("obsoletes only this repository's unfinished jobs, in ID order", () => {
    const first = normalized([thread("a")]);
    const base = jobFor(first);
    const job = (suffix: string, overrides: Partial<DistillJob>) =>
      ({ ...base, job_id: `job_${suffix}`, ...overrides }) as DistillJob;

    const plan = planIngest(
      storeHolding(first, [
        job("e", { state: "awaiting_finalize" }),
        job("a", { state: "processing" }),
        job("d", { state: "failed" }),
        job("c", { repo_id: "R_other" }),
        job("b", { state: "pending" }),
      ]),
      laterReview([]),
    );

    expect(plan.kind === "changed" && plan.jobChanges).toEqual(
      ["job_a", "job_b", "job_e"].map((job_id) => ({
        jobUpdatedAt: EARLIER,
        kind: "obsoleted",
        payload: { job_id, reason: "source_removed" },
      })),
    );
  });

  it("queues no job for a thread that is not to be distilled", () => {
    const reviewed = normalized([thread("a")]);
    const rawOnly = {
      ...reviewed,
      threads: reviewed.threads.map((entry) => ({
        ...entry,
        disposition: "raw-only" as const,
      })),
    };

    expect(planIngest(emptyStore(), rawOnly)).toMatchObject({
      jobChanges: [],
      jobsCreated: 0,
    });
  });

  describe("chooses the previous snapshot", () => {
    const current = laterReview([], { title: "Renamed" });
    const [listsA, listsB] = ["a", "b"].map(
      (name) => normalized([thread(name)]).snapshot,
    ) as [PullRequestSnapshot, PullRequestSnapshot];
    const foreign = [
      { ...listsB, repo_id: "R_other" },
      { ...listsB, pr_number: 8 },
    ];

    it.each<
      [string, readonly PullRequestSnapshot[], string | null, string | null]
    >([
      [
        "that the pull request points at",
        [
          { ...listsB, observed_at: LATER, snapshot_id: "snap_z" },
          { ...listsA, snapshot_id: "snap_a" },
        ],
        "snap_a",
        "snap_a",
      ],
      [
        "observed last when the pointed one is missing",
        [
          { ...listsA, snapshot_id: "snap_z" },
          { ...listsA, observed_at: LATER, snapshot_id: "snap_a" },
          { ...listsA, snapshot_id: "snap_b" },
        ],
        "snap_missing",
        "snap_a",
      ],
      [
        "with the last ID among those observed together",
        [
          { ...listsA, snapshot_id: "snap_a" },
          { ...listsA, snapshot_id: "snap_c" },
          { ...listsA, snapshot_id: "snap_b" },
        ],
        null,
        "snap_c",
      ],
      ["of this pull request only", foreign, null, null],
      [
        "even past a foreign one with the pointed ID",
        [
          ...foreign.map((entry) => ({ ...entry, snapshot_id: "snap_a" })),
          { ...listsA, snapshot_id: "snap_a" },
        ],
        "snap_a",
        "snap_a",
      ],
    ])("%s", (_, pullRequestSnapshots, pointedAt, expected) => {
      const store = emptyStore();
      const [pullRequest] = current.records.pullRequests;

      const plan = planIngest(
        {
          ...store,
          domain: {
            ...store.domain,
            pullRequestSnapshots,
            pullRequests:
              pointedAt === null
                ? []
                : [
                    { ...pullRequest!.payload, repo_id: "R_other" },
                    { ...pullRequest!.payload, pr_number: 8 },
                    { ...pullRequest!.payload, snapshot_id: pointedAt },
                  ],
          },
        },
        current,
      );

      expect(plan.kind === "changed" && plan.removedThreads).toEqual(
        expected === null
          ? []
          : [{ previousSnapshotId: expected, threadId: "thread-a" }],
      );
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

function jobFor(
  { threads }: NormalizedGitHubPullRequestSnapshot,
  index = 0,
): DistillJob {
  return {
    attempts: 0,
    distillation_key: threads[index]!.distillationKey,
    job_id: JOB_ID,
    lease_generation: 0,
    repo_id: REPO_ID,
    state: "pending",
    thread_id: threads[index]!.threadId,
    updated_at: EARLIER,
    validation_failures: 0,
  };
}

/** The same pull request, read again two hours later. */
function laterReview(
  threads: readonly GitHubReviewThread[],
  pullRequest: PullRequestOverrides = {},
): NormalizedGitHubPullRequestSnapshot {
  return normalized(threads, {
    observedAt: LATER,
    pullRequest,
    snapshotId: SECOND_SNAPSHOT_ID,
  });
}

type PullRequestOverrides = Partial<
  CompleteGitHubPullRequestSnapshot["pullRequest"]
> & { readonly nameWithOwner?: string };

function normalized(
  threads: readonly GitHubReviewThread[],
  {
    observedAt = EARLIER,
    pullRequest: { nameWithOwner = "owner/repository", ...pullRequest } = {},
    snapshotId = FIRST_SNAPSHOT_ID,
  }: {
    readonly observedAt?: string;
    readonly pullRequest?: PullRequestOverrides;
    readonly snapshotId?: string;
  } = {},
): NormalizedGitHubPullRequestSnapshot {
  const snapshot: CompleteGitHubPullRequestSnapshot = {
    pullRequest: {
      baseRefOid: "base-oid",
      headRefOid: "head-oid",
      id: "PR_pull_node",
      mergedAt: null,
      number: 7,
      title: "Plan fixture",
      ...pullRequest,
    },
    repository: { id: REPO_ID, nameWithOwner },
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

function thread(
  name: string,
  body = "Use the helper",
  commentName = name,
): GitHubReviewThread {
  return {
    comments: [
      {
        author: { __typename: "User", id: "U_trusted", login: "alice" },
        authorAssociation: "MEMBER",
        body,
        createdAt: "2026-08-05T23:59:00.000Z",
        diffHunk: "@@ -1 +1 @@",
        id: `comment-${commentName}`,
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
