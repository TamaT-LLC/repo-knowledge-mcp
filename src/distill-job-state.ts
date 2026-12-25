import { z } from "zod";

import { compareCodeUnits } from "./canonical.js";
import type { CanonicalJsonlRecord } from "./canonical-jsonl.js";
import {
  DistillJobSchema,
  DistillJobStateSchema,
  EventIdSchema,
  IsoDateTimeSchema,
  JobIdSchema,
  NonEmptyStringSchema,
  RepositoryIdSchema,
  Sha256DigestSchema,
  SkipReasonSchema,
  TransactionIdSchema,
  type DistillJob,
} from "./domain-schemas.js";
import { compileWhenHot } from "./zod-compile-when-hot.js";

export const DISTILLATION_JOB_CREATED = "DistillationJobCreated";
export const DISTILLATION_JOB_LEASED = "DistillationJobLeased";
export const DISTILLATION_JOB_LEASE_RENEWED = "DistillationJobLeaseRenewed";
export const DISTILLATION_JOB_LEASE_EXPIRED = "DistillationJobLeaseExpired";
export const DISTILLATION_JOB_LEASE_REVOKED = "DistillationJobLeaseRevoked";
export const DISTILLATION_JOB_AWAITING_FINALIZE =
  "DistillationJobAwaitingFinalize";
export const DISTILLATION_JOB_SUCCEEDED = "DistillationJobSucceeded";
export const DISTILLATION_JOB_SKIPPED = "DistillationJobSkipped";
export const DISTILLATION_JOB_FAILED = "DistillationJobFailed";
export const DISTILLATION_JOB_OBSOLETED = "DistillationJobObsoleted";
export const DISTILLATION_JOB_REDISTILL_REQUESTED =
  "DistillationJobRedistillRequested";

export const DISTILLATION_JOB_RECORD_TYPES = new Set<string>([
  "DistillJob",
  DISTILLATION_JOB_CREATED,
  DISTILLATION_JOB_LEASED,
  DISTILLATION_JOB_LEASE_RENEWED,
  DISTILLATION_JOB_LEASE_EXPIRED,
  DISTILLATION_JOB_LEASE_REVOKED,
  DISTILLATION_JOB_AWAITING_FINALIZE,
  DISTILLATION_JOB_SUCCEEDED,
  DISTILLATION_JOB_SKIPPED,
  DISTILLATION_JOB_FAILED,
  DISTILLATION_JOB_OBSOLETED,
  DISTILLATION_JOB_REDISTILL_REQUESTED,
]);

const CreatedPayloadSchema = compileWhenHot(
  z.strictObject({
    distillation_key: Sha256DigestSchema,
    job_id: JobIdSchema,
    repo_id: RepositoryIdSchema,
    thread_id: NonEmptyStringSchema,
  }),
);

const LeasedPayloadSchema = compileWhenHot(
  z.strictObject({
    job_id: JobIdSchema,
    lease_expires_at: IsoDateTimeSchema,
    lease_generation: z.number().int().positive(),
    lease_token_hash: Sha256DigestSchema,
  }),
);

const LeaseRenewedPayloadSchema = compileWhenHot(
  z.strictObject({
    job_id: JobIdSchema,
    lease_expires_at: IsoDateTimeSchema,
    lease_generation: z.number().int().positive(),
  }),
);

const GenerationPayloadSchema = compileWhenHot(
  z.strictObject({
    job_id: JobIdSchema,
    lease_generation: z.number().int().positive(),
  }),
);

const LeaseRevokedPayloadSchema = compileWhenHot(
  z.strictObject({
    ...GenerationPayloadSchema.shape,
    /** Why the lease was given back, when it was for a failure. */
    last_error: NonEmptyStringSchema.optional(),
  }),
);

const SkippedPayloadSchema = compileWhenHot(
  z.strictObject({
    ...GenerationPayloadSchema.shape,
    skip_reason: SkipReasonSchema,
  }),
);

/** Payload shape of a subject's skipped event, given its skip reasons. */
function skippedPayloadSchema<T extends z.ZodType<string>>(skipReason: T) {
  return z.strictObject({
    ...GenerationPayloadSchema.shape,
    skip_reason: skipReason,
  });
}

export const DistillationFailureKindSchema = z.enum([
  "json_validation",
  "model",
  "system",
]);

const FailedPayloadSchema = compileWhenHot(
  z.strictObject({
    ...GenerationPayloadSchema.shape,
    failure_kind: DistillationFailureKindSchema,
    last_error: NonEmptyStringSchema,
    next_retry_at: IsoDateTimeSchema.nullable(),
  }),
);

