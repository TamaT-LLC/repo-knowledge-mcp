import { sortAndDedupeStrings } from "./canonical.js";
import type { CanonicalJsonlRecord } from "./canonical-jsonl.js";
import {
  CanonicalTransactionStore,
  type CanonicalTransactionRequest,
} from "./canonical-transaction-store.js";
import {
  ExtractStableResponseSchema,
  ExtractSubmissionReceiptSchema,
  FinalizeSubmissionReceiptSchema,
  JobIdSchema,
  KnowledgeEvidenceSchema,
  NonEmptyStringSchema,
  RepositoryIdSchema,
  Sha256DigestSchema,
  type DistillJob,
  type ExtractCandidate,
  type FinalizeStableResponse,
  type SkipReason,
  type SubmissionReceipt,
  type ThreadObservation,
} from "./domain-schemas.js";
import {
  DISTILLATION_JOB_AWAITING_FINALIZE,
  DISTILLATION_JOB_SKIPPED,
  applyDistillationJobRecord,
  createDistillationJobEventRecord,
} from "./distill-job-state.js";
import {
  DISTILL_JOB_EVENT_PATH,
  DistillJobCoordinatorError,
  assertCurrentDistillJobLease,
} from "./distill-job-coordinator.js";
import {
  CanonicalFinalizeError,
  CanonicalFinalizeService,
  EVIDENCE_EVENT_PATH,
  type CanonicalFinalizeMutationPlan,
} from "./canonical-finalize-service.js";
import { isDefinitiveNonKnowledge } from "./evidence-policy.js";
import {
  computeCandidateSetSha256,
  resolveHostAssistedDistillationSource,
} from "./host-assisted-distillation-service.js";
import type { ExtractReceipt } from "./extract-receipt.js";
import { createDomainId } from "./ids.js";
import {
  createMergeCandidateSearchPlan,
  resolveMergeCandidateSearch,
  type MergeCandidateSearchPlan,
} from "./merge-candidate-service.js";
import {
  currentPullRequestSnapshotId,
  snapshotContainsThread,
} from "./pull-request-snapshot-view.js";
import {
  RuntimeFinalizeContextStore,
  RuntimeFinalizeContextStoreError,
} from "./runtime-finalize-context-store.js";
import type {
  CanonicalKnowledgeSearchView,
  CanonicalProjectionSnapshot,
} from "./sqlite-projection.js";
import { TrustedHumanAutoActivationPolicy } from "./trusted-human-auto-activation-policy.js";

import {
  SUBMISSION_EVENT_PATH,
  type SubmitExtractRequest,
  type SubmitExtractMergeResponse,
  type SubmitExtractResponse,
  type SubmitFinalizeRequest,
  type SubmitDistillationServiceOptions,
  SubmitDistillationError,
  type ExtractContext,
  type AuthorizedFinalizeJob,
  type ExtractOutcome,
  type FinalizeAttempt,
  type FinalizeMatchChanged,
  type FinalizeReceiptLookup,
  type FinalizeLockedResult,
  type ValidatedSubmitDistillationContext,
  type SkipLifecyclePlan,
} from "./submit-distillation-types.js";
import {
  parseFinalizeRequest,
  findExtractReceiptReplay,
  findFinalizeReceiptReplay,
  requiredExtractCandidateReceipt,
  validateFinalizeRuntimeBinding,
  validateDistillationContext,
  finalizeProvenance,
  translateFinalizeError,
  parseExtractOutput,
  canonicalRequestDigest,
  sortCandidates,
  validateCandidateEvidenceComments,
  currentActiveEvidence,
  staleKnowledgeFileWrites,
  isAutomaticStaleCandidate,
  emptySkipLifecycle,
  operationTime,
  compareComments,
  canonicalEventPath,
  submitError,
} from "./submit-distillation-state.js";

export {
  SUBMISSION_EVENT_PATH,
  type SubmitExtractRequest,
  type SubmitExtractMergeResponse,
  type SubmitExtractResponse,
  type SubmitFinalizeRequest,
  type SubmitFinalizeRetryResponse,
  type SubmitDistillationContextOptions,
  type SubmitDistillationServiceOptions,
  type SubmitDistillationErrorCode,
  SubmitDistillationError,
} from "./submit-distillation-types.js";

