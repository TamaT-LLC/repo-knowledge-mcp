import { z } from "zod";

import type { CanonicalJsonlRecord } from "./canonical-jsonl.js";
import { compareCodeUnits, sortAndDedupeStrings } from "./canonical.js";
import { ConversationSkipReasonSchema } from "./conversation-job-state.js";
import {
  ConversationSourceSchema,
  UtteranceIdSchema,
} from "./conversation-records.js";
import {
  type ThresholdCounts,
  type ThresholdEntry,
  thresholdCounts,
  withoutPseudoSessionCopies,
} from "./conversation-threshold.js";
import {
  CandidateIdSchema,
  EvidenceIdSchema,
  IsoDateTimeSchema,
  JobIdSchema,
  KnowledgeIdSchema,
  NonEmptyStringSchema,
  ReceiptIdSchema,
  RepositoryIdSchema,
  Sha256DigestSchema,
} from "./domain-schemas.js";

/** Conversation evidence, conflicts, and revision links (design: ConversationEvidence). */
export const CONVERSATION_EVIDENCE_EVENTS_FILE =
  "events/conversation_evidence.jsonl";
/** Receipts of `submit_conversation_distillation`, beside the review receipts. */
export const CONVERSATION_SUBMISSIONS_EVENTS_FILE =
  "events/conversation_submissions.jsonl";

export const CONVERSATION_RECORD_TYPES = {
  conflictRecorded: "ConversationConflictRecorded",
  crossStoreConflictRecorded: "ConversationCrossStoreConflictRecorded",
  crossStoreLinkRecorded: "ConversationCrossStoreLinkRecorded",
  evidenceCreated: "ConversationEvidenceCreated",
  evidenceSuperseded: "ConversationEvidenceSuperseded",
  evidenceWithdrawn: "ConversationEvidenceWithdrawn",
  revisionEvidenceLinked: "ConversationRevisionEvidenceLinked",
  submissionReceipt: "ConversationSubmissionReceipt",
} as const;

/**
 * Record types folded by {@link reduceConversationRecords}. They are kept
 * out of the review evidence types on purpose: the review reducer would
 * parse them as `KnowledgeEvidence` and fail.
 */
export const CONVERSATION_EVIDENCE_RECORD_TYPES: ReadonlySet<string> = new Set(
  Object.values(CONVERSATION_RECORD_TYPES),
);

const KeyIdSchema = z
  .string()
  .regex(/^[0-9a-f]{16}$/u, "must be 16 lowercase hex digits");

export const ConversationEvidenceSchema = z.strictObject({
  evidence_id: EvidenceIdSchema,
  knowledge_id: KnowledgeIdSchema,
  utterance_id: UtteranceIdSchema,
  source: ConversationSourceSchema,
  session_key: z
    .string()
    .regex(/^ses_[0-9a-f]{32}$/u, "must be ses_ + 32 lowercase hex digits"),
  session_kind: z.enum(["real", "pseudo"]),
  key_id: KeyIdSchema,
  /** `repo_id` of a registered repository, otherwise `prj_` + 32 hex. */
  project_key: NonEmptyStringSchema,
  observed_at: IsoDateTimeSchema,
  polarity: z.enum(["supports", "contradicts"]),
  signals: z.array(NonEmptyStringSchema),
  human_tier: z.enum(["human", "sdk_allowlisted"]),
  status: z.enum(["active", "superseded", "withdrawn"]),
});
export type ConversationEvidence = z.infer<typeof ConversationEvidenceSchema>;

export const ConversationConflictSchema = z.strictObject({
  conflict_id: NonEmptyStringSchema,
  /** The two knowledge items, in code-unit order. */
  knowledge_ids: z
    .tuple([KnowledgeIdSchema, KnowledgeIdSchema])
    .refine(
      ([left, right]) => left < right,
      "must be two sorted, distinct ids",
    ),
  newer_knowledge_id: KnowledgeIdSchema,
  job_id: JobIdSchema,
  recorded_at: IsoDateTimeSchema,
});
export type ConversationConflict = z.infer<typeof ConversationConflictSchema>;

/**
 * A rule of this store that says the same as, or overlaps, a rule of another
 * store. Written only to the store that finalized; the remote rule's status
 * is not recorded, so readers look it up in the remote store.
 */
export const ConversationCrossStoreLinkSchema = z.strictObject({
  relation_id: NonEmptyStringSchema,
  local_knowledge_id: KnowledgeIdSchema,
  remote: z.strictObject({
    /** The repository's `repo_id`, or `rk:global`. */
    store_id: RepositoryIdSchema,
    knowledge_id: KnowledgeIdSchema,
  }),
  job_id: JobIdSchema,
  recorded_at: IsoDateTimeSchema,
});