const ObsoletedPayloadSchema = compileWhenHot(
  z.discriminatedUnion("reason", [
    z.strictObject({
      job_id: JobIdSchema,
      reason: z.literal("superseded_context"),
      superseded_by_distillation_key: Sha256DigestSchema,
    }),
    z.strictObject({
      job_id: JobIdSchema,
      reason: z.literal("source_removed"),
    }),
  ]),
);

const RedistillRequestedPayloadSchema = compileWhenHot(
  z.strictObject({
    job_id: JobIdSchema,
    // Zero for a job that ended before it was ever leased.
    lease_generation: z.number().int().nonnegative(),
    distillation_key: Sha256DigestSchema,
  }),
);

export interface DistillationJobEventPayloadByType {
  readonly DistillationJobAwaitingFinalize: z.infer<
    typeof GenerationPayloadSchema
  >;
  readonly DistillationJobCreated: z.infer<typeof CreatedPayloadSchema>;
  readonly DistillationJobFailed: z.infer<typeof FailedPayloadSchema>;
  readonly DistillationJobLeaseExpired: z.infer<typeof GenerationPayloadSchema>;
  readonly DistillationJobLeaseRevoked: z.infer<
    typeof LeaseRevokedPayloadSchema
  >;
  readonly DistillationJobLeaseRenewed: z.infer<
    typeof LeaseRenewedPayloadSchema
  >;
  readonly DistillationJobLeased: z.infer<typeof LeasedPayloadSchema>;
  readonly DistillationJobRedistillRequested: z.infer<
    typeof RedistillRequestedPayloadSchema
  >;
  readonly DistillationJobSkipped: z.infer<typeof SkippedPayloadSchema>;
  readonly DistillationJobSucceeded: z.infer<typeof GenerationPayloadSchema>;
  readonly DistillationJobObsoleted: z.infer<typeof ObsoletedPayloadSchema>;
}

export type DistillationJobEventType = keyof DistillationJobEventPayloadByType;
export type DistillationJobEventPayload =
  DistillationJobEventPayloadByType[DistillationJobEventType];
export type DistillationJobEvent = {
  readonly [TType in DistillationJobEventType]: {
    readonly payload: DistillationJobEventPayloadByType[TType];
    readonly type: TType;
  };
}[DistillationJobEventType];
export type DistillationFailureKind = z.infer<
  typeof DistillationFailureKindSchema
>;

export type DistillJobStateErrorCode =
  | "DISTILL_JOB_DUPLICATE"
  | "DISTILL_JOB_EVENT_INVALID"
  | "DISTILL_JOB_NOT_FOUND"
  | "DISTILL_JOB_TRANSITION_INVALID";

/**
 * Lifecycle fields every distillation job carries, whatever its subject (a
 * review thread, a conversation cluster). The subject-specific fields are
 * supplied by a {@link JobSubject}.
 */
export interface JobLifecycle {
  readonly attempts: number;
  readonly distillation_key: string;
  readonly job_id: string;
  readonly last_error?: string | null | undefined;
  readonly lease_expires_at?: string | undefined;
  readonly lease_generation: number;
  readonly lease_token_hash?: string | undefined;
  readonly next_retry_at?: string | null | undefined;
  readonly skip_reason?: string | null | undefined;
  readonly state: z.infer<typeof DistillJobStateSchema>;
  readonly updated_at: string;
  readonly validation_failures: number;
}

/** Record type names of one subject's job events. */
export interface JobRecordTypeNames {
  readonly awaitingFinalize: string;
  readonly created: string;
  readonly failed: string;
  readonly leaseExpired: string;
  readonly leaseRenewed: string;
  readonly leaseRevoked: string;
  readonly leased: string;
  readonly obsoleted: string;
  readonly redistillRequested: string;
  readonly skipped: string;
  readonly succeeded: string;
}

/** An event a subject adds beyond the shared lifecycle; it ends the job. */
export interface JobSubjectExtraEvent<TJob extends JobLifecycle> {
  readonly payload: z.ZodType<{ readonly job_id: string }>;
  apply(
    current: TJob,
    payload: { readonly job_id: string },
    recordedAt: string,
    fail: (message: string) => DistillJobStateError,
  ): TJob;
}

/**
 * What distinguishes one kind of job from another: its record types, its
 * identity fields and their uniqueness, and the payloads that carry them.
 * State transitions and lease handling are shared through
 * {@link createJobStateMachine}.
 */
