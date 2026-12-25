import { z } from "zod";

import type { CanonicalJsonlRecord } from "./canonical-jsonl.js";
import { UtteranceIdSchema } from "./conversation-records.js";
import {
  createJobStateMachine,
  type JobStateMachine,
} from "./distill-job-state.js";
import {
  checkDistillJobLifecycle,
  distillJobShape,
  JobIdSchema,
  RepositoryIdSchema,
  Sha256DigestSchema,
} from "./domain-schemas.js";

/** Canonical events file of conversation jobs, beside the review events. */
export const CONVERSATION_DISTILLATION_EVENTS_FILE =
  "events/conversation_distillation.jsonl";

export const CONVERSATION_DISTILL_JOB_TYPES = {
  abandoned: "ConversationDistillJobAbandoned",
  awaitingFinalize: "ConversationDistillJobAwaitingFinalize",
  created: "ConversationDistillJobCreated",
  failed: "ConversationDistillJobFailed",
  leaseExpired: "ConversationDistillJobLeaseExpired",
  leaseRenewed: "ConversationDistillJobLeaseRenewed",
  leaseRevoked: "ConversationDistillJobLeaseRevoked",
  leased: "ConversationDistillJobLeased",
  obsoleted: "ConversationDistillJobObsoleted",
  redistillRequested: "ConversationDistillJobRedistillRequested",
  skipped: "ConversationDistillJobSkipped",
  succeeded: "ConversationDistillJobSucceeded",
} as const;

/** Reasons a model may give for not distilling a conversation cluster. */
export const ConversationSkipReasonSchema = z.enum([
  "one_off_request",
  "insufficient_context",
  "not_about_agent_behavior",
  "duplicate_noise",
  "unsafe_instruction",
]);

/**
 * A job may also end as `superseded_context` when a later plan replaces it;
 * like the review job reasons, a model can never claim this one.
 */
const ConversationDistillJobSkipReasonSchema = z.union([
  ConversationSkipReasonSchema,
  z.literal("superseded_context"),
]);

export const ClusterIdSchema = z
  .string()
  .regex(/^cl_[0-9a-f]{32}$/u, "must be cl_ + 32 lowercase hex digits");

const SessionKeySchema = z
  .string()
  .regex(/^ses_[0-9a-f]{32}$/u, "must be ses_ + 32 lowercase hex digits");

/** `repo_id` for a registered repository, otherwise `prj_` + 32 hex. */
const ProjectKeySchema = z.string().min(1);

const KeyIdSchema = z
  .string()
  .regex(/^[0-9a-f]{16}$/u, "must be 16 lowercase hex digits");

function sortedUnique<T extends z.ZodType<string>>(item: T) {
  return z
    .array(item)
    .min(1)
    .refine(
      (values) =>
        values.every(
          (value, index) => index === 0 || values[index - 1]! < value,
        ),
      "must be sorted and unique",
    );
}

/**
 * Who and what a job is about. Session and project keys are kept on the job
 * because the utterances they come from can expire or be purged while the
 * job's history must still say how many sessions and projects it spanned.
 */
const ConversationJobIdentityShape = {
  cluster_id: ClusterIdSchema,
  /** The conversation key that produced the member, session, and project keys. */
  key_id: KeyIdSchema,
  member_utterance_ids: sortedUnique(UtteranceIdSchema),
  project_keys: sortedUnique(ProjectKeySchema),
  session_keys: sortedUnique(SessionKeySchema),
  store_id: RepositoryIdSchema,
};

export const ConversationDistillJobSchema = z
  .strictObject(
    distillJobShape({
      ...ConversationJobIdentityShape,
      skip_reason: ConversationDistillJobSkipReasonSchema.nullable().optional(),
    }),
  )
  .check(checkDistillJobLifecycle);
export type ConversationDistillJob = z.infer<
  typeof ConversationDistillJobSchema
>;

const ConversationDistillJobCreatedPayloadSchema = z.strictObject({
  ...ConversationJobIdentityShape,
  distillation_key: Sha256DigestSchema,
  job_id: JobIdSchema,
});

/** A later plan replaced the job's context; no superseding key is named. */
const ObsoletedPayloadSchema = z.strictObject({
  job_id: JobIdSchema,
  reason: z.literal("superseded_context"),
});

/**
 * An unfinished job whose inputs are gone: a member was purged, or the key
 * that named its members was reset. It fails without a lease, so a worker
 * holding one can no longer finish it.
 */
