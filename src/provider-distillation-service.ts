import {
  computeOutputSchemaDigest,
  computeTrustPolicyDigest,
} from "./config.js";
import {
  DistillationOutputSchema,
  JobIdSchema,
  NonEmptyStringSchema,
  RepoKnowledgeConfigSchema,
  RepositoryIdSchema,
  RepositoryNameSchema,
  Sha256DigestSchema,
  type DistillJob,
  type DistillationOutput,
  type RepoKnowledgeConfig,
} from "./domain-schemas.js";
import { CanonicalTransactionStore } from "./canonical-transaction-store.js";
import { evaluateCodeExampleGrounding } from "./code-example-grounding.js";
import {
  DISTILLATION_OUTPUT_JSON_SCHEMA,
  DISTILLATION_OUTPUT_SCHEMA_DIGEST,
  DISTILLATION_OUTPUT_SCHEMA_VERSION,
  buildDistillationUserInput,
  type DistillationPromptTemplate,
  type DistillationPromptThread,
} from "./distillation-prompt.js";
import {
  DEFAULT_DISTILL_JOB_LEASE_DURATION_MS,
  DistillJobCoordinator,
  type DistillJobCoordinatorOptions,
  type DistillJobLease,
  type DistillJobLeaseCredentials,
} from "./distill-job-coordinator.js";
import {
  computeDistillationInputDigest,
  computeThreadContentFingerprint,
  computeThreadDistillationKey,
} from "./github-snapshot-normalizer.js";
import {
  LlmProviderError,
  type LlmProviderAdapter,
  type LlmProviderFailureKind,
  type StructuredCompletionResponse,
} from "./llm-provider.js";
import {
  evaluateProviderTransmission,
  type ProviderTransmissionDeniedReason,
} from "./provider-transmission.js";
import type { RepositoryResolution } from "./repository-resolver.js";

export { evaluateProviderTransmission } from "./provider-transmission.js";
export type {
  ProviderTransmissionDecision,
  ProviderTransmissionDeniedReason,
} from "./provider-transmission.js";

export const DEFAULT_PROVIDER_LEASE_HEARTBEAT_INTERVAL_MS = 60_000;

export interface ProviderDistillationThread extends DistillationPromptThread {
  readonly distillationInputDigest: string;
  readonly distillationKey: string;
}

export interface ProviderDistillationRunRequest {
  readonly job_id: string;
  readonly repositoryContext: unknown;
  readonly signal?: AbortSignal;
  readonly thread: ProviderDistillationThread;
}

export interface DistillationProvenance {
  readonly distillation_key: string;
  readonly model: string;
  readonly output_schema_digest: string;
  readonly output_schema_version: string;
  readonly prompt_digest: string;
  readonly prompt_version: string;
  readonly provider: string;
  readonly response_id?: string;
  readonly trust_policy_digest: string;
}

export interface ProviderDistillationExtractedResult {
  readonly job: DistillJob;
  readonly lease: DistillJobLeaseCredentials;
  readonly output: DistillationOutput;
  readonly provenance: DistillationProvenance;
  readonly state: "extracted";
}

export interface ProviderDistillationPendingResult {
  readonly reason: ProviderTransmissionDeniedReason | "job_unavailable";
  readonly state: "pending";
}

export interface ProviderDistillationFailedResult {
  readonly failure_kind: LlmProviderFailureKind | "json_validation";
  readonly job: DistillJob;
  readonly state: "failed" | "retry_scheduled";
}

export type ProviderDistillationRunResult =
  | ProviderDistillationExtractedResult
  | ProviderDistillationFailedResult
  | ProviderDistillationPendingResult;

interface ProviderDistillationDiagnosticBase {
  readonly attempt: number;
  readonly job_id: string;
  readonly model: string | null;
  readonly provider: string;
}

/** Whitelisted diagnostic fields intentionally cannot carry review content. */
export type ProviderDistillationDiagnostic =
  | (ProviderDistillationDiagnosticBase & {
      readonly candidate_count: number;
      readonly event: "provider_call_completed";
    })
  | (ProviderDistillationDiagnosticBase & {
      readonly event: "provider_call_failed" | "provider_call_started";
    })
  | (ProviderDistillationDiagnosticBase & {
      readonly event: "provider_output_invalid";
      readonly validation_issue_count: number;
    });

