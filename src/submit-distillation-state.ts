import { canonicalizeJson, compareCodeUnits } from "./canonical.js";
import { computeTrustPolicyDigest } from "./config.js";
import {
  DistillationOutputSchema,
  JobIdSchema,
  NonEmptyStringSchema,
  RepoKnowledgeConfigSchema,
  Sha256DigestSchema,
  type CommentObservation,
  type DistillJob,
  type DistilledCandidate,
  type ExtractCandidate,
  type FinalizeStableResponse,
  type SubmissionReceipt,
  type ThreadObservation,
} from "./domain-schemas.js";
import { candidateEvidenceIssue } from "./canonical-finalize-plan.js";
import { CanonicalFinalizeError } from "./canonical-finalize-service.js";
import {
  DISTILLATION_OUTPUT_SCHEMA_DIGEST,
  DISTILLATION_OUTPUT_SCHEMA_VERSION,
} from "./distillation-prompt.js";
import {
  awaitingMergeDecision,
  extractReceiptsForJob,
  type ExtractReceipt,
} from "./extract-receipt.js";
import type { FinalizeContext } from "./finalize-guard.js";
import {
  HostAssistedDistillationError,
  computeCandidateSetSha256,
} from "./host-assisted-distillation-service.js";
import { MergeClassifierError } from "./merge-classifier.js";
import type { DistillationProvenance } from "./provider-distillation-service.js";
import {
  RequestIntegrityError,
  computeRequestSha256,
  type PhaseRequest,
} from "./request-integrity.js";
import { hashFinalizeToken } from "./runtime-finalize-context-store.js";
import type { CanonicalProjectionSnapshot } from "./sqlite-projection.js";

import {
  type SubmitExtractRequest,
  type SubmitFinalizeRequest,
  type SubmitDistillationContextOptions,
  type SubmitDistillationErrorCode,
  SubmitDistillationError,
  type OperationTime,
  type FinalizeReceiptMiss,
  type ParsedFinalizeRequest,
  type ValidatedSubmitDistillationContext,
  type SkipLifecyclePlan,
} from "./submit-distillation-types.js";

export function parseFinalizeRequest(
  request: SubmitFinalizeRequest,
): ParsedFinalizeRequest {
  try {
    if (request.phase !== "finalize" || request.request_schema_version !== 1) {
      throw new TypeError(
        "phase must be finalize and request_schema_version must be 1",
      );
    }
    NonEmptyStringSchema.parse(request.submission_id);
    NonEmptyStringSchema.parse(request.lease_token);
    NonEmptyStringSchema.parse(request.finalize_token);
    if (
      !Number.isSafeInteger(request.lease_generation) ||
      request.lease_generation < 1
    ) {
      throw new TypeError("lease_generation must be a positive safe integer");
    }
    if (!Array.isArray(request.decisions)) {
      throw new TypeError("decisions must be an array");
    }
    return {
      candidateSetSha256: rawSha256(
        request.candidate_set_sha256,
        "candidate_set_sha256",
      ),
      jobId: JobIdSchema.parse(request.job_id),
      leaseGeneration: request.lease_generation,
    };
  } catch (error) {
    throw submitError(
      "FINALIZE_REQUEST_INVALID",
      "the finalize request envelope is invalid",
      error,
    );
  }
}

/** The receipt of this same request; the ID cannot serve another one. */
function committedSubmission<Phase extends SubmissionReceipt["phase"]>(
  snapshot: CanonicalProjectionSnapshot,
  submissionId: string,
  phase: Phase,
  requestSha256: string,
): Extract<SubmissionReceipt, { readonly phase: Phase }> | undefined {
  const receipt = snapshot.domain.submissionReceipts.find(
    (candidate) => candidate.submission_id === submissionId,
  );
  if (receipt === undefined) return undefined;
  if (receipt.phase !== phase || receipt.request_sha256 !== requestSha256) {
    throw new RequestIntegrityError(
      "IDEMPOTENCY_KEY_REUSED",
      "submission_id was already committed for a different request",
    );
  }
  return receipt as Extract<SubmissionReceipt, { readonly phase: Phase }>;
}

export function findFinalizeReceiptReplay(
  snapshot: CanonicalProjectionSnapshot,
  submissionId: string,
  jobId: string,
  requestSha256: string,
): FinalizeStableResponse | undefined {
  const bySubmission = committedSubmission(
    snapshot,
    submissionId,
    "finalize",
    requestSha256,
  );
  if (bySubmission !== undefined) return bySubmission.stable_response;

  const phaseReceipt = snapshot.domain.submissionReceipts.find(
    (
      receipt,
    ): receipt is Extract<SubmissionReceipt, { readonly phase: "finalize" }> =>
      receipt.job_id === jobId && receipt.phase === "finalize",
  );
  if (phaseReceipt === undefined) return undefined;
  if (phaseReceipt.request_sha256 !== requestSha256) {
    throw submitError(
      "PHASE_ALREADY_COMMITTED",
      `finalize was already committed for job ${jobId}`,
    );
  }
  return phaseReceipt.stable_response;
}