/**
 * Commits host-assisted extract submissions and rehydrates their ephemeral
 * finalize authorization from canonical receipts. Plaintext handles never
 * enter a canonical transaction or the SQLite projection.
 */
export class SubmitDistillationService {
  readonly finalizeContexts: RuntimeFinalizeContextStore;

  private readonly canonicalFinalizer: CanonicalFinalizeService;
  private readonly candidateLimit: number | undefined;
  private readonly distillationContext:
    | ValidatedSubmitDistillationContext
    | undefined;
  private readonly evidenceEventPath: string;
  private readonly jobEventPath: string;
  private readonly nextCandidateId: (timestamp: number) => string;
  private readonly nextEventId: (timestamp: number) => string;
  private readonly nextReceiptId: (timestamp: number) => string;
  private readonly nextTransactionId: (timestamp: number) => string;
  private readonly now: () => Date;
  private readonly repoId: string;
  private readonly repository: CanonicalTransactionStore;
  private readonly submissionEventPath: string;

  constructor(options: SubmitDistillationServiceOptions) {
    this.repoId = RepositoryIdSchema.parse(options.repoId);
    this.repository = options.repository;
    this.candidateLimit = options.candidateLimit;
    this.evidenceEventPath = canonicalEventPath(
      options.evidenceEventPath ?? EVIDENCE_EVENT_PATH,
    );
    this.jobEventPath = canonicalEventPath(
      options.jobEventPath ?? DISTILL_JOB_EVENT_PATH,
    );
    this.submissionEventPath = canonicalEventPath(
      options.submissionEventPath ?? SUBMISSION_EVENT_PATH,
    );
    this.now = options.now ?? (() => new Date());
    this.nextCandidateId =
      options.nextCandidateId ??
      ((timestamp) => createDomainId("candidate", timestamp));
    this.nextEventId =
      options.nextEventId ??
      ((timestamp) => createDomainId("event", timestamp));
    this.nextReceiptId =
      options.nextReceiptId ??
      ((timestamp) => createDomainId("receipt", timestamp));
    this.nextTransactionId =
      options.nextTransactionId ??
      ((timestamp) => createDomainId("transaction", timestamp));
    this.distillationContext =
      options.distillationContext === undefined
        ? undefined
        : validateDistillationContext(options.distillationContext);
    this.finalizeContexts =
      options.finalizeContexts ??
      new RuntimeFinalizeContextStore({ now: this.now });
    this.canonicalFinalizer = new CanonicalFinalizeService({
      ...(this.distillationContext === undefined
        ? {}
        : {
            autoActivationPolicy: new TrustedHumanAutoActivationPolicy({
              config: this.distillationContext.config,
            }),
          }),
      ...(this.candidateLimit === undefined
        ? {}
        : { candidateLimit: this.candidateLimit }),
      evidenceEventPath: this.evidenceEventPath,
      jobEventPath: this.jobEventPath,
      now: this.now,
      repoId: this.repoId,
      repository: this.repository,
    });
  }

  async submitExtract(
    request: SubmitExtractRequest,
  ): Promise<SubmitExtractResponse> {
    const submissionId = NonEmptyStringSchema.parse(request.submission_id);
    const requestSha256 = canonicalRequestDigest(request);
    const receipt = await this.repository.runLockedMutation<ExtractReceipt>(
      (snapshot) => {
        // Receipt lookup deliberately precedes lease, job, source, and candidate
        // validation so a committed request remains recoverable after expiry.
        const replay = findExtractReceiptReplay(
          snapshot,
          submissionId,
          request.job_id,
          requestSha256,
        );
        return replay === undefined
          ? this.planExtractCommit(
              snapshot,
              request,
              submissionId,
              requestSha256,
            )
          : { transaction: null, value: replay };
      },
    );

    if (receipt.stable_response.state === "skipped") {
      return receipt.stable_response;
    }
    return this.rehydrateExtract(receipt, request);
  }