/** The same reference for two rules that ask for the opposite. */
export const ConversationCrossStoreConflictSchema =
  ConversationCrossStoreLinkSchema.extend({
    /** By newest supporting evidence; shown in review, never used to filter. */
    newer_side: z.enum(["local", "remote"]),
  });

export type ConversationCrossStoreRelation =
  | ({ readonly kind: "conflict" } & z.infer<
      typeof ConversationCrossStoreConflictSchema
    >)
  | ({ readonly kind: "link" } & z.infer<
      typeof ConversationCrossStoreLinkSchema
    >);

/**
 * Conversation evidence behind a revision proposal. The proposal's own
 * `evidence_ids` stay empty: readers resolve them as review evidence.
 */
export const ConversationRevisionEvidenceLinkSchema = z.strictObject({
  proposal_id: NonEmptyStringSchema,
  evidence_ids: z.array(EvidenceIdSchema).min(1),
});
export type ConversationRevisionEvidenceLink = z.infer<
  typeof ConversationRevisionEvidenceLinkSchema
>;

export type ConversationSkipReason = z.infer<
  typeof ConversationSkipReasonSchema
>;

const UtteranceEvidenceSchema = z.strictObject({
  utterance_id: UtteranceIdSchema,
  polarity: z.enum(["supports", "contradicts"]),
});

const TagSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/u);

export const ConversationDistilledCandidateSchema = z.strictObject({
  rule: NonEmptyStringSchema,
  detail: NonEmptyStringSchema,
  category: z.enum([
    "style",
    "naming",
    "architecture",
    "error-handling",
    "security",
    "perf",
    "test",
    "docs",
    "other",
  ]),
  tags: z.array(TagSchema).max(5),
  scope: z.array(NonEmptyStringSchema.max(512)),
  severity: z.enum(["must", "should", "consider"]),
  confidence: z.number().min(0).max(1),
  evidence: z.array(UtteranceEvidenceSchema).min(1),
  enforcement_hint: z.strictObject({
    kind: z.enum(["prose", "hook", "skill", "permission"]),
    rationale: NonEmptyStringSchema,
  }),
});
export type ConversationDistilledCandidate = z.infer<
  typeof ConversationDistilledCandidateSchema
>;

export const ConversationDistillationOutputSchema = z.strictObject({
  candidates: z.array(ConversationDistilledCandidateSchema),
  skip_reason: ConversationSkipReasonSchema.nullable(),
});
export type ConversationDistillationOutput = z.infer<
  typeof ConversationDistillationOutputSchema
>;

export const ConversationExtractCandidateSchema = z.strictObject({
  candidate_id: CandidateIdSchema,
  candidate: ConversationDistilledCandidateSchema,
});
export type ConversationExtractCandidate = z.infer<
  typeof ConversationExtractCandidateSchema
>;

/** `conversation-merge-v1`: the review relations plus `contradicts`. */
export const ConversationMergeDecisionSchema = z
  .strictObject({
    candidate_id: CandidateIdSchema,
    relation: z.enum(["same", "overlaps", "contradicts", "different"]),
    target_id: KnowledgeIdSchema.optional(),
    severity_change: z.enum(["raise"]).optional(),
  })
  .refine(
    (decision) =>
      (decision.relation === "different") ===
      (decision.target_id === undefined),
    "target_id is required for same, overlaps, and contradicts, and forbidden for different",
  )
  .refine(
    (decision) =>
      decision.severity_change === undefined || decision.relation === "same",
    "severity_change is allowed only with relation same",
  );
export type ConversationMergeDecision = z.infer<
  typeof ConversationMergeDecisionSchema
>;

const sortedIds = <T extends z.ZodType<string>>(item: T) =>
  z
    .array(item)
    .refine(
      (values) =>
        values.every(
          (value, index) => index === 0 || values[index - 1]! < value,
        ),
      "must be sorted and unique",
    );

export const ConversationExtractStableResponseSchema = z.discriminatedUnion(
  "state",
  [
    z.strictObject({
      state: z.literal("merge_decision_required"),
      candidates: z.array(ConversationExtractCandidateSchema).min(1),
      /** Candidates the local checks rejected (design: ローカル検証). */
      validation_failures: z.number().int().nonnegative(),
    }),
    z.strictObject({
      state: z.literal("skipped"),
      skip_reason: z.union([
        ConversationSkipReasonSchema,
        z.literal("superseded_context"),
      ]),
    }),
  ],
);