export interface JobSubject<TJob extends JobLifecycle> {
  readonly createdPayload: z.ZodType<{
    readonly distillation_key: string;
    readonly job_id: string;
  }>;
  readonly extraEvents?: Readonly<Record<string, JobSubjectExtraEvent<TJob>>>;
  /** A snapshot record type that may only initialize a job. */
  readonly legacySnapshotType?: string;
  readonly obsoletedPayload: z.ZodType<{
    readonly job_id: string;
    readonly reason: string;
    readonly superseded_by_distillation_key?: string;
  }>;
  readonly skipReason: z.ZodType<string>;
  readonly types: JobRecordTypeNames;
  /** `last_error` codes whose lease is taken back out of `attempts`. */
  readonly uncountedErrors?: ReadonlySet<string>;
  duplicateMessage(job: TJob): string;
  /** Identity fields of a created job, taken from its creation payload. */
  identityFromCreated(payload: unknown): Record<string, unknown>;
  /** Identity fields kept across every transition. */
  identity(job: TJob): Record<string, unknown>;
  parse(value: unknown): TJob;
  uniqueKey(job: TJob): string;
}

export class DistillJobStateError extends Error {
  constructor(
    readonly code: DistillJobStateErrorCode,
    message: string,
    readonly recordId?: string,
    readonly recordType?: string,
    options?: ErrorOptions,
  ) {
    super(`${code}: ${message}`, options);
    this.name = "DistillJobStateError";
  }
}

/** Folds and validates one subject's job events. */
export interface JobStateMachine<TJob extends JobLifecycle> {
  apply(current: TJob | undefined, record: CanonicalJsonlRecord): TJob;
  createRecord(request: {
    readonly eventId: string;
    readonly payload: unknown;
    readonly recordedAt: string;
    readonly transactionId: string;
    readonly type: string;
  }): CanonicalJsonlRecord;
  reduce(records: readonly CanonicalJsonlRecord[]): TJob[];
  readonly recordTypes: ReadonlySet<string>;
}

/** One job's record, with its place in the log. */
interface JobAggregateRecord {
  readonly record: CanonicalJsonlRecord;
  readonly sequence: number;
}

/**
 * The shared job lifecycle (pending, processing, awaiting_finalize, done,
 * skipped, failed) and lease handling, parameterized by the job's subject.
 */
