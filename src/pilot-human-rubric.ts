import { z } from "zod";

import { IsoDateTimeSchema } from "./domain-schemas.js";
import { addCustomIssue, addDuplicateIdIssues } from "./zod-issues.js";

export const PILOT_HUMAN_RUBRIC_KIND = "m2_pilot_human_rubric";
export const PILOT_RUBRIC_EVALUATION_KIND = "m2_pilot_rubric_evaluation";

const PilotRubricScaleLevelSchema = z.strictObject({
  description: z.string().min(1),
  label: z.string().min(1),
  /**
   * Deterministic floor binding the subjective score to the criteria
   * judgements: a query result may only carry this score when at least
   * `minimum_criteria_met_ratio * criteria_count` criteria are met.
   * Lower scores stay allowed (an evaluator may judge strictly), but a
   * high score without the backing criteria is rejected fail-closed.
   */
  minimum_criteria_met_ratio: z.number().min(0).max(1),
  score: z.number().int(),
});

const PilotRubricCheckpointSchema = z.strictObject({
  day: z.number().int().positive(),
  description: z.string().min(1),
  id: z.string().min(1),
});

const PilotRubricCriterionSchema = z.strictObject({
  description: z.string().min(1),
  id: z.string().min(1),
});

const PilotRubricQuerySchema = z
  .strictObject({
    criteria: z.array(PilotRubricCriterionSchema).min(1),
    id: z.string().min(1),
    intent: z.string().min(1),
    query: z.string().min(1),
  })
  .check((context) => {
    addDuplicateIdIssues(
      context,
      "criteria",
      context.value.criteria.map((criterion) => criterion.id),
      "criterion",
    );
  });

/**
 * Fixed query set plus evaluation criteria for the human "ranking feels
 * right" judgement (§19 M2 completion). The rubric follows the pairwise
 * outcome-ranking rubric style but targets live rankings whose candidates
 * are unknown ahead of time, so each query carries reviewable criteria and
 * every checkpoint reuses the identical query set for comparability.
 */
export const PilotHumanRubricSchema = z
  .strictObject({
    checkpoints: z.array(PilotRubricCheckpointSchema).min(2),
    queries: z.array(PilotRubricQuerySchema).min(1),
    rubric_id: z.string().min(1),
    rubric_kind: z.literal(PILOT_HUMAN_RUBRIC_KIND),
    scale: z.array(PilotRubricScaleLevelSchema).min(2),
    schema_version: z.literal(1),
  })
  .check((context) => {
    const value = context.value;
    addDuplicateIdIssues(
      context,
      "queries",
      value.queries.map((query) => query.id),
    );
    addDuplicateIdIssues(
      context,
      "checkpoints",
      value.checkpoints.map((checkpoint) => checkpoint.id),
    );
    const days = value.checkpoints.map((checkpoint) => checkpoint.day);
    if (new Set(days).size !== days.length) {
      addCustomIssue(context, {
        message: "checkpoint days must be unique",
        path: ["checkpoints"],
      });
    }
    const scores = value.scale.map((level) => level.score);
    if (new Set(scores).size !== scores.length) {
      addCustomIssue(context, {
        message: "scale scores must be unique",
        path: ["scale"],
      });
      return;
    }
    const byScore = [...value.scale].sort(
      (left, right) => left.score - right.score,
    );
    for (let index = 1; index < byScore.length; index += 1) {
      if (
        byScore[index]!.minimum_criteria_met_ratio <
        byScore[index - 1]!.minimum_criteria_met_ratio
      ) {
        addCustomIssue(context, {
          message:
            "minimum_criteria_met_ratio must not decrease as the score increases",
          path: ["scale"],
        });
        return;
      }
    }
  });

export type PilotHumanRubric = z.infer<typeof PilotHumanRubricSchema>;

const PilotRubricCriterionResultSchema = z.strictObject({
  criterion_id: z.string().min(1),
  met: z.boolean(),
});

const PilotRubricQueryResultSchema = z.strictObject({
  criteria: z.array(PilotRubricCriterionResultSchema).min(1),
  notes: z.string().min(1).optional(),
  query_id: z.string().min(1),
  score: z.number().int(),
});