export const ConversationFinalizeStableResponseSchema = z.strictObject({
  state: z.literal("completed"),
  created_proposed: sortedIds(KnowledgeIdSchema),
  merged_evidence: sortedIds(EvidenceIdSchema),
  revision_proposals: sortedIds(NonEmptyStringSchema),
  conflicts: sortedIds(NonEmptyStringSchema),
  /** `relation_id`s, present only when the finalize recorded some. */
  cross_store_conflicts: sortedIds(NonEmptyStringSchema).min(1).optional(),
  cross_store_links: sortedIds(NonEmptyStringSchema).min(1).optional(),
});

const ReceiptBaseShape = {
  committed_at: IsoDateTimeSchema,
  job_id: JobIdSchema,
  receipt_id: ReceiptIdSchema,
  request_sha256: Sha256DigestSchema,
  submission_id: NonEmptyStringSchema,
};

/**
 * Shares the review receipt's fields; only `stable_response` differs. A
 * separate type keeps the review receipt union strict and unchanged.
 */
export const ConversationSubmissionReceiptSchema = z.discriminatedUnion(
  "phase",
  [
    z.strictObject({
      ...ReceiptBaseShape,
      phase: z.literal("extract"),
      stable_response: ConversationExtractStableResponseSchema,
    }),
    z.strictObject({
      ...ReceiptBaseShape,
      phase: z.literal("finalize"),
      stable_response: ConversationFinalizeStableResponseSchema,
    }),
  ],
);
export type ConversationSubmissionReceipt = z.infer<
  typeof ConversationSubmissionReceiptSchema
>;

export interface ReducedConversationRecords {
  readonly conversationConflicts: readonly ConversationConflict[];
  readonly conversationCrossStoreRelations: readonly ConversationCrossStoreRelation[];
  readonly conversationEvidence: readonly ConversationEvidence[];
  readonly conversationRevisionLinks: readonly ConversationRevisionEvidenceLink[];
  readonly conversationSubmissionReceipts: readonly ConversationSubmissionReceipt[];
}

export class ConversationRecordError extends Error {
  constructor(
    readonly recordId: string,
    readonly recordType: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ConversationRecordError";
  }
}

function parse<T>(record: CanonicalJsonlRecord, schema: z.ZodType<T>): T {
  const parsed = schema.safeParse(record.payload);
  if (parsed.success) return parsed.data;
  throw new ConversationRecordError(
    record.record_id,
    record.record_type,
    parsed.error.message,
    { cause: parsed.error },
  );
}

/**
 * Folds conversation records in canonical order. Evidence is keyed by
 * `evidence_id`; once superseded or withdrawn it stays so, so a repeated
 * purge or reset-key stage changes nothing.
 */
export function reduceConversationRecords(
  records: readonly CanonicalJsonlRecord[],
): ReducedConversationRecords {
  const evidence = new Map<string, ConversationEvidence>();
  const conflicts = new Map<string, ConversationConflict>();
  const relations = new Map<string, ConversationCrossStoreRelation>();
  const links = new Map<string, ConversationRevisionEvidenceLink>();
  const receipts = new Map<string, ConversationSubmissionReceipt>();
  for (const record of records) {
    switch (record.record_type) {
      case CONVERSATION_RECORD_TYPES.evidenceCreated: {
        const value = parse(record, ConversationEvidenceSchema);
        if (!evidence.has(value.evidence_id)) {
          evidence.set(value.evidence_id, value);
        }
        break;
      }
      case CONVERSATION_RECORD_TYPES.evidenceSuperseded:
      case CONVERSATION_RECORD_TYPES.evidenceWithdrawn: {
        const value = parse(record, ConversationEvidenceSchema);
        const current = evidence.get(value.evidence_id) ?? value;
        if (current.status === "active") {
          evidence.set(value.evidence_id, {
            ...current,
            status:
              record.record_type === CONVERSATION_RECORD_TYPES.evidenceWithdrawn
                ? "withdrawn"
                : "superseded",
          });
        }
        break;
      }
      case CONVERSATION_RECORD_TYPES.conflictRecorded: {
        const value = parse(record, ConversationConflictSchema);
        conflicts.set(value.conflict_id, value);
        break;
      }
      case CONVERSATION_RECORD_TYPES.crossStoreConflictRecorded: {
        const value = parse(record, ConversationCrossStoreConflictSchema);
        relations.set(value.relation_id, { kind: "conflict", ...value });
        break;
      }
      case CONVERSATION_RECORD_TYPES.crossStoreLinkRecorded: {
        const value = parse(record, ConversationCrossStoreLinkSchema);
        relations.set(value.relation_id, { kind: "link", ...value });
        break;
      }
      case CONVERSATION_RECORD_TYPES.revisionEvidenceLinked: {
        const value = parse(record, ConversationRevisionEvidenceLinkSchema);
        links.set(value.proposal_id, {
          ...value,
          evidence_ids: sortAndDedupeStrings(value.evidence_ids),
        });
        break;
      }
      case CONVERSATION_RECORD_TYPES.submissionReceipt: {
        const value = parse(record, ConversationSubmissionReceiptSchema);
        receipts.set(value.receipt_id, value);
        break;
      }
      default:
        break;
    }
  }
  const sorted = <T>(map: ReadonlyMap<string, T>) =>
    [...map.entries()]
      .sort(([left], [right]) => compareCodeUnits(left, right))
      .map(([, value]) => value);
  return {
    conversationConflicts: sorted(conflicts),
    conversationCrossStoreRelations: sorted(relations),
    conversationEvidence: sorted(evidence),
    conversationRevisionLinks: sorted(links),
    conversationSubmissionReceipts: sorted(receipts),
  };
}

