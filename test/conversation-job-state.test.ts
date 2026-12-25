import { describe, expect, it } from "vitest";

import type { CanonicalJsonlRecord } from "../src/canonical-jsonl.js";
import {
  CONVERSATION_DISTILL_JOB_RECORD_TYPES,
  ConversationDistillJobSchema,
  conversationJobUniqueKey,
  createConversationDistillJobEventRecord,
  reduceConversationDistillJobRecords,
} from "../src/conversation-job-state.js";
import { DISTILLATION_JOB_RECORD_TYPES } from "../src/distill-job-state.js";
import { reduceDomainRecords } from "../src/domain-projection.js";

const JOB_ID = "job_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const OTHER_JOB_ID = "job_01ARZ3NDEKTSV4RRFFQ69G5FAW";
const KEY = `sha256:${"a".repeat(64)}`;
const TOKEN = `sha256:${"b".repeat(64)}`;
const START = "2026-08-06T00:00:00.000Z";
const LATER = "2026-08-06T00:01:00.000Z";
const EXPIRY = "2026-08-06T01:00:00.000Z";
const generation = { job_id: JOB_ID, lease_generation: 1 };
const createdPayload = {
  cluster_id: `cl_${"1".repeat(32)}`,
  distillation_key: KEY,
  job_id: JOB_ID,
  key_id: "0123456789abcdef",
  member_utterance_ids: [`utt_${"2".repeat(32)}`, `utt_${"3".repeat(32)}`],
  project_keys: ["R_repo"],
  session_keys: [`ses_${"4".repeat(32)}`, `ses_${"5".repeat(32)}`],
  store_id: "R_repo",
};
const created = event("ConversationDistillJobCreated", createdPayload);
const leased = event("ConversationDistillJobLeased", {
  ...generation,
  lease_expires_at: EXPIRY,
  lease_token_hash: TOKEN,
});
const abandoned = (reason: string, at = LATER, lease_generation = 0) =>
  event(
    "ConversationDistillJobAbandoned",
    { job_id: JOB_ID, lease_generation, reason },
    at,
  );
const succeeded = (at = LATER) =>
  event("ConversationDistillJobSucceeded", generation, at);

