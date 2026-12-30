import { z } from "zod";
import { IsoDateTimeSchema } from "./domain-schemas.js";
import type { CanonicalProjectionSnapshot } from "./sqlite-projection.js";
import type { KnowledgeFrontmatter } from "./knowledge-document.js";

// Not compileWhenHot: compiling measured no faster.
const hint = z.object({
  kind: z.enum(["hook", "skill", "permission", "prose"]),
  rationale: z.string(),
});
export const ConversationSummarySchema = z.strictObject({
  session_count: z.number().int().nonnegative(),
  project_count: z.number().int().nonnegative(),
  period: z
    .object({ from: IsoDateTimeSchema, to: IsoDateTimeSchema })
    .nullable(),
  enforcement_hint: hint.nullable(),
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
  const { domain } = snapshot;
  // A conflict is open while both sides are live (design: ConversationConflictRecorded).
  const hasConflict = domain.conversationConflicts.some(
    (conflict) =>
      conflict.knowledge_ids.includes(frontmatter.id) &&
      conflict.knowledge_ids.every((id) =>
        domain.knowledge.some(
          (k) =>
            k.id === id && k.status !== "deprecated" && k.status !== "rejected",
        ),
      ),
  );
  const counts = domain.conversationCounts.find(
    (entry) => entry.knowledge_id === frontmatter.id,
  );
  const parsed = hint.safeParse(frontmatter.enforcement_hint);
  return {
    session_count: counts?.session_count ?? 0,
    project_count: counts?.project_count ?? 0,
    period:
      counts === undefined
        ? null
        : { from: counts.first_observed_at, to: counts.last_observed_at },
    has_conflict: hasConflict,
    enforcement_hint: parsed.success ? parsed.data : null,
  };
}
