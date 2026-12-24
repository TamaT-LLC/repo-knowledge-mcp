import { describe, expect, it } from "vitest";

import {
  buildReviewerIdentity,
  computeDistillationInputDigest,
  computeThreadContentFingerprint,
  computeThreadDistillationKey,
} from "../src/github-snapshot-normalizer.js";
import { TrustConfigSchema } from "../src/domain-schemas.js";
import {
  extractReceipt,
  resolveHostAssistedDistillationSource,
} from "../src/host-assisted-distillation-preparation.js";

const NOW = "2026-08-06T00:00:00.000Z";
const DIGEST = `sha256:${"a".repeat(64)}`;
const JOB_ID = "job-1";

type Snapshot = Parameters<typeof extractReceipt>[0];
type Job = Parameters<typeof resolveHostAssistedDistillationSource>[1];

const ALICE = buildReviewerIdentity(
  { __typename: "User", id: "U_1", login: "alice" },
  "MEMBER",
  TrustConfigSchema.parse({}),
);

function comment(id: string, overrides: Record<string, unknown> = {}) {
  return {
    actor: ALICE,
    body: `Body of ${id}`,
    comment_id: id,
    created_at: NOW,
    snapshot_id: "snapshot-1",
    thread_id: "thread-1",
    updated_at: NOW,
    ...overrides,
  };
}

/** A one-thread store, with the job that its current text would create. */
function source(
  input: {
    readonly comments?: readonly ReturnType<typeof comment>[];
    readonly fingerprint?: string;
    readonly otherThreads?: readonly Record<string, unknown>[];
  } = {},
) {
  const comments = input.comments ?? [comment("comment-1")];
  const included = comments.filter(({ body }) => body.trim().length > 0);
  const normalizedComments = included.map((item) => ({
    body: item.body,
    createdAt: item.created_at,
    id: item.comment_id,
    updatedAt: item.updated_at,
  }));
  const thread = {
    comment_ids: comments.map(({ comment_id }) => comment_id),
    content_fingerprint:
      input.fingerprint ??
      computeThreadContentFingerprint("thread-1", null, normalizedComments),
    pr_number: 7,
    repo_id: "R_1",
    snapshot_id: "snapshot-1",
    thread_id: "thread-1",
  };
  const distillationKey = computeThreadDistillationKey({
    distillationInputDigest: computeDistillationInputDigest({
      normalizedActors: included.map(() => ({
        actor_id: ALICE.actor_id!,
        actor_kind: ALICE.actor_kind,
        authorAssociation: ALICE.author_association ?? null,
        login: ALICE.login,
        provider: ALICE.provider,
        trust: ALICE.trust,
      })),
      normalizedComments,
      path: null,
      repositoryContext: {},
      threadId: "thread-1",
    }),
    outputSchemaDigest: DIGEST,
    promptDigest: DIGEST,
    trustPolicyDigest: DIGEST,
  });
  return {
    job: { distillation_key: distillationKey, thread_id: "thread-1" } as Job,
    snapshot: {
      domain: {
        comments,
        pullRequestSnapshots: [
          {
            observed_at: NOW,
            pr_number: 7,
            repo_id: "R_1",
            review_summary_ids: [],
            snapshot_id: "snapshot-1",
            thread_ids: ["thread-1"],
          },
        ],
        pullRequests: [],
        threads: [...(input.otherThreads ?? []), thread],
      },
    } as unknown as Snapshot,
  };
}

function resolve({ job, snapshot }: ReturnType<typeof source>) {
  return resolveHostAssistedDistillationSource(snapshot, job, {
    outputSchemaDigest: DIGEST,
    promptDigest: DIGEST,
    repoId: "R_1",
    repositoryContext: {},
    trustPolicyDigest: DIGEST,
  });
}