export function createJobStateMachine<TJob extends JobLifecycle>(
  subject: JobSubject<TJob>,
): JobStateMachine<TJob> {
  const types = subject.types;
  const extraEvents = subject.extraEvents ?? {};
  const recordTypes = new Set<string>([
    ...(subject.legacySnapshotType === undefined
      ? []
      : [subject.legacySnapshotType]),
    ...Object.values(types),
    ...Object.keys(extraEvents),
  ]);
  const skippedPayload = skippedPayloadSchema(subject.skipReason);

  function payloadSchema(type: string): z.ZodType {
    switch (type) {
      case types.created:
        return subject.createdPayload;
      case types.leased:
        return LeasedPayloadSchema;
      case types.leaseRenewed:
        return LeaseRenewedPayloadSchema;
      case types.skipped:
        return skippedPayload;
      case types.failed:
        return FailedPayloadSchema;
      case types.obsoleted:
        return subject.obsoletedPayload;
      case types.redistillRequested:
        return RedistillRequestedPayloadSchema;
      case types.leaseRevoked:
        return LeaseRevokedPayloadSchema;
      case types.leaseExpired:
      case types.awaitingFinalize:
      case types.succeeded:
        return GenerationPayloadSchema;
      default:
        return extraEvents[type]!.payload;
    }
  }

  function isEventType(value: string): boolean {
    return value !== subject.legacySnapshotType && recordTypes.has(value);
  }

  function reduce(records: readonly CanonicalJsonlRecord[]): TJob[] {
    const recordsByJob = new Map<string, JobAggregateRecord[]>();
    const uniqueKeys = new Map<string, string>();

    records.forEach((record, sequence) => {
      if (!recordTypes.has(record.record_type)) {
        throw stateError(
          "DISTILL_JOB_EVENT_INVALID",
          `unsupported job record type ${record.record_type}`,
          record,
        );
      }
      const jobId = payloadJobId(record);
      const aggregate = recordsByJob.get(jobId) ?? [];
      aggregate.push({ record, sequence });
      recordsByJob.set(jobId, aggregate);
    });

    const jobs: TJob[] = [];
    for (const aggregate of recordsByJob.values()) {
      let next: TJob | undefined;
      for (const { record } of inEventOrder(aggregate)) {
        next = apply(next, record);
      }
      if (next === undefined) continue;
      const uniqueKey = subject.uniqueKey(next);
      const existingJobId = uniqueKeys.get(uniqueKey);
      if (existingJobId !== undefined && existingJobId !== next.job_id) {
        throw stateError(
          "DISTILL_JOB_DUPLICATE",
          subject.duplicateMessage(next),
          aggregate[0]!.record,
        );
      }
      uniqueKeys.set(uniqueKey, next.job_id);
      jobs.push(next);
    }

    return jobs.sort((a, b) => compareCodeUnits(a.job_id, b.job_id));
  }

  /**
   * Orders by lease generation. An event that names none (a job ended from
   * outside its lease) goes right after the events recorded before it: the
   * job may have been reset and leased again since.
   */
  function inEventOrder(
    aggregate: readonly JobAggregateRecord[],
  ): readonly JobAggregateRecord[] {
    const { leased = [], unleased = [] } = Object.groupBy(aggregate, (entry) =>
      recordLeaseGeneration(entry.record) === null ? "unleased" : "leased",
    );
    return unleased
      .toSorted(
        (first, second) =>
          recordTimestamp(first.record) - recordTimestamp(second.record) ||
          first.sequence - second.sequence,
      )
      .reduce<readonly JobAggregateRecord[]>(
        (ordered, entry) =>
          ordered.toSpliced(
            ordered.findLastIndex((other) => isBefore(other, entry)) + 1,
            0,
            entry,
          ),
        leased.toSorted(compareJobAggregateRecords),
      );
  }

  function isBefore(
    first: JobAggregateRecord,
    second: JobAggregateRecord,
  ): boolean {
    const timeOrder =
      recordTimestamp(first.record) - recordTimestamp(second.record);
    return (
      baseRecordRank(first.record) === 0 ||
      timeOrder < 0 ||
      (timeOrder === 0 && first.sequence < second.sequence)
    );
  }

  function compareJobAggregateRecords(
    first: JobAggregateRecord,
    second: JobAggregateRecord,
  ): number {
    const baseOrder =
      baseRecordRank(first.record) - baseRecordRank(second.record);
    if (baseOrder !== 0) return baseOrder;
    const generationOrder =
      (recordLeaseGeneration(first.record) ?? 0) -
      (recordLeaseGeneration(second.record) ?? 0);
    if (generationOrder !== 0) return generationOrder;
    const timeOrder =
      recordTimestamp(first.record) - recordTimestamp(second.record);
    if (timeOrder !== 0) return timeOrder;
    const transitionOrder =
      transitionRank(first.record) - transitionRank(second.record);
    if (transitionOrder !== 0) return transitionOrder;
    const expiryOrder =
      recordLeaseExpiry(first.record) - recordLeaseExpiry(second.record);
    return expiryOrder === 0 ? first.sequence - second.sequence : expiryOrder;
  }

  function baseRecordRank(record: CanonicalJsonlRecord): number {
    return record.record_type === subject.legacySnapshotType ||
      record.record_type === types.created
      ? 0
      : 1;
  }

  /** The generation an event names, or null when it names none. */
  function recordLeaseGeneration(record: CanonicalJsonlRecord): number | null {
    if (baseRecordRank(record) === 0) return 0;
    const generation = recordPayloadNumber(record, "lease_generation");
    return Number.isSafeInteger(generation) ? generation : null;
  }

  function transitionRank(record: CanonicalJsonlRecord): number {
    switch (record.record_type) {
      case types.leased:
        return 0;
      case types.leaseRenewed:
        return 1;
      case types.awaitingFinalize:
        return 2;
      case types.succeeded:
      case types.skipped:
      case types.failed:
      case types.obsoleted:
        return 3;
      case types.leaseExpired:
        return 4;
      case types.leaseRevoked:
        return 4;
      case types.redistillRequested:
        return 5;
      default:
        // A subject's own events (a conversation job's abandon) end the
        // generation: at the same time, every other event of it came first.
        return record.record_type in extraEvents ? 6 : 0;
    }
  }

  function recordLeaseExpiry(record: CanonicalJsonlRecord): number {
    if (record.record_type !== types.leaseRenewed) return 0;
    if (
      record.payload === null ||
      typeof record.payload !== "object" ||
      !("lease_expires_at" in record.payload) ||
      typeof record.payload.lease_expires_at !== "string"
    ) {
      return Number.MAX_SAFE_INTEGER;
    }
    const timestamp = Date.parse(record.payload.lease_expires_at);
    return Number.isNaN(timestamp) ? Number.MAX_SAFE_INTEGER : timestamp;
  }

  function apply(
    current: TJob | undefined,
    record: CanonicalJsonlRecord,
  ): TJob {
    try {
      const recordedAt = IsoDateTimeSchema.parse(record.recorded_at);
      if (record.record_type === subject.legacySnapshotType) {
        if (current !== undefined) {
          throw transition(
            record,
            "legacy snapshots may only initialize a job",
          );
        }
        return subject.parse(record.payload);
      }
      if (!isEventType(record.record_type)) {
        throw stateError(
          "DISTILL_JOB_EVENT_INVALID",
          `unsupported job record type ${record.record_type}`,
          record,
        );
      }
      if (record.record_type === types.created) {
        const payload = subject.createdPayload.parse(record.payload);
        if (current !== undefined) {
          throw transition(record, `job ${payload.job_id} was already created`);
        }
        return subject.parse({
          ...subject.identityFromCreated(payload),
          attempts: 0,
          last_error: null,
          lease_generation: 0,
          next_retry_at: null,
          skip_reason: null,
          state: "pending",
          updated_at: recordedAt,
          validation_failures: 0,
        });
      }
      if (current === undefined) {
        throw stateError(
          "DISTILL_JOB_NOT_FOUND",
          `event references job ${payloadJobId(record)} before creation`,
          record,
        );
      }
      if (Date.parse(recordedAt) < Date.parse(current.updated_at)) {
        throw transition(record, "event recorded_at moved backwards");
      }

      return applyExistingJobEvent(current, recordedAt, record);
    } catch (error) {
      if (error instanceof DistillJobStateError) throw error;
      throw stateError(
        "DISTILL_JOB_EVENT_INVALID",
        error instanceof Error ? error.message : String(error),
        record,
        error,
      );
    }
  }

  function applyExistingJobEvent(
    current: TJob,
    recordedAt: string,
    record: CanonicalJsonlRecord,
  ): TJob {
    switch (record.record_type) {
      case types.leased: {
        const payload = LeasedPayloadSchema.parse(record.payload);
        assertMatchingJob(current, payload.job_id, record);
        return applyLeased(current, payload, recordedAt, record);
      }
      case types.leaseRenewed: {
        const payload = LeaseRenewedPayloadSchema.parse(record.payload);
        assertMatchingJob(current, payload.job_id, record);
        return applyLeaseRenewed(current, payload, recordedAt, record);
      }
      case types.leaseExpired: {
        const payload = GenerationPayloadSchema.parse(record.payload);
        assertMatchingJob(current, payload.job_id, record);
        return applyLeaseExpired(current, payload, recordedAt, record);
      }
      case types.leaseRevoked: {
        const payload = LeaseRevokedPayloadSchema.parse(record.payload);
        assertMatchingJob(current, payload.job_id, record);
        return applyLeaseRevoked(current, payload, recordedAt, record);
      }
      case types.awaitingFinalize: {
        const payload = GenerationPayloadSchema.parse(record.payload);
        assertMatchingJob(current, payload.job_id, record);
        assertActiveGeneration(current, payload.lease_generation, record);
        if (current.state !== "processing") {
          throw transition(record, "only processing jobs can await finalize");
        }
        return activeJob(current, "awaiting_finalize", recordedAt);
      }
      case types.succeeded: {
        const payload = GenerationPayloadSchema.parse(record.payload);
        assertMatchingJob(current, payload.job_id, record);
        assertActiveGeneration(current, payload.lease_generation, record);
        return terminalJob(current, "done", recordedAt, null, null);
      }
      case types.skipped: {
        const payload = skippedPayload.parse(record.payload);
        assertMatchingJob(current, payload.job_id, record);
        assertActiveGeneration(current, payload.lease_generation, record);
        return terminalJob(
          current,
          "skipped",
          recordedAt,
          null,
          payload.skip_reason,
        );
      }
      case types.failed: {
        const payload = FailedPayloadSchema.parse(record.payload);
        assertMatchingJob(current, payload.job_id, record);
        assertActiveGeneration(current, payload.lease_generation, record);
        return applyFailed(current, payload, recordedAt, record);
      }
      case types.obsoleted: {
        const payload = subject.obsoletedPayload.parse(record.payload);
        assertMatchingJob(current, payload.job_id, record);
        if (
          payload.reason === "superseded_context" &&
          payload.superseded_by_distillation_key === current.distillation_key
        ) {
          throw transition(
            record,
            "a job cannot be superseded by its own distillation key",
          );
        }
        if (
          current.state === "done" ||
          current.state === "skipped" ||
          current.state === "failed"
        ) {
          throw transition(record, "only unfinished jobs can be superseded");
        }
        return terminalJob(
          current,
          "skipped",
          recordedAt,
          null,
          payload.reason,
        );
      }
      case types.redistillRequested: {
        const payload = RedistillRequestedPayloadSchema.parse(record.payload);
        assertMatchingJob(current, payload.job_id, record);
        return applyRedistillRequested(current, payload, recordedAt, record);
      }
      default: {
        const extra = extraEvents[record.record_type]!;
        const payload = extra.payload.parse(record.payload);
        assertMatchingJob(current, payload.job_id, record);
        return extra.apply(current, payload, recordedAt, (message) =>
          transition(record, message),
        );
      }
    }
  }

  function applyLeased(
    current: TJob,
    payload: z.infer<typeof LeasedPayloadSchema>,
    recordedAt: string,
    record: CanonicalJsonlRecord,
  ): TJob {
    if (current.state !== "pending" && current.state !== "awaiting_finalize") {
      throw transition(
        record,
        "only pending or expired awaiting_finalize jobs can be leased",
      );
    }
    if (
      current.state === "awaiting_finalize" &&
      Date.parse(current.lease_expires_at!) > Date.parse(recordedAt)
    ) {
      throw transition(
        record,
        "an active awaiting_finalize lease cannot be replaced",
      );
    }
    if (payload.lease_generation !== current.lease_generation + 1) {
      throw transition(record, "lease_generation must increase by exactly one");
    }
    if (Date.parse(payload.lease_expires_at) <= Date.parse(recordedAt)) {
      throw transition(record, "lease must expire after its recorded_at");
    }
    return subject.parse({
      ...subject.identity(current),
      attempts: current.attempts + 1,
      last_error: current.last_error ?? null,
      lease_expires_at: payload.lease_expires_at,
      lease_generation: payload.lease_generation,
      lease_token_hash: payload.lease_token_hash,
      next_retry_at: null,
      skip_reason: null,
      state:
        current.state === "awaiting_finalize"
          ? "awaiting_finalize"
          : "processing",
      updated_at: recordedAt,
      validation_failures: current.validation_failures,
    });
  }

  function applyLeaseRenewed(
    current: TJob,
    payload: z.infer<typeof LeaseRenewedPayloadSchema>,
    recordedAt: string,
    record: CanonicalJsonlRecord,
  ): TJob {
    assertActiveGeneration(current, payload.lease_generation, record);
    if (
      Date.parse(payload.lease_expires_at) <=
      Date.parse(current.lease_expires_at!)
    ) {
      throw transition(record, "renewed lease must extend lease_expires_at");
    }
    return subject.parse({
      ...current,
      lease_expires_at: payload.lease_expires_at,
      updated_at: recordedAt,
    });
  }

  function applyLeaseExpired(
    current: TJob,
    payload: z.infer<typeof GenerationPayloadSchema>,
    recordedAt: string,
    record: CanonicalJsonlRecord,
  ): TJob {
    assertActiveGeneration(current, payload.lease_generation, record);
    if (Date.parse(current.lease_expires_at!) > Date.parse(recordedAt)) {
      throw transition(record, "an unexpired lease cannot be reclaimed");
    }
    if (current.state === "awaiting_finalize") {
      return subject.parse({
        ...current,
        last_error: "lease expired",
        updated_at: recordedAt,
      });
    }
    return subject.parse({
      ...subject.identity(current),
      attempts: current.attempts,
      last_error: "lease expired",
      lease_generation: current.lease_generation,
      next_retry_at: null,
      skip_reason: null,
      state: "pending",
      updated_at: recordedAt,
      validation_failures: current.validation_failures,
    });
  }

  function applyLeaseRevoked(
    current: TJob,
    payload: z.infer<typeof LeaseRevokedPayloadSchema>,
    recordedAt: string,
    record: CanonicalJsonlRecord,
  ): TJob {
    assertActiveGeneration(current, payload.lease_generation, record);
    if (current.state !== "awaiting_finalize") {
      throw transition(
        record,
        "only an awaiting_finalize lease can be explicitly revoked",
      );
    }
    return subject.parse({
      ...current,
      ...(payload.last_error === undefined
        ? {}
        : {
            attempts: attemptsAfterFailure(current, payload.last_error),
            last_error: payload.last_error,
          }),
      lease_expires_at: recordedAt,
      updated_at: recordedAt,
    });
  }

  /** `attempts`, without the current lease when its failure does not count. */
  function attemptsAfterFailure(current: TJob, lastError: string): number {
    return subject.uncountedErrors?.has(lastError)
      ? current.attempts - 1
      : current.attempts;
  }

  function applyFailed(
    current: TJob,
    payload: z.infer<typeof FailedPayloadSchema>,
    recordedAt: string,
    record: CanonicalJsonlRecord,
  ): TJob {
    const validationFailures =
      current.validation_failures +
      (payload.failure_kind === "json_validation" ? 1 : 0);
    const isFirstJsonValidationFailure =
      payload.failure_kind === "json_validation" &&
      current.validation_failures === 0;
    if (isFirstJsonValidationFailure && payload.next_retry_at === null) {
      throw transition(
        record,
        "the first JSON validation failure must schedule one retry",
      );
    }
    if (
      payload.failure_kind === "json_validation" &&
      current.validation_failures > 0 &&
      payload.next_retry_at !== null
    ) {
      throw transition(record, "JSON validation may be retried only once");
    }
    const retryAllowed =
      payload.next_retry_at !== null &&
      (payload.failure_kind !== "json_validation" ||
        isFirstJsonValidationFailure);
    if (
      retryAllowed &&
      Date.parse(payload.next_retry_at!) <= Date.parse(recordedAt)
    ) {
      throw transition(record, "next_retry_at must be after recorded_at");
    }
    return subject.parse({
      ...subject.identity(current),
      attempts: attemptsAfterFailure(current, payload.last_error),
      last_error: payload.last_error,
      lease_generation: current.lease_generation,
      next_retry_at: retryAllowed ? payload.next_retry_at : null,
      skip_reason: null,
      state: retryAllowed ? "pending" : "failed",
      updated_at: recordedAt,
      validation_failures: validationFailures,
    });
  }

  function applyRedistillRequested(
    current: TJob,
    payload: z.infer<typeof RedistillRequestedPayloadSchema>,
    recordedAt: string,
    record: CanonicalJsonlRecord,
  ): TJob {
    if (payload.distillation_key !== current.distillation_key) {
      throw transition(record, "redistill request changed the job key");
    }
    if (payload.lease_generation !== current.lease_generation) {
      throw transition(record, "redistill request lease_generation is stale");
    }
    if (
      current.state !== "done" &&
      current.state !== "failed" &&
      current.state !== "skipped"
    ) {
      throw transition(
        record,
        "only terminal jobs can be explicitly redistilled",
      );
    }
    return subject.parse({
      ...subject.identity(current),
      attempts: current.attempts,
      last_error: null,
      lease_generation: current.lease_generation,
      next_retry_at: null,
      skip_reason: null,
      state: "pending",
      updated_at: recordedAt,
      validation_failures: 0,
    });
  }

  function activeJob(
    current: TJob,
    state: "awaiting_finalize" | "processing",
    updatedAt: string,
  ): TJob {
    return subject.parse({ ...current, state, updated_at: updatedAt });
  }

  function terminalJob(
    current: TJob,
    state: "done" | "skipped",
    updatedAt: string,
    lastError: string | null,
    skipReason: string | null,
  ): TJob {
    return subject.parse({
      ...subject.identity(current),
      attempts: current.attempts,
      last_error: lastError,
      lease_generation: current.lease_generation,
      next_retry_at: null,
      skip_reason: skipReason,
      state,
      updated_at: updatedAt,
      validation_failures: current.validation_failures,
    });
  }

  return {
    apply,
    createRecord(request) {
      return {
        payload: payloadSchema(request.type).parse(request.payload),
        record_id: EventIdSchema.parse(request.eventId),
        record_type: request.type,
        recorded_at: IsoDateTimeSchema.parse(request.recordedAt),
        schema_version: 1,
        transaction_id: TransactionIdSchema.parse(request.transactionId),
      };
    },
    recordTypes,
    reduce,
  };
}

