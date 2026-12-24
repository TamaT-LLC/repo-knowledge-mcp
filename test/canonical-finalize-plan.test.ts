import { describe, expect, it } from "vitest";

import {
  currentComments,
  currentThread,
  manualReviewFor,
  skipEvidenceChange,
  validateEvidenceCommentIds,
} from "../src/canonical-finalize-plan.js";
import { buildDomainProjectionSnapshot } from "../src/domain-projection.js";
import type {
  CommentObservation,
  KnowledgeEvidence,
  PullRequestSnapshot,
  ThreadObservation,
} from "../src/domain-schemas.js";
import type { CanonicalProjectionSnapshot } from "../src/sqlite-projection.js";

const REPO_ID = "repo";
const NOW = "2026-08-06T00:00:00.000Z";
const FINGERPRINT = `sha256:${"a".repeat(64)}`;
const SOURCE = {
  content_fingerprint: FINGERPRINT,
  distillation_key: FINGERPRINT,
  thread_id: "thread",
};

describe("currentThread", () => {
  it("finds this repository's thread among others", () => {
    const store = storeHolding({
      pullRequestSnapshots: [
        snapshot({ snapshot_id: "older" }),
        snapshot({ repo_id: "other" }),
        snapshot({ pr_number: 8 }),
        snapshot(),
      ],
      threads: [
        thread({ repo_id: "other" }),
        thread({ thread_id: "other" }),
        thread(),
      ],
    });

    expect(currentThread(store, REPO_ID, SOURCE)).toBe(store.domain.threads[2]);
  });

  it.each([
    ["another repository's thread", { repo_id: "other" }],
    ["another thread", { thread_id: "other" }],
  ])("does not take %s", (_, change) => {
    const store = storeHolding({ threads: [thread(change)] });

    expect(() => currentThread(store, REPO_ID, SOURCE)).toThrow(
      "thread thread has no current observation",
    );
  });

  it("refuses a thread whose content changed since it was distilled", () => {
    const store = storeHolding({
      threads: [thread({ content_fingerprint: `sha256:${"b".repeat(64)}` })],
    });

    expect(() => currentThread(store, REPO_ID, SOURCE)).toThrow(
      "the review thread content changed before finalize",
    );
  });

  it.each([
    ["another snapshot", { snapshot_id: "older" }],
    ["another repository", { repo_id: "other" }],
    ["another pull request", { pr_number: 8 }],
  ])("refuses a thread bound only to %s", (_, change) => {
    const store = storeHolding({ pullRequestSnapshots: [snapshot(change)] });

    expect(() => currentThread(store, REPO_ID, SOURCE)).toThrow(
      "thread thread is not bound to a complete snapshot",
    );
  });
});

describe("currentComments", () => {
  it("returns the thread's current comments, oldest first", () => {
    const store = storeHolding({
      comments: [
        comment("second", { created_at: "2026-08-06T00:02:00.000Z" }),
        comment("first"),
        comment("first", { thread_id: "other" }),
        comment("first", { snapshot_id: "older" }),
        comment("removed"),
      ],
    });

    expect(currentComments(store, thread())).toEqual([
      store.domain.comments[1],
      store.domain.comments[0],
    ]);
  });

  it("refuses a thread with an unobserved comment", () => {
    const store = storeHolding({ comments: [comment("first")] });

    expect(() => currentComments(store, thread())).toThrow(
      "thread thread is missing current comment observations",
    );
  });
});

describe("validateEvidenceCommentIds", () => {
  it("names each comment outside the current snapshot once", () => {
    const comments = [comment("first"), comment("gone")];

    expect(() =>
      validateEvidenceCommentIds(["first"], thread(), comments),
    ).not.toThrow();
    expect(() =>
      validateEvidenceCommentIds(
        ["second", "gone", "first", "gone"],
        thread(),
        comments,
      ),
    ).toThrow("outside the current snapshot: gone, second");
  });
});

describe("a skipped thread", () => {
  const active = [evidence("ev_b", ["y", "x"]), evidence("ev_a", ["x"])];

  it("asks for a manual review only when context was missing", () => {
    expect(manualReviewFor("insufficient_context", active)).toEqual({
      evidenceIds: ["ev_b", "ev_a"],
      reason: "insufficient_context",
      required: true,
    });
    expect(manualReviewFor("typo", active)).toBeNull();
  });

  it("moves the evidence of a duplicate to the knowledge it repeats", () => {
    expect(skipEvidenceChange("duplicate_noise", "kn", active)).toEqual({
      group: { commentIds: ["x", "y"], knowledgeId: "kn" },
      kind: "reassociate",
    });
  });

  it.each([
    ["a definitive skip", "typo", "kn", active, "withdraw"],
    ["missing context", "insufficient_context", "kn", active, "preserve"],
    ["an unnamed duplicate", "duplicate_noise", undefined, active, "preserve"],
    ["a duplicate without evidence", "duplicate_noise", "kn", [], "preserve"],
  ] as const)("does not move evidence for %s", (_, reason, id, held, kind) => {
    expect(skipEvidenceChange(reason, id, held)).toEqual({ kind });
  });
});

function storeHolding(
  domain: Partial<CanonicalProjectionSnapshot["domain"]>,
): CanonicalProjectionSnapshot {
  return {
    canonicalDigest: "digest",
    checkpointTransactionId: null,
    domain: {
      ...buildDomainProjectionSnapshot([], []),
      pullRequestSnapshots: [snapshot()],
      threads: [thread()],
      ...domain,
    },
    knowledge: [],
    records: [],
  };
}

function snapshot(
  overrides: Partial<PullRequestSnapshot> = {},
): PullRequestSnapshot {
  return {
    complete: true,
    observed_at: NOW,
    pr_number: 7,
    repo_id: REPO_ID,
    review_summary_ids: [],
    snapshot_id: "current",
    thread_ids: ["thread"],
    ...overrides,
  };
}

function thread(overrides: Partial<ThreadObservation> = {}): ThreadObservation {
  return {
    comment_ids: ["first", "second"],
    content_fingerprint: FINGERPRINT,
    is_outdated: false,
    is_resolved: false,
    observation_id: "obs_thread",
    observation_type: "thread",
    observed_at: NOW,
    pr_number: 7,
    repo_id: REPO_ID,
    snapshot_id: "current",
    state_fingerprint: FINGERPRINT,
    thread_id: "thread",
    ...overrides,
  };
}

function comment(
  id: string,
  overrides: Partial<CommentObservation> = {},
): CommentObservation {
  return {
    actor: {
      actor_kind: "user",
      login: "alice",
      provider: "human",
      trust: "trusted",
    },
    body: "body",
    comment_id: id,
    created_at: "2026-08-06T00:01:00.000Z",
    observation_id: `obs_${id}`,
    observation_type: "comment",
    observed_at: NOW,
    snapshot_id: "current",
    thread_id: "thread",
    updated_at: "2026-08-06T00:01:00.000Z",
    url: "https://github.com/owner/repo/pull/7#r1",
    ...overrides,
  };
}

function evidence(
  id: string,
  commentIds: readonly string[],
): KnowledgeEvidence {
  return { comment_ids: commentIds, evidence_id: id } as KnowledgeEvidence;
}