describe("resolveHostAssistedDistillationSource", () => {
  it("returns the thread's comments without the ones that say nothing", () => {
    const resolved = resolve(
      source({
        comments: [comment("comment-1"), comment("comment-2", { body: " " })],
      }),
    );

    expect(resolved.normalizedComments.map(({ id }) => id)).toEqual([
      "comment-1",
    ]);
    expect(resolved.normalizedActors).toHaveLength(1);
    expect(resolved).toMatchObject({ path: null, snapshotId: "snapshot-1" });
  });

  it("ignores another repository's thread with the same ID", () => {
    expect(
      resolve(
        source({ otherThreads: [{ repo_id: "R_2", thread_id: "thread-1" }] }),
      ).normalizedComments,
    ).toHaveLength(1);
  });

  it.each([
    [
      "every comment is empty",
      "no distillable comments",
      { comments: [comment("comment-1", { body: " " })] },
    ],
    [
      "a comment belongs to another thread",
      "complete canonical comment set",
      { comments: [comment("comment-1", { thread_id: "thread-2" })] },
    ],
    [
      "a comment is from another snapshot",
      "complete canonical comment set",
      { comments: [comment("comment-1", { snapshot_id: "snapshot-2" })] },
    ],
    [
      "the stored fingerprint does not match the comments",
      "canonical review fingerprint is inconsistent",
      { fingerprint: DIGEST },
    ],
  ])("has no source when %s", (_, message, input) => {
    expect(() => resolve(source(input))).toThrow(
      expect.objectContaining({
        code: "DISTILLATION_SOURCE_UNAVAILABLE",
        message: expect.stringContaining(message),
      }),
    );
  });

  it("has no source when a newer snapshot replaced the thread's", () => {
    const { job, snapshot } = source();
    const newer = {
      ...snapshot,
      domain: {
        ...snapshot.domain,
        pullRequests: [
          { pr_number: 7, repo_id: "R_1", snapshot_id: "snapshot-2" },
        ],
      },
    } as unknown as Snapshot;

    expect(() => resolve({ job, snapshot: newer })).toThrow(
      expect.objectContaining({
        code: "DISTILLATION_SOURCE_UNAVAILABLE",
        message: expect.stringContaining("no longer part of the current"),
      }),
    );
  });

  it("says the context changed when the job was made from other text", () => {
    const { job, snapshot } = source();

    expect(() =>
      resolve({ job: { ...job, distillation_key: DIGEST }, snapshot }),
    ).toThrow(
      expect.objectContaining({
        code: "DISTILLATION_CONTEXT_CHANGED",
        message: expect.stringContaining(
          "the review source, prompt, schema, or trust policy changed",
        ),
      }),
    );
  });
});

describe("extractReceipt", () => {
  const awaiting = { candidates: [], state: "merge_decision_required" };

  const receiptsOf = (
    ...receipts: readonly {
      committed_at?: string;
      id: string;
      response?: object;
    }[]
  ) =>
    ({
      domain: {
        submissionReceipts: receipts.map((receipt) => ({
          committed_at: receipt.committed_at ?? NOW,
          job_id: JOB_ID,
          phase: "extract",
          receipt_id: receipt.id,
          stable_response: receipt.response ?? awaiting,
        })),
      },
    }) as unknown as Snapshot;

  it("returns the earliest receipt, and the lower ID of two at one time", () => {
    const later = "2026-08-06T00:00:01.000Z";

    expect(
      extractReceipt(
        receiptsOf(
          { committed_at: later, id: "receipt-1" },
          { id: "receipt-3" },
          { id: "receipt-2" },
        ),
        JOB_ID,
      ).receipt_id,
    ).toBe("receipt-2");
  });

  it.each([
    ["there is none", "no canonical extract receipt", []],
    [
      "the first one is terminal",
      "terminal extract receipt",
      [{ id: "receipt-1", response: { state: "done" } }],
    ],
    [
      "a later one is terminal",
      "disagree for the same job",
      [{ id: "receipt-1" }, { id: "receipt-2", response: { state: "done" } }],
    ],
    [
      "a later one holds other candidates",
      "disagree for the same job",
      [
        { id: "receipt-1" },
        { id: "receipt-2", response: { ...awaiting, candidates: ["other"] } },
      ],
    ],
  ])("is unavailable when %s", (_, message, receipts) => {
    expect(() => extractReceipt(receiptsOf(...receipts), JOB_ID)).toThrow(
      expect.objectContaining({
        code: "EXTRACT_RECEIPT_UNAVAILABLE",
        message: expect.stringContaining(message),
      }),
    );
  });
});