describe("conversation job records", () => {
  it("keep their own record types, apart from the review jobs", () => {
    for (const type of CONVERSATION_DISTILL_JOB_RECORD_TYPES) {
      expect(type.startsWith("ConversationDistillJob")).toBe(true);
      expect(DISTILLATION_JOB_RECORD_TYPES.has(type)).toBe(false);
    }
    expect(CONVERSATION_DISTILL_JOB_RECORD_TYPES).toContain(
      "ConversationDistillJobAbandoned",
    );
    expect(CONVERSATION_DISTILL_JOB_RECORD_TYPES).not.toContain("DistillJob");
  });

  it("create a pending job that keeps its identity through a lease", () => {
    const [job] = reduceConversationDistillJobRecords([created, leased]);
    expect(job).toMatchObject({
      ...createdPayload,
      attempts: 1,
      lease_token_hash: TOKEN,
      state: "processing",
    });
  });

  it.each([
    [
      "unsorted members",
      {
        member_utterance_ids: [
          ...createdPayload.member_utterance_ids,
        ].reverse(),
      },
    ],
    ["no members", { member_utterance_ids: [] }],
    ["a malformed cluster id", { cluster_id: "cl_1" }],
    ["a malformed session key", { session_keys: ["ses_x"] }],
    ["a malformed key id", { key_id: "ABC" }],
    [
      "duplicate session keys",
      { session_keys: [`ses_${"4".repeat(32)}`, `ses_${"4".repeat(32)}`] },
    ],
    ["duplicate project keys", { project_keys: ["R_repo", "R_repo"] }],
    ["an empty project key", { project_keys: [""] }],
    ["an empty store id", { store_id: "" }],
    ["an unknown field", { thread_id: "thread-1" }],
    ["a missing key id", { key_id: undefined }],
  ])("reject a creation with %s", (_name, change) => {
    expect(() =>
      reduceConversationDistillJobRecords([
        event("ConversationDistillJobCreated", {
          ...createdPayload,
          ...change,
        }),
      ]),
    ).toThrow("DISTILL_JOB_EVENT_INVALID");
  });

  it.each([
    ["AUTHENTICATION_MISSING", 0],
    ["INVALID_CONFIGURATION", 0],
    ["TRANSMISSION_NOT_ALLOWED", 0],
    ["PROVIDER_REQUEST_FAILED", 1],
  ])(
    "count a lease that ended with %s as %i attempts",
    (last_error, attempts) => {
      const failed = event(
        "ConversationDistillJobFailed",
        {
          ...generation,
          failure_kind: "system",
          last_error,
          next_retry_at: null,
        },
        LATER,
      );
      expect(
        reduceConversationDistillJobRecords([created, leased, failed]),
      ).toMatchObject([{ attempts, last_error, state: "failed" }]);
      const awaiting = event(
        "ConversationDistillJobAwaitingFinalize",
        generation,
        LATER,
      );
      const revoked = event(
        "ConversationDistillJobLeaseRevoked",
        { ...generation, last_error },
        LATER,
      );
      expect(
        reduceConversationDistillJobRecords([
          created,
          leased,
          awaiting,
          revoked,
        ]),
      ).toMatchObject([{ attempts, last_error, state: "awaiting_finalize" }]);
    },
  );

  it("accept only conversation skip reasons from a worker", () => {
    const skipped = (skip_reason: string) =>
      event(
        "ConversationDistillJobSkipped",
        { ...generation, skip_reason },
        LATER,
      );
    expect(
      reduceConversationDistillJobRecords([
        created,
        leased,
        skipped("not_about_agent_behavior"),
      ])[0],
    ).toMatchObject({
      skip_reason: "not_about_agent_behavior",
      state: "skipped",
    });
    // A review reason, or a reason only the planner may record.
    for (const reason of ["pr_specific", "superseded_context"]) {
      expect(() =>
        reduceConversationDistillJobRecords([created, leased, skipped(reason)]),
      ).toThrow("DISTILL_JOB_EVENT_INVALID");
    }
  });

  it("supersede an unfinished job without naming the new key", () => {
    const [job] = reduceConversationDistillJobRecords([
      created,
      event(
        "ConversationDistillJobObsoleted",
        { job_id: JOB_ID, reason: "superseded_context" },
        LATER,
      ),
    ]);
    expect(job).toMatchObject({
      skip_reason: "superseded_context",
      state: "skipped",
    });
  });

  it.each(["utterances_purged", "key_reset"])(
    "fail an unfinished job abandoned for %s, dropping its lease",
    (reason) => {
      const awaitingFinalize = event(
        "ConversationDistillJobAwaitingFinalize",
        generation,
      );
      for (const [records, leaseGeneration] of [
        [[created], 0],
        [[created, leased], 1],
        [[created, leased, awaitingFinalize], 1],
      ] as const) {
        const [job] = reduceConversationDistillJobRecords([
          ...records,
          abandoned(reason, LATER, leaseGeneration),
        ]);
        expect(job).toMatchObject({
          last_error: reason,
          lease_generation: leaseGeneration,
          state: "failed",
        });
        expect(job).not.toHaveProperty("lease_token_hash");
        expect(job).not.toHaveProperty("lease_expires_at");
      }
    },
  );

  it("fold an abandon at its time, before a later event of the job", () => {
    // Before lease_generation was on the payload, the abandon sorted after
    // every generation-bearing event, so this later redistill was applied
    // first, to an unfinished job, and the log was refused.
    const [job] = reduceConversationDistillJobRecords([
      event(
        "ConversationDistillJobRedistillRequested",
        { ...generation, distillation_key: KEY },
        EXPIRY,
      ),
      abandoned("key_reset", LATER, 1),
      leased,
      created,
    ]);
    expect(job).toMatchObject({ last_error: null, state: "pending" });
  });

  it.each<[string, readonly CanonicalJsonlRecord[], CanonicalJsonlRecord]>([
    [
      "a lease expiry",
      [created, leased],
      event("ConversationDistillJobLeaseExpired", generation, EXPIRY),
    ],
    [
      "a revoked lease",
      [
        created,
        leased,
        event("ConversationDistillJobAwaitingFinalize", generation, LATER),
      ],
      event("ConversationDistillJobLeaseRevoked", generation, EXPIRY),
    ],
    [
      "a retry",
      [
        created,
        leased,
        event(
          "ConversationDistillJobFailed",
          {
            ...generation,
            failure_kind: "model",
            last_error: "model unavailable",
            next_retry_at: null,
          },
          LATER,
        ),
      ],
      event(
        "ConversationDistillJobRedistillRequested",
        { ...generation, distillation_key: KEY },
        EXPIRY,
      ),
    ],
  ])(
    "fold an abandon recorded at the same time as %s after it, in either order",
    (_name, before, same) => {
      const abandon = abandoned("utterances_purged", EXPIRY, 1);
      for (const records of [
        [...before, same, abandon],
        [...before, abandon, same],
      ]) {
        expect(reduceConversationDistillJobRecords(records)).toEqual([
          expect.objectContaining({
            last_error: "utterances_purged",
            state: "failed",
          }),
        ]);
      }
    },
  );

  it("refuse a worker finishing a job after it was abandoned", () => {
    expect(() =>
      reduceConversationDistillJobRecords([
        created,
        leased,
        abandoned("utterances_purged", LATER, 1),
        succeeded(EXPIRY),
      ]),
    ).toThrow("has no active lease");
  });

  it.each<[string, readonly CanonicalJsonlRecord[]]>([
    ["failed", [created, abandoned("key_reset")]],
    ["done", [created, leased, succeeded()]],
    [
      "skipped",
      [
        created,
        leased,
        event(
          "ConversationDistillJobSkipped",
          { ...generation, skip_reason: "one_off_request" },
          LATER,
        ),
      ],
    ],
  ])("refuse abandoning or superseding a %s job", (_state, records) => {
    const generationNow = records.includes(leased) ? 1 : 0;
    expect(() =>
      reduceConversationDistillJobRecords([
        ...records,
        abandoned("key_reset", EXPIRY, generationNow),
      ]),
    ).toThrow("only unfinished jobs can be abandoned");
    expect(() =>
      reduceConversationDistillJobRecords([
        ...records,
        event(
          "ConversationDistillJobObsoleted",
          { job_id: JOB_ID, reason: "superseded_context" },
          EXPIRY,
        ),
      ]),
    ).toThrow("only unfinished jobs can be superseded");
  });

  it.each([
    ["an unknown reason", { reason: "expired" }],
    ["a stale generation", { lease_generation: 1 }],
    ["an extra field", { note: "x" }],
  ])("refuse an abandon with %s", (_name, change) => {
    expect(() =>
      reduceConversationDistillJobRecords([
        created,
        event("ConversationDistillJobAbandoned", {
          job_id: JOB_ID,
          lease_generation: 0,
          reason: "key_reset",
          ...change,
        }),
      ]),
    ).toThrow(/DISTILL_JOB_(EVENT|TRANSITION)_INVALID/u);
  });

  it("refuse a superseding key on an obsolete record", () => {
    expect(() =>
      reduceConversationDistillJobRecords([
        created,
        event("ConversationDistillJobObsoleted", {
          job_id: JOB_ID,
          reason: "superseded_context",
          superseded_by_distillation_key: KEY,
        }),
      ]),
    ).toThrow("DISTILL_JOB_EVENT_INVALID");
  });

  it("retry a failed job with the same key through a redistill request", () => {
    const [job] = reduceConversationDistillJobRecords([
      created,
      leased,
      event(
        "ConversationDistillJobFailed",
        {
          ...generation,
          failure_kind: "model",
          last_error: "model unavailable",
          next_retry_at: null,
        },
        LATER,
      ),
      event(
        "ConversationDistillJobRedistillRequested",
        { ...generation, distillation_key: KEY },
        EXPIRY,
      ),
    ]);
    expect(job).toMatchObject({ last_error: null, state: "pending" });
  });

  it("allow one job per store, cluster, and key", () => {
    expect(() =>
      reduceConversationDistillJobRecords([
        created,
        event("ConversationDistillJobCreated", {
          ...createdPayload,
          job_id: OTHER_JOB_ID,
        }),
      ]),
    ).toThrow("already has a job");
    expect(conversationJobUniqueKey(createdPayload)).toBe(
      JSON.stringify(["R_repo", createdPayload.cluster_id, KEY]),
    );
  });

  it("validate records before they are written", () => {
    const record = createConversationDistillJobEventRecord({
      eventId: "evt_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      payload: { job_id: JOB_ID, lease_generation: 0, reason: "key_reset" },
      recordedAt: LATER,
      transactionId: "txn_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      type: "ConversationDistillJobAbandoned",
    });
    expect(record).toMatchObject({
      record_type: "ConversationDistillJobAbandoned",
      schema_version: 1,
    });
    expect(() =>
      createConversationDistillJobEventRecord({
        eventId: "evt_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        payload: { job_id: JOB_ID, reason: "superseded_context", extra: 1 },
        recordedAt: LATER,
        transactionId: "txn_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        type: "ConversationDistillJobObsoleted",
      }),
    ).toThrow();
  });

  it("apply the shared lifecycle rules to the job snapshot", () => {
    const [job] = reduceConversationDistillJobRecords([created]);
    expect(() =>
      ConversationDistillJobSchema.parse({ ...job, state: "processing" }),
    ).toThrow("processing jobs require an active lease");
    expect(() =>
      ConversationDistillJobSchema.parse({
        ...job,
        skip_reason: "one_off_request",
      }),
    ).toThrow("pending jobs must not have skip_reason");
    expect(() =>
      ConversationDistillJobSchema.parse({ ...job, state: "failed" }),
    ).toThrow("failed jobs require last_error");
  });

  it("project beside the review jobs without mixing them", () => {
    const domain = reduceDomainRecords([created, leased]);
    expect(domain.distillJobs).toEqual([]);
    expect(domain.conversationJobs).toHaveLength(1);
    expect(() =>
      reduceDomainRecords([
        event("ConversationDistillJobSucceeded", generation),
      ]),
    ).toThrow(/Invalid ConversationDistillJobSucceeded projection record/u);
  });
});

function event(
  type: string,
  payload: unknown,
  recordedAt = START,
): CanonicalJsonlRecord {
  return {
    record_id: "evt_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    record_type: type,
    recorded_at: recordedAt,
    payload,
    schema_version: 1,
    transaction_id: "txn_01ARZ3NDEKTSV4RRFFQ69G5FAV",
  };
}