export type ProviderDistillationDiagnosticEvent =
  ProviderDistillationDiagnostic["event"];

export type ProviderDistillationDiagnosticSink = (
  diagnostic: ProviderDistillationDiagnostic,
) => void;

export interface ProviderDistillationServiceOptions {
  readonly adapter: LlmProviderAdapter;
  readonly config: RepoKnowledgeConfig;
  readonly coordinatorOptions?: DistillJobCoordinatorOptions;
  readonly diagnosticSink?: ProviderDistillationDiagnosticSink;
  readonly leaseHeartbeatIntervalMs?: number;
  readonly prompt: DistillationPromptTemplate;
  /** A single identity returned by RepositoryResolver binds name, ID, and root. */
  readonly repository: RepositoryResolution;
}

export type ProviderDistillationServiceErrorCode =
  | "DISTILLATION_CONTEXT_MISMATCH"
  | "PROVIDER_MISMATCH";

export class ProviderDistillationServiceError extends Error {
  constructor(
    readonly code: ProviderDistillationServiceErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "ProviderDistillationServiceError";
  }
}

export class DistillationOutputValidationError extends Error {
  readonly code = "DISTILLATION_OUTPUT_INVALID";

  constructor(
    readonly validationSummary: string,
    readonly issueCount: number,
  ) {
    super(`DISTILLATION_OUTPUT_INVALID: ${validationSummary}`);
    this.name = "DistillationOutputValidationError";
  }
}

/** Processes one leased provider attempt; all provider waits occur lock-free. */
export class ProviderDistillationService {
  private readonly adapter: LlmProviderAdapter;
  private readonly config: RepoKnowledgeConfig;
  private readonly coordinator: DistillJobCoordinator;
  private readonly diagnosticSink: ProviderDistillationDiagnosticSink;
  private readonly leaseHeartbeatIntervalMs: number;
  private readonly outputSchemaDigest: string;
  private readonly prompt: DistillationPromptTemplate;
  private readonly repoId: string;
  private readonly repositoryName: string;
  private readonly trustPolicyDigest: string;

  constructor(options: ProviderDistillationServiceOptions) {
    this.adapter = options.adapter;
    this.config = RepoKnowledgeConfigSchema.parse(options.config);
    this.repoId = RepositoryIdSchema.parse(options.repository.repoId);
    this.repositoryName = RepositoryNameSchema.parse(
      options.repository.currentName,
    );
    this.coordinator = new DistillJobCoordinator(
      new CanonicalTransactionStore(options.repository.absolutePath),
      options.coordinatorOptions,
    );
    this.prompt = {
      instructions: NonEmptyStringSchema.parse(options.prompt.instructions),
      promptDigest: Sha256DigestSchema.parse(options.prompt.promptDigest),
      promptVersion: NonEmptyStringSchema.parse(options.prompt.promptVersion),
    };
    this.diagnosticSink =
      options.diagnosticSink ?? writeProviderDistillationDiagnostic;
    this.leaseHeartbeatIntervalMs = positiveHeartbeatInterval(
      options.leaseHeartbeatIntervalMs ??
        DEFAULT_PROVIDER_LEASE_HEARTBEAT_INTERVAL_MS,
    );
    const leaseDuration =
      options.coordinatorOptions?.leaseDurationMs ??
      DEFAULT_DISTILL_JOB_LEASE_DURATION_MS;
    if (this.leaseHeartbeatIntervalMs >= leaseDuration) {
      throw new TypeError(
        "leaseHeartbeatIntervalMs must be shorter than the job lease duration",
      );
    }
    this.outputSchemaDigest = Sha256DigestSchema.parse(
      computeOutputSchemaDigest(DISTILLATION_OUTPUT_JSON_SCHEMA),
    );
    if (this.outputSchemaDigest !== DISTILLATION_OUTPUT_SCHEMA_DIGEST) {
      throw new TypeError("distillation output schema digest is inconsistent");
    }
    this.trustPolicyDigest = computeTrustPolicyDigest(this.config.trust);
  }