  private planExtractCommit(
    snapshot: CanonicalProjectionSnapshot,
    request: SubmitExtractRequest,
    submissionId: string,
    requestSha256: string,
  ): {
    readonly transaction: CanonicalTransactionRequest;
    readonly value: ExtractReceipt;
  } {
    const output = parseExtractOutput(request);
    const context = this.currentContext(snapshot, request, "processing");
    const { recordedAt, timestamp } = context.operation;
    const transactionId = this.nextTransactionId(timestamp);
    const receiptId = this.nextReceiptId(timestamp);
    const outcome =
      output.candidates.length === 0
        ? this.planSkippedExtract(
            snapshot,
            context,
            output.skip_reason!,
            transactionId,
          )
        : this.planCandidateExtract(context, output.candidates, transactionId);
    applyDistillationJobRecord(context.job, outcome.jobRecord);
    const receipt = ExtractSubmissionReceiptSchema.parse({
      committed_at: recordedAt,
      job_id: context.job.job_id,
      phase: "extract",
      receipt_id: receiptId,
      request_sha256: requestSha256,
      stable_response: outcome.stableResponse,
      submission_id: submissionId,
    });
    return {
      transaction: {
        appendRecords: [
          ...outcome.lifecycle.records,
          { record: outcome.jobRecord, targetPath: this.jobEventPath },
          {
            record: submissionReceiptRecord(receipt, transactionId),
            targetPath: this.submissionEventPath,
          },
        ],
        createdAt: recordedAt,
        fileWrites: outcome.lifecycle.fileWrites,
        transactionId,
      },
      value: receipt,
    };
  }

  private planSkippedExtract(
    snapshot: CanonicalProjectionSnapshot,
    context: ExtractContext,
    skipReason: SkipReason,
    transactionId: string,
  ): ExtractOutcome {
    const lifecycle = this.planSkipLifecycle(
      snapshot,
      context,
      skipReason,
      transactionId,
    );
    return {
      jobRecord: createDistillationJobEventRecord({
        eventId: this.nextEventId(context.operation.timestamp),
        payload: {
          job_id: context.job.job_id,
          lease_generation: context.job.lease_generation,
          skip_reason: skipReason,
        },
        recordedAt: context.operation.recordedAt,
        transactionId,
        type: DISTILLATION_JOB_SKIPPED,
      }),
      lifecycle,
      stableResponse: ExtractStableResponseSchema.parse({
        skip_reason: skipReason,
        staled_knowledge_ids: lifecycle.staledKnowledgeIds,
        state: "skipped",
        withdrawn_evidence_ids: lifecycle.withdrawnEvidenceIds,
      }),
    };
  }

  private planCandidateExtract(
    context: ExtractContext,
    extracted: Parameters<typeof sortCandidates>[0],
    transactionId: string,
  ): ExtractOutcome {
    const { candidates } = createMergeCandidateSearchPlan({
      ...(this.candidateLimit === undefined
        ? {}
        : { candidateLimit: this.candidateLimit }),
      candidates: sortCandidates(extracted).map((candidate) => ({
        candidate,
        candidate_id: this.nextCandidateId(context.operation.timestamp),
      })),
      repoId: this.repoId,
      threadId: context.thread.thread_id,
    });
    validateCandidateEvidenceComments(
      candidates,
      context.thread,
      context.comments,
    );
    return {
      jobRecord: createDistillationJobEventRecord({
        eventId: this.nextEventId(context.operation.timestamp),
        payload: {
          job_id: context.job.job_id,
          lease_generation: context.job.lease_generation,
        },
        recordedAt: context.operation.recordedAt,
        transactionId,
        type: DISTILLATION_JOB_AWAITING_FINALIZE,
      }),
      lifecycle: emptySkipLifecycle(),
      stableResponse: ExtractStableResponseSchema.parse({
        candidates,
        state: "merge_decision_required",
      }),
    };
  }