/** The committed extract receipt this request replays, if there is one. */
export function findExtractReceiptReplay(
  snapshot: CanonicalProjectionSnapshot,
  submissionId: string,
  requestedJobId: string,
  requestSha256: string,
): ExtractReceipt | undefined {
  const bySubmission = committedSubmission(
    snapshot,
    submissionId,
    "extract",
    requestSha256,
  );
  if (bySubmission !== undefined) return bySubmission;

  const jobId = JobIdSchema.parse(requestedJobId);
  const phaseReceipt = extractReceiptsForJob(
    snapshot.domain.submissionReceipts,
    jobId,
  )[0];
  if (phaseReceipt === undefined) return undefined;
  if (phaseReceipt.request_sha256 !== requestSha256) {
    throw submitError(
      "PHASE_ALREADY_COMMITTED",
      `extract was already committed for job ${jobId}`,
    );
  }
  return phaseReceipt;
}

export function requiredExtractCandidateReceipt(
  snapshot: CanonicalProjectionSnapshot,
  jobId: string,
): FinalizeReceiptMiss["extractReceipt"] {
  const [receipt, ...others] = extractReceiptsForJob(
    snapshot.domain.submissionReceipts,
    jobId,
  );
  if (receipt === undefined || others.length > 0) {
    throw submitError(
      "FINALIZE_REQUEST_INVALID",
      `job ${jobId} does not have exactly one canonical extract receipt`,
    );
  }
  const awaiting = awaitingMergeDecision(receipt);
  if (awaiting === null) {
    throw submitError(
      "FINALIZE_REQUEST_INVALID",
      `job ${jobId} has a terminal extract receipt and cannot be finalized`,
    );
  }
  return awaiting;
}

export function validateFinalizeRuntimeBinding(
  parsed: ParsedFinalizeRequest,
  context: FinalizeContext,
  extractReceipt: FinalizeReceiptMiss["extractReceipt"],
  finalizeToken: string,
): void {
  if (context.token_hash !== hashFinalizeToken(finalizeToken)) {
    throw submitError(
      "UNKNOWN_FINALIZE_TOKEN",
      "the runtime finalize context has an inconsistent token binding",
    );
  }
  const candidateSetSha256 = computeCandidateSetSha256(
    extractReceipt.stable_response.candidates,
  );
  if (
    parsed.jobId !== context.job_id ||
    parsed.jobId !== extractReceipt.job_id ||
    parsed.leaseGeneration !== context.lease_generation ||
    parsed.candidateSetSha256 !== context.candidate_set_sha256 ||
    parsed.candidateSetSha256 !== candidateSetSha256 ||
    context.request_sha256 !== extractReceipt.request_sha256
  ) {
    throw submitError(
      "FINALIZE_REQUEST_INVALID",
      "the finalize request is not bound to its extract receipt, lease generation, and candidate set",
    );
  }
}

export function validateDistillationContext(
  input: SubmitDistillationContextOptions,
): ValidatedSubmitDistillationContext {
  const config = RepoKnowledgeConfigSchema.parse(input.config);
  return {
    config,
    model: NonEmptyStringSchema.parse(input.model ?? "mcp-host"),
    outputSchemaDigest: Sha256DigestSchema.parse(
      input.outputSchemaDigest ?? DISTILLATION_OUTPUT_SCHEMA_DIGEST,
    ),
    outputSchemaVersion: NonEmptyStringSchema.parse(
      input.outputSchemaVersion ?? DISTILLATION_OUTPUT_SCHEMA_VERSION,
    ),
    promptDigest: Sha256DigestSchema.parse(input.promptDigest),
    promptVersion: NonEmptyStringSchema.parse(input.promptVersion),
    provider: NonEmptyStringSchema.parse(input.provider ?? "host-assisted"),
    repositoryContext: JSON.parse(
      canonicalizeJson(input.repositoryContext),
    ) as unknown,
    trustPolicyDigest: computeTrustPolicyDigest(config.trust),
  };
}