/** One human evaluation pass of the whole rubric at one checkpoint. */
export const PilotRubricEvaluationSchema = z.strictObject({
  checkpoint_id: z.string().min(1),
  evaluated_at: IsoDateTimeSchema,
  evaluation_kind: z.literal(PILOT_RUBRIC_EVALUATION_KIND),
  evaluator: z.string().min(1),
  results: z.array(PilotRubricQueryResultSchema).min(1),
  rubric_id: z.string().min(1),
  schema_version: z.literal(1),
});

export type PilotRubricEvaluation = z.infer<typeof PilotRubricEvaluationSchema>;

/**
 * Cross-validates one evaluation against its rubric: the evaluation must
 * reference the same rubric, an existing checkpoint, every query exactly
 * once with every criterion exactly once, scores on the declared scale,
 * and every score consistent with its level's `minimum_criteria_met_ratio`
 * (an unmet criterion never backs a high score; missing judgements count
 * as not met, fail-closed).
 * Returns human-readable issues; an empty list means the evaluation counts.
 */
export function validatePilotRubricEvaluation(
  rubric: PilotHumanRubric,
  evaluation: PilotRubricEvaluation,
): readonly string[] {
  const evaluatedQueryIds = new Set(
    evaluation.results.map((result) => result.query_id),
  );
  return [
    ...(evaluation.rubric_id === rubric.rubric_id
      ? []
      : [
          `evaluation targets rubric ${evaluation.rubric_id} but the rubric is ${rubric.rubric_id}`,
        ]),
    ...(rubric.checkpoints.some(
      (checkpoint) => checkpoint.id === evaluation.checkpoint_id,
    )
      ? []
      : [`unknown checkpoint ${evaluation.checkpoint_id}`]),
    ...evaluation.results.flatMap((result, index, results) =>
      results.findIndex((other) => other.query_id === result.query_id) < index
        ? [`query ${result.query_id} is evaluated more than once`]
        : queryResultIssues(rubric, result),
    ),
    ...rubric.queries
      .filter((query) => !evaluatedQueryIds.has(query.id))
      .map((query) => `query ${query.id} was not evaluated`),
  ];
}

function queryResultIssues(
  rubric: PilotHumanRubric,
  result: PilotRubricEvaluation["results"][number],
): readonly string[] {
  const query = rubric.queries.find(({ id }) => id === result.query_id);
  if (query === undefined) return [`unknown query ${result.query_id}`];
  const level = rubric.scale.find(({ score }) => score === result.score);
  const issues = criterionIssues(query.id, query.criteria, result.criteria);
  if (level === undefined) {
    return [
      `query ${result.query_id} has score ${String(result.score)} outside the rubric scale`,
      ...issues,
    ];
  }
  const metCount = countMetCriteria(query.criteria, result.criteria);
  const requiredMet = Math.ceil(
    level.minimum_criteria_met_ratio * query.criteria.length,
  );
  return metCount >= requiredMet
    ? issues
    : [
        ...issues,
        `query ${query.id} has score ${String(result.score)} but only ${String(metCount)} of ${String(query.criteria.length)} criteria met (score ${String(result.score)} requires at least ${String(requiredMet)})`,
      ];
}

interface CriterionResult {
  readonly criterion_id: string;
  readonly met: boolean;
}

function criterionIssues(
  queryId: string,
  criteria: readonly { readonly id: string }[],
  results: readonly CriterionResult[],
): readonly string[] {
  const expected = new Set(criteria.map((criterion) => criterion.id));
  const judged = new Set(results.map((result) => result.criterion_id));
  return [
    ...results.flatMap(({ criterion_id: id }, index) => {
      if (results.findIndex((other) => other.criterion_id === id) < index) {
        return [`query ${queryId} judges criterion ${id} more than once`];
      }
      return expected.has(id)
        ? []
        : [`query ${queryId} judges unknown criterion ${id}`];
    }),
    ...[...expected]
      .filter((id) => !judged.has(id))
      .map((id) => `query ${queryId} does not judge criterion ${id}`),
  ];
}

/** Only the first judgement of each known criterion counts. */
function countMetCriteria(
  criteria: readonly { readonly id: string }[],
  results: readonly CriterionResult[],
): number {
  return criteria.filter(
    ({ id }) => results.find((result) => result.criterion_id === id)?.met,
  ).length;
}
