import type {
  ExtractStableResponse,
  SubmissionReceipt,
} from "./domain-schemas.js";

export type ExtractReceipt = Extract<
  SubmissionReceipt,
  { readonly phase: "extract" }
>;

/** An extract receipt whose candidates still await a merge decision. */
export type MergeDecisionExtractReceipt = ExtractReceipt & {
  readonly stable_response: Extract<
    ExtractStableResponse,
    { readonly state: "merge_decision_required" }
  >;
};

export function extractReceiptsForJob(
  receipts: readonly SubmissionReceipt[],
  jobId: string,
): ExtractReceipt[] {
  return receipts
    .filter((receipt) => receipt.phase === "extract")
    .filter((receipt) => receipt.job_id === jobId);
}

/** The receipt when it awaits a merge decision, or null once it is terminal. */
export function awaitingMergeDecision(
  receipt: ExtractReceipt,
): MergeDecisionExtractReceipt | null {
  return receipt.stable_response.state === "merge_decision_required"
    ? { ...receipt, stable_response: receipt.stable_response }
    : null;
}