export function finalizeProvenance(
  context: ValidatedSubmitDistillationContext,
  distillationKey: string,
): DistillationProvenance {
  return {
    distillation_key: distillationKey,
    model: context.model,
    output_schema_digest: context.outputSchemaDigest,
    output_schema_version: context.outputSchemaVersion,
    prompt_digest: context.promptDigest,
    prompt_version: context.promptVersion,
    provider: context.provider,
    trust_policy_digest: context.trustPolicyDigest,
  };
}

export function translateFinalizeError(error: unknown): Error {
  if (error instanceof SubmitDistillationError) return error;
  if (error instanceof HostAssistedDistillationError) {
    return submitError(
      error.code === "DISTILLATION_CONTEXT_CHANGED"
        ? "DISTILLATION_CONTEXT_CHANGED"
        : "DISTILLATION_SOURCE_CHANGED",
      error.message,
      error,
    );
  }
  if (error instanceof MergeClassifierError) {
    return submitError(
      "FINALIZE_REQUEST_INVALID",
      "the finalize decisions are incomplete, duplicated, or target an invalid match",
      error,
    );
  }
  if (error instanceof CanonicalFinalizeError) {
    if (error.code === "FINALIZE_REQUEST_INVALID") {
      return submitError("FINALIZE_REQUEST_INVALID", error.message, error);
    }
    if (
      error.code === "CURRENT_SNAPSHOT_INCOMPLETE" ||
      error.code === "DISTILLATION_CONTEXT_CHANGED" ||
      error.code === "DISTILLATION_SOURCE_CHANGED" ||
      error.code === "EVIDENCE_COMMENTS_INVALID" ||
      error.code === "JOB_CONTEXT_MISMATCH"
    ) {
      return submitError(error.code, error.message, error);
    }
  }
  return error instanceof Error ? error : new Error(String(error));
}

export function parseExtractOutput(request: SubmitExtractRequest) {
  try {
    if (request.phase !== "extract" || request.request_schema_version !== 1) {
      throw new TypeError(
        "phase must be extract and request_schema_version must be 1",
      );
    }
    return DistillationOutputSchema.parse({
      candidates: request.candidates,
      skip_reason: request.skip_reason,
    });
  } catch (error) {
    throw submitError(
      "EXTRACT_REQUEST_INVALID",
      "candidate payload and skip_reason are inconsistent or invalid",
      error,
    );
  }
}

export function canonicalRequestDigest(request: PhaseRequest): string {
  return Sha256DigestSchema.parse(`sha256:${computeRequestSha256(request)}`);
}

function rawSha256(value: string, field: string): string {
  if (!/^[a-f0-9]{64}$/u.test(value)) {
    throw new TypeError(`${field} must be a lowercase hexadecimal SHA-256`);
  }
  return value;
}

export function sortCandidates(
  candidates: readonly DistilledCandidate[],
): DistilledCandidate[] {
  return [...candidates].sort((left, right) =>
    compareCodeUnits(canonicalizeJson(left), canonicalizeJson(right)),
  );
}

export function validateCandidateEvidenceComments(
  candidates: readonly ExtractCandidate[],
  thread: ThreadObservation,
  comments: readonly CommentObservation[],
): void {
  const issue = candidateEvidenceIssue(candidates, thread, comments);
  if (issue !== null) throw submitError("EVIDENCE_COMMENTS_INVALID", issue);
}

export function emptySkipLifecycle(): SkipLifecyclePlan {
  return {
    fileWrites: [],
    records: [],
    staledKnowledgeIds: [],
    withdrawnEvidenceIds: [],
  };
}

export function operationTime(now: () => Date, job: DistillJob): OperationTime {
  const timestamp = now().getTime();
  if (!Number.isFinite(timestamp)) {
    throw submitError(
      "EXTRACT_REQUEST_INVALID",
      "now() returned an invalid Date",
    );
  }
  const monotonicTimestamp = Math.max(timestamp, Date.parse(job.updated_at));
  return {
    recordedAt: new Date(monotonicTimestamp).toISOString(),
    timestamp: monotonicTimestamp,
  };
}

export function canonicalEventPath(value: string): string {
  const segments = value.split("/");
  if (
    !value.startsWith("events/") ||
    !value.endsWith(".jsonl") ||
    value.includes("\\") ||
    value.includes("\0") ||
    segments.some(
      (segment) => segment.length === 0 || segment === "." || segment === "..",
    )
  ) {
    throw new TypeError("event path must be a safe events/**/*.jsonl path");
  }
  return value;
}

export function submitError(
  code: SubmitDistillationErrorCode,
  message: string,
  cause?: unknown,
): SubmitDistillationError {
  return new SubmitDistillationError(
    code,
    message,
    cause === undefined ? undefined : { cause },
  );
}