  async submitFinalize(
    request: SubmitFinalizeRequest,
  ): Promise<FinalizeStableResponse> {
    const submissionId = NonEmptyStringSchema.parse(request.submission_id);
    const requestSha256 = canonicalRequestDigest(request);
    const lookup = await this.lookupFinalizeReceipt(
      request.job_id,
      submissionId,
      requestSha256,
    );
    if (lookup.kind === "replay") return lookup.stableResponse;

    const parsed = parseFinalizeRequest(request);
    const runtimeContext = this.finalizeContexts.find(request.finalize_token);
    if (runtimeContext === undefined) {
      const lateReplay = await this.repository.runLockedMutation(
        (snapshot) => ({
          transaction: null,
          value: findFinalizeReceiptReplay(
            snapshot,
            submissionId,
            parsed.jobId,
            requestSha256,
          ),
        }),
      );
      if (lateReplay !== undefined) return lateReplay;
      throw submitError(
        "UNKNOWN_FINALIZE_TOKEN",
        "the finalize token is unknown, expired, or belongs to an earlier process",
      );
    }
    validateFinalizeRuntimeBinding(
      parsed,
      runtimeContext,
      lookup.extractReceipt,
      request.finalize_token,
    );
    const attempt: FinalizeAttempt = {
      distillationContext: this.requireDistillationContext(),
      extractReceipt: lookup.extractReceipt,
      parsed,
      request,
      requestSha256,
      runtimeContext,
      submissionId,
      threadId: lookup.threadId,
    };
    const result = await this.commitFinalize(attempt);
    switch (result.kind) {
      case "replay":
        return result.stableResponse;
      case "committed":
        this.finalizeContexts.remove(request.finalize_token);
        return result.stableResponse;
      case "match_changed":
        throw this.reissueForChangedMatches(attempt, result);
    }
  }

  private async lookupFinalizeReceipt(
    requestedJobId: string,
    submissionId: string,
    requestSha256: string,
  ): Promise<FinalizeReceiptLookup> {
    return this.repository.runLockedMutation<FinalizeReceiptLookup>(
      (snapshot) => {
        // This lookup intentionally precedes request token, lease, job-state,
        // and source validation. A durable success must replay after every
        // ephemeral authorization has expired or disappeared.
        const replay = findFinalizeReceiptReplay(
          snapshot,
          submissionId,
          requestedJobId,
          requestSha256,
        );
        if (replay !== undefined) {
          return {
            transaction: null,
            value: { kind: "replay", stableResponse: replay },
          };
        }

        const jobId = JobIdSchema.parse(requestedJobId);
        const extractReceipt = requiredExtractCandidateReceipt(snapshot, jobId);
        const job = snapshot.domain.distillJobs.find(
          (candidate) => candidate.job_id === jobId,
        );
        if (job === undefined || job.repo_id !== this.repoId) {
          throw submitError(
            "JOB_CONTEXT_MISMATCH",
            `job ${jobId} was not found in repository ${this.repoId}`,
          );
        }
        if (job.state === "done") {
          throw submitError(
            "JOB_ALREADY_FINALIZED",
            `job ${jobId} is finalized without a replayable receipt`,
          );
        }
        return {
          transaction: null,
          value: { extractReceipt, kind: "miss", threadId: job.thread_id },
        };
      },
    );
  }

  private async commitFinalize(
    attempt: FinalizeAttempt,
  ): Promise<FinalizeLockedResult> {
    const searchPlan = createMergeCandidateSearchPlan({
      ...(this.candidateLimit === undefined
        ? {}
        : { candidateLimit: this.candidateLimit }),
      candidates: attempt.extractReceipt.stable_response.candidates,
      repoId: this.repoId,
      threadId: attempt.threadId,
    });
    try {
      return await this.repository.runLockedKnowledgeSearchMutation<FinalizeLockedResult>(
        searchPlan.searchable.map((entry) => entry.request),
        (view) => {
          // Close the miss-to-commit race under the same lock. A concurrent
          // successful finalize wins and is replayed without another write.
          const replay = findFinalizeReceiptReplay(
            view.snapshot,
            attempt.submissionId,
            attempt.parsed.jobId,
            attempt.requestSha256,
          );
          return replay === undefined
            ? this.planFinalizeCommit(view, attempt)
            : {
                transaction: null,
                value: { kind: "replay", stableResponse: replay },
              };
        },
      );
    } catch (error) {
      throw translateFinalizeError(error);
    }
  }