  /** Extracts only after atomically acquiring a pending or expired processing job. */
  async run(
    request: ProviderDistillationRunRequest,
  ): Promise<ProviderDistillationRunResult> {
    const jobId = JobIdSchema.parse(request.job_id);
    const access = evaluateProviderTransmission(
      this.config,
      this.repositoryName,
    );
    if (!access.allowed) {
      return { reason: access.reason, state: "pending" };
    }
    if (this.adapter.provider !== access.mode) {
      throw new ProviderDistillationServiceError(
        "PROVIDER_MISMATCH",
        `configured mode ${access.mode} does not match adapter ${this.adapter.provider}`,
      );
    }
    const thread = validateThread(request.thread);
    assertThreadInputBinding(thread, request.repositoryContext);
    // Content that may not be sent has to fail before a lease is taken.
    const firstInput = distillationAttemptInput(
      request.repositoryContext,
      thread,
      null,
    );
    const lease = await this.coordinator.acquireLease({
      extraction_only: true,
      job_id: jobId,
      repo_id: this.repoId,
    });
    if (lease === null) {
      return { reason: "job_unavailable", state: "pending" };
    }
    const attempt = lease.job.validation_failures + 1;
    if (!this.isCurrentContext(lease.job, thread)) {
      return this.failLease(lease, access.model, attempt, {
        failureKind: "system",
        lastError: "distillation context no longer matches the leased job",
      });
    }
    const input =
      lease.job.validation_failures === 0
        ? firstInput
        : distillationAttemptInput(
            request.repositoryContext,
            thread,
            lease.job.last_error ?? "previous output failed validation",
          );
    this.diagnosticSink({
      attempt,
      event: "provider_call_started",
      job_id: jobId,
      model: access.model,
      provider: this.adapter.provider,
    });
    const call = await this.callProvider(
      lease,
      input,
      access.model,
      request.signal,
    );
    return call.kind === "failed"
      ? this.failLease(lease, access.model, attempt, call)
      : this.recordResponse(lease, thread, attempt, call.response);
  }

  /** Whether the thread, the job, and this service's prompt still agree. */
  private isCurrentContext(
    job: DistillJob,
    thread: ProviderDistillationThread,
  ): boolean {
    return (
      job.thread_id === thread.threadId &&
      job.distillation_key === thread.distillationKey &&
      thread.distillationKey ===
        computeThreadDistillationKey({
          distillationInputDigest: thread.distillationInputDigest,
          outputSchemaDigest: this.outputSchemaDigest,
          promptDigest: this.prompt.promptDigest,
          trustPolicyDigest: this.trustPolicyDigest,
        })
    );
  }

  /** Accepts a response that passes validation; otherwise rejects its output. */
  private async recordResponse(
    lease: DistillJobLease,
    thread: ProviderDistillationThread,
    attempt: number,
    response: StructuredCompletionResponse,
  ): Promise<ProviderDistillationRunResult> {
    let output: DistillationOutput;
    try {
      output = parseDistillationOutput(
        response.outputText,
        thread.normalizedComments,
      );
    } catch (error) {
      if (!(error instanceof DistillationOutputValidationError)) throw error;
      return this.rejectOutput(lease, response, attempt, error);
    }
    const job = await this.coordinator.markAwaitingFinalize(lease);
    this.diagnosticSink({
      attempt,
      candidate_count: output.candidates.length,
      event: "provider_call_completed",
      job_id: lease.job_id,
      model: response.model,
      provider: response.provider,
    });
    return {
      job,
      lease: leaseCredentials(lease),
      output,
      provenance: this.provenance(response, thread.distillationKey),
      state: "extracted",
    };
  }