function recordTimestamp(record: CanonicalJsonlRecord): number {
  const timestamp = Date.parse(record.recorded_at);
  return Number.isNaN(timestamp) ? Number.MAX_SAFE_INTEGER : timestamp;
}

function recordPayloadNumber(
  record: CanonicalJsonlRecord,
  key: string,
): number {
  if (record.payload === null || typeof record.payload !== "object") {
    return Number.NaN;
  }
  const payload = record.payload as Record<string, unknown>;
  return typeof payload[key] === "number"
    ? (payload[key] as number)
    : Number.NaN;
}

function assertMatchingJob(
  current: JobLifecycle,
  jobId: string,
  record: CanonicalJsonlRecord,
): void {
  if (jobId !== current.job_id) {
    throw transition(record, "event job_id does not match aggregate");
  }
}

function assertActiveGeneration(
  current: JobLifecycle,
  generation: number,
  record: CanonicalJsonlRecord,
): void {
  if (current.state !== "processing" && current.state !== "awaiting_finalize") {
    throw transition(record, `job ${current.job_id} has no active lease`);
  }
  if (generation !== current.lease_generation) {
    throw transition(record, "event lease_generation is stale");
  }
}

function payloadJobId(record: CanonicalJsonlRecord): string {
  if (
    record.payload === null ||
    typeof record.payload !== "object" ||
    !("job_id" in record.payload) ||
    typeof record.payload.job_id !== "string"
  ) {
    throw stateError(
      "DISTILL_JOB_EVENT_INVALID",
      "job event payload requires job_id",
      record,
    );
  }
  return record.payload.job_id;
}