  private planFinalizeCommit(
    view: CanonicalKnowledgeSearchView,
    attempt: FinalizeAttempt,
  ): {
    readonly transaction: CanonicalTransactionRequest | null;
    readonly value: FinalizeLockedResult;
  } {
    const authorized = this.authorizeFinalize(view.snapshot, attempt);
    let planned: CanonicalFinalizeMutationPlan;
    try {
      planned = this.planKnowledgeMutation(view, attempt, authorized);
    } catch (error) {
      if (
        error instanceof CanonicalFinalizeError &&
        error.code === "MERGE_CANDIDATES_CHANGED" &&
        error.currentSearch !== undefined
      ) {
        const { job, source } = authorized;
        return {
          transaction: null,
          value: {
            contentFingerprint: source.contentFingerprint,
            distillationKey: source.distillationKey,
            expiresAt: job.lease_expires_at!,
            kind: "match_changed",
            search: error.currentSearch,
            sourceSnapshotId: source.snapshotId,
          },
        };
      }
      throw error;
    }
    const { createdAt, transactionId } = planned.transaction;
    const receipt = FinalizeSubmissionReceiptSchema.parse({
      committed_at: createdAt,
      job_id: attempt.parsed.jobId,
      phase: "finalize",
      receipt_id: this.nextReceiptId(Date.parse(createdAt)),
      request_sha256: attempt.requestSha256,
      stable_response: planned.value,
      submission_id: attempt.submissionId,
    });
    return {
      transaction: {
        ...planned.transaction,
        appendRecords: [
          ...planned.transaction.appendRecords,
          {
            record: submissionReceiptRecord(receipt, transactionId),
            targetPath: this.submissionEventPath,
          },
        ],
      },
      value: { kind: "committed", stableResponse: planned.value },
    };
  }

  private planKnowledgeMutation(
    view: CanonicalKnowledgeSearchView,
    {
      distillationContext,
      extractReceipt,
      parsed,
      request,
      runtimeContext,
    }: FinalizeAttempt,
    { job, source }: AuthorizedFinalizeJob,
  ): CanonicalFinalizeMutationPlan {
    return this.canonicalFinalizer.planFinalizeMutation(
      {
        candidates: extractReceipt.stable_response.candidates,
        content_fingerprint: source.contentFingerprint,
        decisions: request.decisions,
        distillation_key: source.distillationKey,
        expected_match_set_digest: runtimeContext.match_set_digest,
        lease: {
          job_id: parsed.jobId,
          lease_generation: parsed.leaseGeneration,
          lease_token: request.lease_token,
        },
        provenance: finalizeProvenance(
          distillationContext,
          source.distillationKey,
        ),
        thread_id: job.thread_id,
      },
      view,
    );
  }

  /** Rechecks the lease, token, and source binding against the locked state. */
  private authorizeFinalize(
    snapshot: CanonicalProjectionSnapshot,
    attempt: FinalizeAttempt,
  ): AuthorizedFinalizeJob {
    const { parsed, request, runtimeContext } = attempt;
    const job = snapshot.domain.distillJobs.find(
      (candidate) => candidate.job_id === parsed.jobId,
    );
    if (
      job === undefined ||
      job.repo_id !== this.repoId ||
      job.thread_id !== attempt.threadId
    ) {
      throw submitError(
        "JOB_CONTEXT_MISMATCH",
        "the finalize job is not bound to the extracted repository and thread",
      );
    }
    if (job.state !== "awaiting_finalize") {
      throw submitError(
        job.state === "done" ? "JOB_ALREADY_FINALIZED" : "JOB_CONTEXT_MISMATCH",
        `job ${job.job_id} is not awaiting finalize`,
      );
    }
    const operation = operationTime(this.now, job);
    assertCurrentDistillJobLease(
      job,
      {
        job_id: parsed.jobId,
        lease_generation: parsed.leaseGeneration,
        lease_token: request.lease_token,
      },
      operation.timestamp,
    );
    if (Date.parse(runtimeContext.expires_at) <= operation.timestamp) {
      throw submitError(
        "UNKNOWN_FINALIZE_TOKEN",
        "the finalize token expired before canonical commit",
      );
    }
    return { job, source: this.unchangedSource(snapshot, job, attempt) };
  }

  /** Rebuilds the review source and rejects it if the token saw another one. */
  private unchangedSource(
    snapshot: CanonicalProjectionSnapshot,
    job: DistillJob,
    { distillationContext, runtimeContext }: FinalizeAttempt,
  ): AuthorizedFinalizeJob["source"] {
    const thread = snapshot.domain.threads.find(
      (candidate) =>
        candidate.repo_id === this.repoId &&
        candidate.thread_id === job.thread_id,
    );
    if (
      thread === undefined ||
      thread.content_fingerprint !== runtimeContext.content_fingerprint
    ) {
      throw submitError(
        "DISTILLATION_SOURCE_CHANGED",
        "the review source changed after the finalize token was issued",
      );
    }
    const source = resolveHostAssistedDistillationSource(snapshot, job, {
      outputSchemaDigest: distillationContext.outputSchemaDigest,
      promptDigest: distillationContext.promptDigest,
      repoId: this.repoId,
      repositoryContext: distillationContext.repositoryContext,
      trustPolicyDigest: distillationContext.trustPolicyDigest,
    });
    if (source.contentFingerprint !== runtimeContext.content_fingerprint) {
      throw submitError(
        "DISTILLATION_SOURCE_CHANGED",
        "the review source changed after the finalize token was issued",
      );
    }
    if (source.distillationKey !== runtimeContext.distillation_key) {
      throw submitError(
        "DISTILLATION_CONTEXT_CHANGED",
        "the prompt, schema, trust policy, or repository context changed",
      );
    }
    return source;
  }