const ConversationDistillJobAbandonedPayloadSchema = z.strictObject({
  job_id: JobIdSchema,
  /**
   * The job's current generation (0 if never leased). Job events are folded
   * by generation first, so without it this event would sort after any later
   * generation-bearing event of the same job.
   */
  lease_generation: z.number().int().nonnegative(),
  reason: z.enum(["utterances_purged", "key_reset"]),
});

/** The fields a job keeps from its creation through every transition. */
const IDENTITY_FIELDS = Object.keys(
  ConversationDistillJobCreatedPayloadSchema.shape,
) as (keyof ConversationDistillJob)[];

function identity(job: ConversationDistillJob): Record<string, unknown> {
  return Object.fromEntries(
    IDENTITY_FIELDS.map((field) => [field, job[field]]),
  );
}

/**
 * `last_error` codes that say nothing about the job: no provider could be
 * used. A lease that ends with one is not counted in `attempts`, so days
 * without a login neither retire the job nor use up its retries.
 */
export const PROVIDER_UNAVAILABLE_ERRORS: ReadonlySet<string> = new Set([
  "AUTHENTICATION_MISSING",
  "INVALID_CONFIGURATION",
  "TRANSMISSION_NOT_ALLOWED",
]);

/** Pending, leased, or awaiting finalize: the job may still run. */
export function isUnfinished(
  job: Pick<ConversationDistillJob, "state">,
): boolean {
  return (
    job.state === "pending" ||
    job.state === "processing" ||
    job.state === "awaiting_finalize"
  );
}

export function conversationJobUniqueKey(
  job: Pick<
    ConversationDistillJob,
    "cluster_id" | "distillation_key" | "store_id"
  >,
): string {
  return JSON.stringify([job.store_id, job.cluster_id, job.distillation_key]);
}

const CONVERSATION_JOBS: JobStateMachine<ConversationDistillJob> =
  createJobStateMachine<ConversationDistillJob>({
    createdPayload: ConversationDistillJobCreatedPayloadSchema,
    duplicateMessage: (job) =>
      `cluster ${job.cluster_id} already has a job for ${job.distillation_key}`,
    extraEvents: {
      [CONVERSATION_DISTILL_JOB_TYPES.abandoned]: {
        apply(current, payload, recordedAt, fail) {
          const { lease_generation, reason } = payload as z.infer<
            typeof ConversationDistillJobAbandonedPayloadSchema
          >;
          if (lease_generation !== current.lease_generation) {
            throw fail("abandon lease_generation is stale");
          }
          if (!isUnfinished(current)) {
            throw fail("only unfinished jobs can be abandoned");
          }
          return ConversationDistillJobSchema.parse({
            ...identity(current),
            attempts: current.attempts,
            last_error: reason,
            lease_generation: current.lease_generation,
            next_retry_at: null,
            skip_reason: null,
            state: "failed",
            updated_at: recordedAt,
            validation_failures: current.validation_failures,
          });
        },
        payload: ConversationDistillJobAbandonedPayloadSchema,
      },
    },
    identity,
    // The created payload is exactly the identity, already parsed.
    identityFromCreated: (payload) => payload as Record<string, unknown>,
    obsoletedPayload: ObsoletedPayloadSchema,
    parse: (value) => ConversationDistillJobSchema.parse(value),
    skipReason: ConversationSkipReasonSchema,
    types: CONVERSATION_DISTILL_JOB_TYPES,
    uncountedErrors: PROVIDER_UNAVAILABLE_ERRORS,
    uniqueKey: conversationJobUniqueKey,
  });

/** Record types of conversation jobs; disjoint from the review job types. */
export const CONVERSATION_DISTILL_JOB_RECORD_TYPES: ReadonlySet<string> =
  CONVERSATION_JOBS.recordTypes;

export type ConversationDistillJobEventType =
  (typeof CONVERSATION_DISTILL_JOB_TYPES)[keyof typeof CONVERSATION_DISTILL_JOB_TYPES];

/** Creates one validated canonical conversation job event. */
export function createConversationDistillJobEventRecord(request: {
  readonly eventId: string;
  readonly payload: unknown;
  readonly recordedAt: string;
  readonly transactionId: string;
  readonly type: ConversationDistillJobEventType;
}): CanonicalJsonlRecord {
  return CONVERSATION_JOBS.createRecord(request);
}

/** Folds conversation job events, as the review jobs are folded. */
export function reduceConversationDistillJobRecords(
  records: readonly CanonicalJsonlRecord[],
): ConversationDistillJob[] {
  return CONVERSATION_JOBS.reduce(records);
}