  /** Runs the call while a heartbeat renews the lease; it records nothing. */
  private async callProvider(
    lease: DistillJobLeaseCredentials,
    input: string,
    model: string | null,
    signal: AbortSignal | undefined,
  ): Promise<ProviderCallResult> {
    const providerAbort = new AbortController();
    const heartbeat = startProviderLeaseHeartbeat(
      this.coordinator,
      lease,
      this.leaseHeartbeatIntervalMs,
      providerAbort,
    );
    let response: StructuredCompletionResponse;
    try {
      response = validateProviderResponse(
        await Promise.race([
          this.adapter.completeStructured({
            input,
            jsonSchema: DISTILLATION_OUTPUT_JSON_SCHEMA,
            ...(model === null ? {} : { model }),
            signal:
              signal === undefined
                ? providerAbort.signal
                : AbortSignal.any([signal, providerAbort.signal]),
            system: this.prompt.instructions,
          }),
          heartbeat.failure,
        ]),
        this.adapter.provider,
      );
    } catch (error) {
      await heartbeat.stop();
      if (error instanceof ProviderLeaseHeartbeatError) throw error;
      const known = error instanceof LlmProviderError ? error : null;
      return {
        failureKind: known?.failureKind ?? "system",
        kind: "failed",
        lastError: `provider request failed (${known?.code ?? "UNEXPECTED_PROVIDER_ERROR"})`,
      };
    }
    await heartbeat.stop();
    return { kind: "completed", response };
  }

  private provenance(
    response: StructuredCompletionResponse,
    distillationKey: string,
  ): DistillationProvenance {
    return {
      distillation_key: distillationKey,
      model: NonEmptyStringSchema.parse(response.model),
      output_schema_digest: this.outputSchemaDigest,
      output_schema_version: DISTILLATION_OUTPUT_SCHEMA_VERSION,
      prompt_digest: this.prompt.promptDigest,
      prompt_version: this.prompt.promptVersion,
      provider: NonEmptyStringSchema.parse(response.provider),
      ...(response.responseId === undefined
        ? {}
        : { response_id: response.responseId }),
      trust_policy_digest: this.trustPolicyDigest,
    };
  }

  /** Invalid output goes back to pending until its retries run out. */
  private async rejectOutput(
    lease: DistillJobLeaseCredentials,
    response: StructuredCompletionResponse,
    attempt: number,
    error: DistillationOutputValidationError,
  ): Promise<ProviderDistillationFailedResult> {
    this.diagnosticSink({
      attempt,
      event: "provider_output_invalid",
      job_id: lease.job_id,
      model: response.model,
      provider: response.provider,
      validation_issue_count: error.issueCount,
    });
    const job = await this.coordinator.fail({
      ...lease,
      failure_kind: "json_validation",
      last_error: error.validationSummary,
    });
    return {
      failure_kind: "json_validation",
      job,
      state: job.state === "pending" ? "retry_scheduled" : "failed",
    };
  }

  private async failLease(
    lease: DistillJobLeaseCredentials,
    model: string | null,
    attempt: number,
    failure: Omit<ProviderCallFailure, "kind">,
  ): Promise<ProviderDistillationFailedResult> {
    this.diagnosticSink({
      attempt,
      event: "provider_call_failed",
      job_id: lease.job_id,
      model,
      provider: this.adapter.provider,
    });
    const job = await this.coordinator.fail({
      ...lease,
      failure_kind: failure.failureKind,
      last_error: failure.lastError,
    });
    return { failure_kind: failure.failureKind, job, state: "failed" };
  }
}

function distillationAttemptInput(
  repositoryContext: unknown,
  thread: ProviderDistillationThread,
  retryValidationError: string | null,
): string {
  return buildDistillationUserInput({
    repositoryContext,
    ...(retryValidationError === null ? {} : { retryValidationError }),
    thread,
  });
}

interface ProviderCallFailure {
  readonly failureKind: LlmProviderFailureKind;
  readonly kind: "failed";
  readonly lastError: string;
}

type ProviderCallResult =
  | ProviderCallFailure
  | {
      readonly kind: "completed";
      readonly response: StructuredCompletionResponse;
    };

export interface DistillationSourceComment {
  readonly body: string;
  readonly diffHunk?: string;
  readonly id: string;
}