function transition(
  record: CanonicalJsonlRecord,
  message: string,
): DistillJobStateError {
  return stateError("DISTILL_JOB_TRANSITION_INVALID", message, record);
}

function stateError(
  code: DistillJobStateErrorCode,
  message: string,
  record: CanonicalJsonlRecord,
  cause?: unknown,
): DistillJobStateError {
  return new DistillJobStateError(
    code,
    message,
    record.record_id,
    record.record_type,
    cause === undefined ? undefined : { cause },
  );
}

/** Review-thread jobs (`DistillationJob*`, legacy `DistillJob` snapshots). */
const THREAD_JOBS = createJobStateMachine<DistillJob>({
  createdPayload: CreatedPayloadSchema,
  duplicateMessage: (job) =>
    `thread ${job.thread_id} already has a job for ${job.distillation_key}`,
  identity: jobIdentity,
  identityFromCreated: (payload) => {
    const created = payload as z.infer<typeof CreatedPayloadSchema>;
    return {
      distillation_key: created.distillation_key,
      job_id: created.job_id,
      repo_id: created.repo_id,
      thread_id: created.thread_id,
    };
  },
  legacySnapshotType: "DistillJob",
  obsoletedPayload: ObsoletedPayloadSchema,
  parse: (value) => DistillJobSchema.parse(value),
  skipReason: SkipReasonSchema,
  types: {
    awaitingFinalize: DISTILLATION_JOB_AWAITING_FINALIZE,
    created: DISTILLATION_JOB_CREATED,
    failed: DISTILLATION_JOB_FAILED,
    leaseExpired: DISTILLATION_JOB_LEASE_EXPIRED,
    leaseRenewed: DISTILLATION_JOB_LEASE_RENEWED,
    leaseRevoked: DISTILLATION_JOB_LEASE_REVOKED,
    leased: DISTILLATION_JOB_LEASED,
    obsoleted: DISTILLATION_JOB_OBSOLETED,
    redistillRequested: DISTILLATION_JOB_REDISTILL_REQUESTED,
    skipped: DISTILLATION_JOB_SKIPPED,
    succeeded: DISTILLATION_JOB_SUCCEEDED,
  },
  uniqueKey: jobUniqueKey,
});