  /** Swaps the spent token for one bound to the matches the caller must see. */
  private reissueForChangedMatches(
    { extractReceipt, parsed, request }: FinalizeAttempt,
    changed: FinalizeMatchChanged,
  ): SubmitDistillationError {
    let issued: ReturnType<RuntimeFinalizeContextStore["issue"]>;
    try {
      issued = this.finalizeContexts.issue({
        candidate_set_sha256: parsed.candidateSetSha256,
        content_fingerprint: changed.contentFingerprint,
        distillation_key: changed.distillationKey,
        expires_at: changed.expiresAt,
        job_id: parsed.jobId,
        lease_generation: parsed.leaseGeneration,
        match_set_digest: changed.search.match_set_digest,
        possible_matches: changed.search.possible_matches,
        request_sha256: extractReceipt.request_sha256,
        source_snapshot_id: changed.sourceSnapshotId,
      });
    } catch (error) {
      if (
        error instanceof RuntimeFinalizeContextStoreError &&
        error.code === "FINALIZE_CONTEXT_EXPIRED"
      ) {
        return submitError(
          "RESUME_REQUIRED",
          "the lease expired while refreshing changed merge candidates",
          error,
        );
      }
      throw error;
    }
    this.finalizeContexts.remove(request.finalize_token);
    return new SubmitDistillationError(
      "MERGE_CANDIDATES_CHANGED",
      "the possible match set changed; classify the latest matches and retry with a new submission_id",
      {
        retry: {
          candidate_set_sha256: parsed.candidateSetSha256,
          finalize_handle: issued.handle,
          match_set_digest: changed.search.match_set_digest,
          possible_matches: changed.search.possible_matches,
          state: "merge_decision_required",
        },
      },
    );
  }

  private requireDistillationContext(): ValidatedSubmitDistillationContext {
    if (this.distillationContext === undefined) {
      throw submitError(
        "FINALIZE_REQUEST_INVALID",
        "submit finalize requires host-assisted distillation context configuration",
      );
    }
    return this.distillationContext;
  }

  private async rehydrateExtract(
    receipt: ExtractReceipt,
    request: SubmitExtractRequest,
  ): Promise<SubmitExtractMergeResponse> {
    if (receipt.stable_response.state !== "merge_decision_required") {
      throw new TypeError("cannot rehydrate a terminal extract receipt");
    }
    const candidates = receipt.stable_response.candidates;
    // Only the job's immutable thread binding is taken from this preliminary
    // view. Job state, lease, source, evidence, and search results are all
    // revalidated together by runLockedKnowledgeSearchMutation below.
    const planningSnapshot = await this.repository.readSnapshot();
    const planningJob = planningSnapshot.domain.distillJobs.find(
      (candidate) => candidate.job_id === receipt.job_id,
    );
    if (planningJob === undefined || planningJob.repo_id !== this.repoId) {
      throw submitError(
        "JOB_CONTEXT_MISMATCH",
        `job ${receipt.job_id} was not found in repository ${this.repoId}`,
      );
    }
    const plan = createMergeCandidateSearchPlan({
      ...(this.candidateLimit === undefined
        ? {}
        : { candidateLimit: this.candidateLimit }),
      candidates,
      repoId: this.repoId,
      threadId: planningJob.thread_id,
    });

    try {
      return await this.repository.runLockedKnowledgeSearchMutation(
        plan.searchable.map((entry) => entry.request),
        (view) => ({
          transaction: null,
          value: this.reissueExtractHandle(
            receipt,
            candidates,
            request,
            plan,
            view,
          ),
        }),
      );
    } catch (error) {
      if (
        (error instanceof DistillJobCoordinatorError &&
          error.code === "STALE_LEASE") ||
        (error instanceof RuntimeFinalizeContextStoreError &&
          error.code === "FINALIZE_CONTEXT_EXPIRED")
      ) {
        throw submitError(
          "RESUME_REQUIRED",
          "the extract receipt is committed but its lease is no longer active; call prepare_distillation again",
          error,
        );
      }
      throw error;
    }
  }