/**
 * Parses provider text, binds every evidence ID to the supplied thread, and
 * verifies code example content against its cited comment bodies and hunks.
 */
export function parseDistillationOutput(
  outputText: string,
  sourceComments: readonly DistillationSourceComment[],
): DistillationOutput {
  const output = parseOutputShape(outputText);
  assertEvidenceFromThread(output, sourceComments);
  assertGroundedCodeExamples(output, sourceComments);
  return output;
}

function parseOutputShape(outputText: string): DistillationOutput {
  let value: unknown;
  try {
    value = JSON.parse(outputText) as unknown;
  } catch {
    throw new DistillationOutputValidationError("output must be valid JSON", 1);
  }
  const parsed = DistillationOutputSchema.safeParse(value);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => {
      const path = issue.path.map(String).join(".") || "<root>";
      return `${path}: ${issue.message}`;
    });
    throw new DistillationOutputValidationError(
      boundedValidationSummary(issues),
      issues.length,
    );
  }
  return parsed.data;
}

function assertEvidenceFromThread(
  { candidates }: DistillationOutput,
  sourceComments: readonly DistillationSourceComment[],
): void {
  const allowed = new Set(
    sourceComments.map((comment) => NonEmptyStringSchema.parse(comment.id)),
  );
  const isForeign = (id: string): boolean => !allowed.has(id);
  const invalidEvidence = candidates.filter((candidate) =>
    candidate.evidence_comment_ids.some(isForeign),
  ).length;
  if (invalidEvidence > 0) {
    throw new DistillationOutputValidationError(
      "evidence_comment_ids must be a subset of the current review thread",
      invalidEvidence,
    );
  }
  const invalidExampleEvidence = candidates.filter((candidate) =>
    candidate.code_example?.evidence_comment_ids.some(isForeign),
  ).length;
  if (invalidExampleEvidence > 0) {
    throw new DistillationOutputValidationError(
      "code_example evidence_comment_ids must be a subset of the current review thread",
      invalidExampleEvidence,
    );
  }
}

function assertGroundedCodeExamples(
  { candidates }: DistillationOutput,
  sourceComments: readonly DistillationSourceComment[],
): void {
  for (const candidate of candidates) {
    if (candidate.code_example === undefined) continue;
    const grounding = evaluateCodeExampleGrounding(
      candidate.code_example,
      sourceComments,
    );
    if (!grounding.grounded) {
      throw new DistillationOutputValidationError(
        boundedValidationSummary([
          `code_example content references tokens absent from its cited evidence: ${grounding.ungrounded_tokens.join(
            ", ",
          )}`,
        ]),
        grounding.ungrounded_tokens.length,
      );
    }
  }
}

/** Default logger: one structured JSON object per stderr line, never stdout. */
export function writeProviderDistillationDiagnostic(
  diagnostic: ProviderDistillationDiagnostic,
): void {
  process.stderr.write(`${JSON.stringify(diagnostic)}\n`);
}

function validateThread(
  thread: ProviderDistillationThread,
): ProviderDistillationThread {
  NonEmptyStringSchema.parse(thread.threadId);
  Sha256DigestSchema.parse(thread.contentFingerprint);
  Sha256DigestSchema.parse(thread.distillationInputDigest);
  Sha256DigestSchema.parse(thread.distillationKey);
  if (thread.normalizedComments.length === 0) {
    throw new TypeError("distillation thread must contain a review comment");
  }
  if (thread.normalizedActors.length !== thread.normalizedComments.length) {
    throw new TypeError("each review comment must have one normalized actor");
  }
  const ids = thread.normalizedComments.map((comment) =>
    NonEmptyStringSchema.parse(comment.id),
  );
  if (new Set(ids).size !== ids.length) {
    throw new TypeError("distillation thread comment IDs must be unique");
  }
  return thread;
}