export interface CreateDistillationJobEventRecordRequest<
  TType extends DistillationJobEventType,
> {
  readonly eventId: string;
  readonly payload: DistillationJobEventPayloadByType[TType];
  readonly recordedAt: string;
  readonly transactionId: string;
  readonly type: TType;
}

/** Creates one validated canonical job event without accepting plaintext tokens. */
export function createDistillationJobEventRecord<
  TType extends DistillationJobEventType,
>(
  request: CreateDistillationJobEventRecordRequest<TType>,
): CanonicalJsonlRecord<DistillationJobEventPayloadByType[TType]> {
  return THREAD_JOBS.createRecord(request) as CanonicalJsonlRecord<
    DistillationJobEventPayloadByType[TType]
  >;
}

/** Folds canonical job events by aggregate generation and event time. */
export function reduceDistillationJobRecords(
  records: readonly CanonicalJsonlRecord[],
): DistillJob[] {
  return THREAD_JOBS.reduce(records);
}

/** Applies one canonical event to a single job aggregate. */
export function applyDistillationJobRecord(
  current: DistillJob | undefined,
  record: CanonicalJsonlRecord,
): DistillJob {
  return THREAD_JOBS.apply(current, record);
}

export function jobUniqueKey(
  job: Pick<DistillJob, "distillation_key" | "repo_id" | "thread_id">,
): string {
  return JSON.stringify([job.repo_id, job.thread_id, job.distillation_key]);
}

function jobIdentity(
  job: DistillJob,
): Pick<DistillJob, "distillation_key" | "job_id" | "repo_id" | "thread_id"> {
  return {
    distillation_key: job.distillation_key,
    job_id: job.job_id,
    repo_id: job.repo_id,
    thread_id: job.thread_id,
  };
}
