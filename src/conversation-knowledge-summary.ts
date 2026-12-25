import { z } from "zod";
import {
  type ConversationConflict,
  type ConversationTierCounts,
  conversationTierCounts,
  countedConversationEvidence,
} from "./conversation-evidence.js";
import {
  type ConversationThresholds,
  meetsThreshold,
  thresholdCounts,
} from "./conversation-threshold.js";
import { IsoDateTimeSchema } from "./domain-schemas.js";
import type { CanonicalProjectionSnapshot } from "./sqlite-projection.js";
import type { KnowledgeFrontmatter } from "./knowledge-document.js";

// Not compileWhenHot: compiling measured no faster.
export const EnforcementHintSchema = z.object({
  kind: z.enum(["hook", "skill", "permission", "prose"]),
  rationale: z.string(),
});
export type EnforcementHint = z.infer<typeof EnforcementHintSchema>;

export function enforcementHint(
  frontmatter: KnowledgeFrontmatter,
): EnforcementHint | null {
  const parsed = EnforcementHintSchema.safeParse(frontmatter.enforcement_hint);
  return parsed.success ? parsed.data : null;
}

export const ConversationSummarySchema = z.strictObject({
  session_count: z.number().int().nonnegative(),
  project_count: z.number().int().nonnegative(),
  period: z
    .object({ from: IsoDateTimeSchema, to: IsoDateTimeSchema })
    .nullable(),
  enforcement_hint: EnforcementHintSchema.nullable(),
  has_conflict: z.boolean(),
});

// Not compileWhenHot: compiling measured only 1.3× faster.
const ConversationOriginSchema = z.object({
  source: z.literal("conversation"),
});

export function isConversationKnowledge(frontmatter: KnowledgeFrontmatter) {
  return ConversationOriginSchema.validate(frontmatter.origin);
}

/** Expose only aggregates from canonical events, never their IDs or raw payload. */
export function conversationSummary(
  snapshot: CanonicalProjectionSnapshot,
  frontmatter: KnowledgeFrontmatter,
): z.infer<typeof ConversationSummarySchema> {
  const counts = snapshot.domain.conversationCounts.find(
    (entry) => entry.knowledge_id === frontmatter.id,
  );
  return {
    session_count: counts?.session_count ?? 0,
    project_count: counts?.project_count ?? 0,
    period:
      counts === undefined
        ? null
        : { from: counts.first_observed_at, to: counts.last_observed_at },
    has_conflict: openConflicts(snapshot, frontmatter.id).length > 0,
    enforcement_hint: enforcementHint(frontmatter),
  };
}

/** False once a rule is rejected or deprecated: that settles its conflicts. */
export function isLiveKnowledge(knowledge: {
  readonly status: string;
}): boolean {
  return knowledge.status !== "deprecated" && knowledge.status !== "rejected";
}

/** Conflicts of the rule while both sides are live (design: ConversationConflictRecorded). */
export function openConflicts(
  snapshot: CanonicalProjectionSnapshot,
  knowledgeId: string,
): ConversationConflict[] {
  const { domain } = snapshot;
  return domain.conversationConflicts.filter(
    (conflict) =>
      conflict.knowledge_ids.includes(knowledgeId) &&
      conflict.knowledge_ids.every((id) =>
        domain.knowledge.some(
          (knowledge) => knowledge.id === id && isLiveKnowledge(knowledge),
        ),
      ),
  );
}

/** True when some rule could be held, so the thresholds have to be read. */
export function hasHoldableKnowledge(
  snapshot: CanonicalProjectionSnapshot,
): boolean {
  return holdableKnowledge(snapshot).length > 0;
}

/**
 * The rules the thresholds decide about: proposed conversation rules. One
 * that a pull-request review also supports is never held, as the thresholds
 * are about conversations alone.
 */
function holdableKnowledge(
  snapshot: CanonicalProjectionSnapshot,
): KnowledgeFrontmatter[] {
  const reviewed = new Set(
    snapshot.domain.evidence
      .filter((item) => item.status === "active")
      .map((item) => item.knowledge_id),
  );
  return snapshot.knowledge
    .map((document) => document.frontmatter)
    .filter(
      (frontmatter) =>
        frontmatter.status === "proposed" &&
        isConversationKnowledge(frontmatter) &&
        !reviewed.has(frontmatter.id),
    );
}

/**
 * Proposed conversation rules below the thresholds (design: 保留), which the
 * review inbox leaves out. Decided at every read and never stored, so a new
 * threshold applies at once.
 */
export function heldKnowledgeIds(
  snapshot: CanonicalProjectionSnapshot,
  storeId: string,
  thresholds: ConversationThresholds,
): Set<string> {
  const counts = new Map(
    snapshot.domain.conversationCounts.map((entry) => [
      entry.knowledge_id,
      entry,
    ]),
  );
  return new Set(
    holdableKnowledge(snapshot)
      .filter(
        (frontmatter) =>
          !meetsThreshold(
            counts.get(frontmatter.id) ?? thresholdCounts([]),
            storeId,
            thresholds,
          ),
      )
      .map((frontmatter) => frontmatter.id),
  );
}

export interface ConversationKnowledgeStats {
  /** Of the active supporting evidence, by the tier of its utterances. */
  readonly by_human_tier: ConversationTierCounts;
  /** Proposed rules the review inbox leaves out for too little evidence. */
  readonly held: number;
  /** Rules that came from conversations, in any status. */
  readonly knowledge: number;
}

/** Aggregates conversation rules over the stores; no IDs and no text. */
export function conversationKnowledgeStats(
  stores: readonly {
    readonly snapshot: CanonicalProjectionSnapshot;
    readonly storeId: string;
  }[],
  /** Null when no rule can be held, so that they were not read. */
  thresholds: ConversationThresholds | null,
): ConversationKnowledgeStats {
  return {
    by_human_tier: conversationTierCounts(
      stores.flatMap(({ snapshot }) =>
        [
          ...countedConversationEvidence(
            snapshot.domain.conversationEvidence,
          ).values(),
        ].flat(),
      ),
    ),
    held:
      thresholds === null
        ? 0
        : stores.reduce(
            (total, { snapshot, storeId }) =>
              total + heldKnowledgeIds(snapshot, storeId, thresholds).size,
            0,
          ),
    knowledge: stores.reduce(
      (total, { snapshot }) =>
        total +
        snapshot.knowledge.filter((document) =>
          isConversationKnowledge(document.frontmatter),
        ).length,
      0,
    ),
  };
}
