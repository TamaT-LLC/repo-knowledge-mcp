import { describe, expect, it } from "vitest";

import {
  ExtractSubmissionReceiptSchema,
  FinalizeSubmissionReceiptSchema,
} from "../src/domain-schemas.js";
import {
  awaitingMergeDecision,
  extractReceiptsForJob,
  type ExtractReceipt,
} from "../src/extract-receipt.js";

const JOB_ID = "job_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const OTHER_JOB_ID = "job_01ARZ3NDEKTSV4RRFFQ69G5FAW";
const BASE = {
  committed_at: "2026-08-06T12:00:00.000Z",
  receipt_id: "rcpt_01ARZ3NDEKTSV4RRFFQ69G5FAV",
  request_sha256: `sha256:${"a".repeat(64)}`,
  submission_id: "submission-1",
};

describe("extractReceiptsForJob", () => {
  it("keeps this job's extract receipts and drops the finalize phase", () => {
    const wanted = skipped(JOB_ID);
    const finalized = FinalizeSubmissionReceiptSchema.parse({
      ...BASE,
      job_id: JOB_ID,
      phase: "finalize",
      stable_response: {
        accepted: true,
        created_proposed: [],
        merged_evidence: [],
        revision_proposals: [],
      },
    });

    expect(
      extractReceiptsForJob([skipped(OTHER_JOB_ID), finalized, wanted], JOB_ID),
    ).toEqual([wanted]);
  });
});

describe("awaitingMergeDecision", () => {
  it("returns a receipt whose candidates still need a decision", () => {
    const receipt = ExtractSubmissionReceiptSchema.parse({
      ...BASE,
      job_id: JOB_ID,
      phase: "extract",
      stable_response: {
        candidates: [
          {
            candidate: {
              category: "architecture",
              confidence: 0.9,
              detail: "Keep one owner for each write.",
              evidence_comment_ids: ["comment-1"],
              rule: "Use one writer.",
              scope: ["src/**"],
              severity: "should",
            },
            candidate_id: "cand_01ARZ3NDEKTSV4RRFFQ69G5FAV",
          },
        ],
        state: "merge_decision_required",
      },
    });

    expect(awaitingMergeDecision(receipt)).toEqual(receipt);
  });

  it("returns null once the extract ended without candidates", () => {
    expect(awaitingMergeDecision(skipped(JOB_ID))).toBeNull();
  });
});

function skipped(jobId: string): ExtractReceipt {
  return ExtractSubmissionReceiptSchema.parse({
    ...BASE,
    job_id: jobId,
    phase: "extract",
    stable_response: {
      skip_reason: "typo",
      staled_knowledge_ids: [],
      state: "skipped",
      withdrawn_evidence_ids: [],
    },
  });
}