  /** Binds a fresh finalize handle to the matches found under the lock. */
  private reissueExtractHandle(
    receipt: ExtractReceipt,
    candidates: readonly ExtractCandidate[],
    request: SubmitExtractRequest,
    plan: MergeCandidateSearchPlan,
    view: CanonicalKnowledgeSearchView,
  ): SubmitExtractMergeResponse {
    const context = this.currentContext(
      view.snapshot,
      request,
      "awaiting_finalize",
    );
    if (context.job.job_id !== receipt.job_id) {
      throw submitError(
        "JOB_CONTEXT_MISMATCH",
        "extract receipt is bound to a different job",
      );
    }
    validateCandidateEvidenceComments(
      candidates,
      context.thread,
      context.comments,
    );
    const matches = resolveMergeCandidateSearch(
      { ...plan, threadId: context.thread.thread_id },
      view,
    );
    const candidateSetSha256 = computeCandidateSetSha256(candidates);
    const issued = this.finalizeContexts.issue({
      candidate_set_sha256: candidateSetSha256,
      content_fingerprint: context.thread.content_fingerprint,
      distillation_key: context.job.distillation_key,
      expires_at: context.job.lease_expires_at!,
      job_id: context.job.job_id,
      lease_generation: context.job.lease_generation,
      match_set_digest: matches.match_set_digest,
      possible_matches: matches.possible_matches,
      request_sha256: receipt.request_sha256,
      source_snapshot_id: context.sourceSnapshotId,
    });
    return {
      candidate_set_sha256: candidateSetSha256,
      candidates,
      finalize_handle: issued.handle,
      match_set_digest: matches.match_set_digest,
      possible_matches: matches.possible_matches,
      state: "merge_decision_required",
    };
  }

  private currentContext(
    snapshot: CanonicalProjectionSnapshot,
    request: SubmitExtractRequest,
    expectedState: "awaiting_finalize" | "processing",
  ): ExtractContext {
    const jobId = JobIdSchema.parse(request.job_id);
    const job = snapshot.domain.distillJobs.find(
      (candidate) => candidate.job_id === jobId,
    );
    if (job === undefined || job.repo_id !== this.repoId) {
      throw submitError(
        "JOB_CONTEXT_MISMATCH",
        `job ${jobId} was not found in repository ${this.repoId}`,
      );
    }
    assertExpectedJobState(job, expectedState);
    const operation = operationTime(this.now, job);
    assertCurrentDistillJobLease(job, request, operation.timestamp);
    const fingerprint = Sha256DigestSchema.parse(request.thread_fingerprint);
    const thread = this.preparedThread(snapshot, job, fingerprint);
    const sourceSnapshotId = this.currentSourceSnapshotId(snapshot, thread);
    const comments = snapshot.domain.comments
      .filter(
        (comment) =>
          comment.thread_id === thread.thread_id &&
          comment.snapshot_id === sourceSnapshotId &&
          thread.comment_ids.includes(comment.comment_id),
      )
      .sort(compareComments);
    if (comments.length !== thread.comment_ids.length) {
      throw submitError(
        "CURRENT_SNAPSHOT_INCOMPLETE",
        `thread ${thread.thread_id} is missing current comments`,
      );
    }
    return {
      comments,
      job,
      operation,
      sourceSnapshotId,
      thread,
    };
  }

  private preparedThread(
    snapshot: CanonicalProjectionSnapshot,
    job: DistillJob,
    fingerprint: string,
  ): ThreadObservation {
    const thread = snapshot.domain.threads.find(
      (candidate) =>
        candidate.repo_id === this.repoId &&
        candidate.thread_id === job.thread_id,
    );
    if (thread === undefined) {
      throw submitError(
        "CURRENT_SNAPSHOT_INCOMPLETE",
        `thread ${job.thread_id} has no current observation`,
      );
    }
    if (thread.content_fingerprint !== fingerprint) {
      throw submitError(
        "DISTILLATION_SOURCE_CHANGED",
        "the review thread content changed after prepare",
      );
    }
    return thread;
  }