/** Distinct sessions and projects, by the tier of the utterances. */
export type ConversationTierCounts = Readonly<
  Record<
    ConversationEvidence["human_tier"],
    { readonly projects: number; readonly sessions: number }
  >
>;

/**
 * Distinct sessions and projects behind one knowledge item. Holds counts
 * only: whether they meet the thresholds is decided when they are read, so
 * a changed threshold needs no reindex.
 */
export interface ConversationEvidenceCounts extends ThresholdCounts {
  readonly by_human_tier: ConversationTierCounts;
  readonly knowledge_id: string;
  readonly first_observed_at: string;
  readonly last_observed_at: string;
}

/** Starts the `project_key` of a project that is not a repository. */
export const PATH_PROJECT_KEY_PREFIX = "prj_";

/**
 * Active `supports` evidence, by knowledge, without the pseudo-session copies
 * of real sessions: what the counts and the thresholds are about.
 */
export function countedConversationEvidence(
  evidence: readonly ConversationEvidence[],
): Map<string, ConversationEvidence[]> {
  const byKnowledge = Map.groupBy(
    evidence.filter(
      (item) => item.status === "active" && item.polarity === "supports",
    ),
    (item) => item.knowledge_id,
  );
  return new Map(
    [...byKnowledge].map(([knowledgeId, items]) => [
      knowledgeId,
      withoutPseudoSessionCopies(
        items.map((item) => ({ ...thresholdEntry(item), item })),
      ).map((entry) => entry.item),
    ]),
  );
}

function thresholdEntry(item: ConversationEvidence): ThresholdEntry {
  return {
    project: item.project_key,
    real: item.session_kind === "real",
    repository: !item.project_key.startsWith(PATH_PROJECT_KEY_PREFIX),
    session: item.session_key,
    signals: item.signals,
    time: Date.parse(item.observed_at),
  };
}

/** Distinct sessions and projects of the evidence, by `human_tier`. */
export function conversationTierCounts(
  evidence: readonly ConversationEvidence[],
): ConversationTierCounts {
  const distinct = (tier: ConversationEvidence["human_tier"]) => {
    const items = evidence.filter((item) => item.human_tier === tier);
    return {
      projects: new Set(items.map((item) => item.project_key)).size,
      sessions: new Set(items.map((item) => item.session_key)).size,
    };
  };
  return {
    human: distinct("human"),
    sdk_allowlisted: distinct("sdk_allowlisted"),
  };
}

/**
 * Counts active `supports` evidence per knowledge (design: projection): the
 * thresholds count these, and `evidence_count` adds the session count.
 */
export function conversationEvidenceCounts(
  evidence: readonly ConversationEvidence[],
): ConversationEvidenceCounts[] {
  return [...countedConversationEvidence(evidence)]
    .sort(([left], [right]) => compareCodeUnits(left, right))
    .map(([knowledgeId, items]) => {
      const times = items
        .map((item) => item.observed_at)
        .sort((left, right) => Date.parse(left) - Date.parse(right));
      return {
        ...thresholdCounts(items.map(thresholdEntry)),
        by_human_tier: conversationTierCounts(items),
        first_observed_at: times[0]!,
        knowledge_id: knowledgeId,
        last_observed_at: times.at(-1)!,
      };
    });
}

/**
 * True when any active conversation evidence names the knowledge. The PR-side
 * automatic stale paths consult it (M4-AC-044): any polarity counts, as the
 * knowledge is then still under conversation review.
 */
export function hasActiveConversationEvidence(
  evidence: readonly ConversationEvidence[],
  knowledgeId: string,
): boolean {
  return evidence.some(
    (item) => item.knowledge_id === knowledgeId && item.status === "active",
  );
}