function assertThreadInputBinding(
  thread: ProviderDistillationThread,
  repositoryContext: unknown,
): void {
  const contentFingerprint = computeThreadContentFingerprint(
    thread.threadId,
    thread.path,
    thread.normalizedComments,
  );
  const distillationInputDigest = computeDistillationInputDigest({
    normalizedActors: thread.normalizedActors,
    normalizedComments: thread.normalizedComments,
    path: thread.path,
    repositoryContext,
    threadId: thread.threadId,
  });
  if (
    contentFingerprint !== thread.contentFingerprint ||
    distillationInputDigest !== thread.distillationInputDigest
  ) {
    throw new ProviderDistillationServiceError(
      "DISTILLATION_CONTEXT_MISMATCH",
      "review data does not match its content and distillation digests",
    );
  }
}

function validateProviderResponse(
  response: StructuredCompletionResponse,
  expectedProvider: string,
): StructuredCompletionResponse {
  const provider = NonEmptyStringSchema.safeParse(response.provider);
  const model = NonEmptyStringSchema.safeParse(response.model);
  const outputText = zodFreeString(response.outputText);
  const responseId =
    response.responseId === undefined
      ? undefined
      : NonEmptyStringSchema.safeParse(response.responseId);
  if (
    !provider.success ||
    provider.data !== expectedProvider ||
    !model.success ||
    outputText === null ||
    (responseId !== undefined && !responseId.success)
  ) {
    throw new LlmProviderError(
      "PROVIDER_RESPONSE_INVALID",
      "system",
      expectedProvider,
      "provider adapter returned invalid response metadata",
    );
  }
  return {
    model: model.data,
    outputText,
    provider: provider.data,
    ...(responseId === undefined ? {} : { responseId: responseId.data }),
  };
}

export class ProviderLeaseHeartbeatError extends Error {
  readonly code = "PROVIDER_LEASE_HEARTBEAT_FAILED";

  constructor(options: ErrorOptions) {
    super("PROVIDER_LEASE_HEARTBEAT_FAILED: job lease renewal failed", options);
    this.name = "ProviderLeaseHeartbeatError";
  }
}

export interface ProviderLeaseHeartbeat {
  readonly failure: Promise<never>;
  stop(): Promise<void>;
}

/** Maintains a lease without hiding a renewal that fails during shutdown. */
export function startProviderLeaseHeartbeat(
  coordinator: Pick<DistillJobCoordinator, "renewLease">,
  lease: DistillJobLeaseCredentials,
  intervalMs: number,
  providerAbort: AbortController,
): ProviderLeaseHeartbeat {
  let stopped = false;
  let renewalFailure: ProviderLeaseHeartbeatError | null = null;
  let timer: NodeJS.Timeout | undefined;
  let inFlight = Promise.resolve();
  let rejectFailure!: (reason: ProviderLeaseHeartbeatError) => void;
  const failure = new Promise<never>((_, reject) => {
    rejectFailure = reject;
  });
  const schedule = (): void => {
    timer = setTimeout(() => {
      if (stopped) return;
      inFlight = coordinator
        .renewLease(lease)
        .then(() => {
          if (!stopped) schedule();
        })
        .catch((error: unknown) => {
          stopped = true;
          const failureError = new ProviderLeaseHeartbeatError({
            cause: error,
          });
          renewalFailure = failureError;
          providerAbort.abort(failureError);
          rejectFailure(failureError);
        });
    }, intervalMs);
    timer.unref();
  };
  schedule();
  return {
    failure,
    stop: async () => {
      if (!stopped) {
        stopped = true;
        if (timer !== undefined) clearTimeout(timer);
      }
      await inFlight;
      if (renewalFailure !== null) throw renewalFailure;
    },
  };
}

function zodFreeString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function positiveHeartbeatInterval(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(
      "leaseHeartbeatIntervalMs must be a positive safe integer",
    );
  }
  return value;
}

function leaseCredentials(
  lease: DistillJobLeaseCredentials,
): DistillJobLeaseCredentials {
  return {
    job_id: lease.job_id,
    lease_generation: lease.lease_generation,
    lease_token: lease.lease_token,
  };
}

function boundedValidationSummary(issues: readonly string[]): string {
  const value = issues.join("; ");
  return value.length <= 2_000 ? value : `${value.slice(0, 1_997)}...`;
}