  /** The complete snapshot that holds the thread, if it is still the latest. */
  private currentSourceSnapshotId(
    snapshot: CanonicalProjectionSnapshot,
    thread: ThreadObservation,
  ): string {
    const source = snapshot.domain.pullRequestSnapshots.find(
      (candidate) =>
        candidate.snapshot_id === thread.snapshot_id &&
        candidate.repo_id === this.repoId &&
        candidate.pr_number === thread.pr_number &&
        snapshotContainsThread(candidate, thread.thread_id),
    );
    if (source === undefined) {
      throw submitError(
        "CURRENT_SNAPSHOT_INCOMPLETE",
        `thread ${thread.thread_id} is not bound to a complete snapshot`,
      );
    }
    const latestSnapshotId = currentPullRequestSnapshotId(
      snapshot,
      this.repoId,
      thread.pr_number,
    );
    if (latestSnapshotId !== null && latestSnapshotId !== source.snapshot_id) {
      throw submitError(
        "DISTILLATION_SOURCE_CHANGED",
        "the prepared review thread is no longer in the current PR snapshot",
      );
    }
    return source.snapshot_id;
  }

  private planSkipLifecycle(
    snapshot: CanonicalProjectionSnapshot,
    context: ExtractContext,
    skipReason: SkipReason,
    transactionId: string,
  ): SkipLifecyclePlan {
    if (!isDefinitiveNonKnowledge(skipReason)) return emptySkipLifecycle();

    const active = currentActiveEvidence(
      snapshot,
      this.repoId,
      context.thread.thread_id,
    );
    const records = active.map((previous) => {
      const withdrawn = KnowledgeEvidenceSchema.parse({
        ...previous,
        eligible_for_count: false,
        observed_at: context.thread.observed_at,
        status: "withdrawn",
      });
      const record: CanonicalJsonlRecord<typeof withdrawn> = {
        payload: withdrawn,
        record_id: this.nextEventId(context.operation.timestamp),
        record_type: "EvidenceWithdrawn",
        recorded_at: context.operation.recordedAt,
        schema_version: 1,
        transaction_id: transactionId,
      };
      return { record, targetPath: this.evidenceEventPath };
    });
    const affectedKnowledgeIds = sortAndDedupeStrings(
      active.map((evidence) => evidence.knowledge_id),
    );
    const staledKnowledgeIds = affectedKnowledgeIds.filter(
      (knowledgeId) =>
        !snapshot.domain.evidence.some(
          (evidence) =>
            evidence.repo_id === this.repoId &&
            evidence.knowledge_id === knowledgeId &&
            evidence.thread_id !== context.thread.thread_id &&
            evidence.status === "active",
        ) && isAutomaticStaleCandidate(knowledgeId, snapshot),
    );
    return {
      fileWrites: staleKnowledgeFileWrites(
        staledKnowledgeIds,
        snapshot,
        context.operation.recordedAt,
        transactionId,
      ),
      records,
      staledKnowledgeIds,
      withdrawnEvidenceIds: active.map((evidence) => evidence.evidence_id),
    };
  }
}

function submissionReceiptRecord(
  receipt: SubmissionReceipt,
  transactionId: string,
): CanonicalJsonlRecord<SubmissionReceipt> {
  return {
    payload: receipt,
    record_id: receipt.receipt_id,
    record_type: "SubmissionReceipt",
    recorded_at: receipt.committed_at,
    schema_version: 1,
    transaction_id: transactionId,
  };
}

function assertExpectedJobState(
  job: DistillJob,
  expectedState: "awaiting_finalize" | "processing",
): void {
  if (job.state === expectedState) return;
  if (job.state === "done") {
    throw submitError(
      "JOB_ALREADY_FINALIZED",
      `job ${job.job_id} is already finalized`,
    );
  }
  if (expectedState === "awaiting_finalize") {
    throw submitError(
      "RESUME_REQUIRED",
      `job ${job.job_id} is no longer awaiting finalize under this lease`,
    );
  }
  throw submitError(
    "JOB_CONTEXT_MISMATCH",
    `job ${job.job_id} is ${job.state}, not ${expectedState}`,
  );
}
