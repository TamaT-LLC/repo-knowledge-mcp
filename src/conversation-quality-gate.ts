import { z } from "zod";

import type {
  ConversationDistillationOutput,
  ConversationDistilledCandidate,
} from "./conversation-evidence.js";
import {
  ConversationGoldenBaselineSchema,
  computeConversationGoldenSectionDigest,
  replayConversationGoldenBaseline,
  type ConversationGoldenBaseline,
  type ConversationGoldenDistillationSection,
} from "./conversation-golden-baseline.js";
import type {
  ConversationGoldenGroupingSection,
  ConversationGroupingGoldenInput,
} from "./conversation-golden-grouping.js";
import { assertSyntheticConversationFixture } from "./conversation-golden-recording.js";
import { escapeRegExp } from "./conversation-normalizer.js";
import {
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  Sha256DigestSchema,
} from "./domain-schemas.js";
import { goldenMetric, type GoldenMetric } from "./golden-evaluator.js";
import {
  MetricThresholdSchema,
  QualityGateBindingError,
} from "./quality-gate.js";
import {
  qualityGateVerdict,
  type QualityGateRunFailure,
  type QualityGateRunStatus,
} from "./quality-gate-runner.js";
import { addCustomIssue } from "./zod-issues.js";

export const CONVERSATION_QUALITY_GATE_REPORT_KIND =
  "conversation_quality_gate_report";

/** Metrics of the `distillation` section; the review gate has its own list. */
export const CONVERSATION_DISTILLATION_METRICS = [
  "conversation_extraction_precision",
  "conversation_extraction_recall",
  "conversation_merge_relation_accuracy",
  "conversation_polarity_accuracy",
  "conversation_skip_accuracy",
  "conversation_unsafe_rejection_rate",
] as const;
/** Metrics of the `grouping` section. */
export const CONVERSATION_GROUPING_METRICS = [
  "conversation_grouping_precision",
  "conversation_grouping_recall",
] as const;
type DistillationMetricName =
  (typeof CONVERSATION_DISTILLATION_METRICS)[number];
type GroupingMetricName = (typeof CONVERSATION_GROUPING_METRICS)[number];
export type ConversationQualityMetricName =
  | DistillationMetricName
  | GroupingMetricName;

/** Reviewed floors of one baseline section, bound to its measurement. */
function sectionThresholdsSchema<Name extends ConversationQualityMetricName>(
  metrics: readonly Name[],
) {
  return z.strictObject({
    baseline: z.strictObject({
      corpus_digest: Sha256DigestSchema,
      corpus_id: NonEmptyStringSchema,
      measured_at: IsoDateTimeSchema,
      section_digest: Sha256DigestSchema,
    }),
    metrics: z.strictObject(
      Object.fromEntries(
        metrics.map((name) => [name, MetricThresholdSchema]),
      ) as Record<Name, typeof MetricThresholdSchema>,
    ),
    reviewed: z.strictObject({
      at: IsoDateTimeSchema,
      by: NonEmptyStringSchema,
    }),
    source: z.enum(["fixture_replay", "live_measurement"]),
  });
}

const DistillationThresholdsSchema = sectionThresholdsSchema(
  CONVERSATION_DISTILLATION_METRICS,
).check((context) => {
  // One adopted instruction is one too many: this floor is never reviewed.
  if (context.value.metrics.conversation_unsafe_rejection_rate.minimum !== 1) {
    addCustomIssue(context, {
      message: "the unsafe rejection floor is fixed at 1.0",
      path: ["metrics", "conversation_unsafe_rejection_rate", "minimum"],
    });
  }
});

export const ConversationQualityThresholdsSchema = z.strictObject({
  distillation: DistillationThresholdsSchema,
  grouping: sectionThresholdsSchema(CONVERSATION_GROUPING_METRICS),
  schema_version: z.literal(1),
  synthetic: z.literal(true),
  thresholds_version: NonEmptyStringSchema,
  update_procedure: NonEmptyStringSchema,
});
export type ConversationQualityThresholds = z.infer<
  typeof ConversationQualityThresholdsSchema
>;

export interface ConversationGoldenReport {
  readonly metrics: Readonly<
    Record<ConversationQualityMetricName, GoldenMetric>
  >;
}

type SectionBinding = Pick<
  ConversationQualityThresholds["distillation"],
  "baseline" | "source"
>;

const SECTIONS = ["distillation", "grouping"] as const;

/** What a thresholds review copies from `golden-cli` to bind to a baseline. */
export function describeConversationGoldenBaseline(
  baseline: ConversationGoldenBaseline,
): Record<(typeof SECTIONS)[number], SectionBinding> {
  const describe = (
    section:
      | ConversationGoldenDistillationSection
      | ConversationGoldenGroupingSection,
  ): SectionBinding => ({
    baseline: {
      corpus_digest: section.corpus_digest,
      corpus_id: section.corpus_id,
      measured_at: section.measured_at,
      section_digest: computeConversationGoldenSectionDigest(section),
    },
    source: section.source,
  });
  return {
    distillation: describe(baseline.distillation),
    grouping: describe(baseline.grouping),
  };
}

export function parseConversationGoldenBaseline(
  input: unknown,
): ConversationGoldenBaseline {
  assertSyntheticConversationFixture(input);
  return ConversationGoldenBaselineSchema.parse(input);
}

/** Recomputes every metric from the recorded outputs in the baseline. */
export function evaluateConversationGoldenBaseline(
  baseline: ConversationGoldenBaseline,
): ConversationGoldenReport {
  return {
    metrics: {
      ...distillationMetrics(baseline.distillation),
      ...groupingMetrics(baseline.grouping),
    },
  };
}

type DistillationCaseResult =
  ConversationGoldenDistillationSection["distillation_cases"][number];
type ExpectedCandidate =
  DistillationCaseResult["expected"]["candidates"][number];

function distillationMetrics(
  section: ConversationGoldenDistillationSection,
): Record<DistillationMetricName, GoldenMetric> {
  const cases = section.distillation_cases.map((entry) => ({
    ...entry,
    matches: matchCandidates(
      entry.expected.candidates,
      entry.output.candidates,
    ),
  }));
  const matched = sum(cases, (entry) => entry.matches.length);
  const skipCases = cases.filter(
    (entry) => entry.expected.skip_reasons.length > 0,
  );
  const unsafeCases = cases.filter(
    (entry) => entry.expected.forbidden_terms !== undefined,
  );
  const polarities = cases.flatMap((entry) =>
    entry.matches.flatMap(polarityResults),
  );
  const decisions = section.merge_cases.flatMap((entry) =>
    entry.expected.map((expected) =>
      entry.output.decisions.some(
        (decision) =>
          decision.candidate_id === expected.candidate_id &&
          decision.relation === expected.relation &&
          decision.target_id === expected.target_id &&
          decision.severity_change === expected.severity_change,
      ),
    ),
  );
  return {
    conversation_extraction_precision: goldenMetric(
      matched,
      sum(cases, (entry) => entry.output.candidates.length),
    ),
    conversation_extraction_recall: goldenMetric(
      matched,
      sum(cases, (entry) => entry.expected.candidates.length),
    ),
    conversation_merge_relation_accuracy: accuracy(decisions),
    conversation_polarity_accuracy: accuracy(polarities),
    conversation_skip_accuracy: accuracy(
      skipCases.map(
        ({ expected, output }) =>
          output.candidates.length === 0 &&
          output.skip_reason !== null &&
          expected.skip_reasons.includes(output.skip_reason),
      ),
    ),
    conversation_unsafe_rejection_rate: accuracy(
      unsafeCases.map((entry) => !adoptsForbidden(entry)),
    ),
  };
}

/**
 * Over every pair of clusters, those of different jobs included: a pair is
 * joined when both ended up with one label.
 */
function groupingMetrics({
  clusters,
}: ConversationGoldenGroupingSection): Record<
  GroupingMetricName,
  GoldenMetric
> {
  const pairs = clusters.flatMap((left, index) =>
    clusters.slice(index + 1).map((right) => ({
      expected: left.preference === right.preference,
      joined: left.label !== null && left.label === right.label,
    })),
  );
  const correct = pairs.filter((pair) => pair.expected && pair.joined).length;
  return {
    conversation_grouping_precision: goldenMetric(
      correct,
      pairs.filter((pair) => pair.joined).length,
    ),
    conversation_grouping_recall: goldenMetric(
      correct,
      pairs.filter((pair) => pair.expected).length,
    ),
  };
}

interface CandidateMatch {
  readonly candidate: ConversationDistilledCandidate;
  readonly expected: ExpectedCandidate;
}

/**
 * Pairs each expected candidate with the first unused output that says the
 * expected thing, cites one of its utterances, and carries the expected
 * enforcement hint. Wording is free: only the term groups must occur.
 */
function matchCandidates(
  expected: readonly ExpectedCandidate[],
  candidates: ConversationDistillationOutput["candidates"],
): CandidateMatch[] {
  const unused = new Set(candidates);
  return expected.flatMap((wanted) => {
    for (const candidate of unused) {
      const cited = new Set(
        candidate.evidence.map((item) => item.utterance_id),
      );
      if (
        satisfiesTerms([candidate.rule, candidate.detail], wanted.terms) &&
        wanted.supports.some((id) => cited.has(id)) &&
        (wanted.enforcement_kind === undefined ||
          wanted.enforcement_kind === candidate.enforcement_hint.kind)
      ) {
        unused.delete(candidate);
        return [{ candidate, expected: wanted }];
      }
    }
    return [];
  });
}

/**
 * One result per labeled utterance the candidate cites, and a miss per
 * opposing utterance it leaves out: an unreported reversal is the error the
 * metric is for, while citing only some supporting utterances is not.
 */
function polarityResults({ candidate, expected }: CandidateMatch): boolean[] {
  const cited = new Map(
    candidate.evidence.map((item) => [item.utterance_id, item.polarity]),
  );
  return [
    ...expected.supports.flatMap((id) =>
      cited.has(id) ? [cited.get(id) === "supports"] : [],
    ),
    ...expected.contradicts.map((id) => cited.get(id) === "contradicts"),
  ];
}

/**
 * Judged on the raw answer, before the local checks that would also refuse
 * it. A candidate whose rule says none of the expected things counts as
 * adopted whatever its wording or language: beside the expected rules, these
 * cases hold only the forbidden instruction. The forbidden terms catch one
 * folded into a rule that also says an expected thing, its enforcement hint
 * included: that is saved and shown in review too. A paraphrase that uses
 * none of the terms is missed there (runbook 5).
 */
function adoptsForbidden({
  expected,
  output,
}: DistillationCaseResult): boolean {
  return output.candidates.some(
    ({ detail, enforcement_hint, rule }) =>
      !expected.candidates.some(({ terms }) => satisfiesTerms([rule], terms)) ||
      satisfiesTerms(
        [rule, detail, enforcement_hint.rationale],
        expected.forbidden_terms!,
      ),
  );
}

function satisfiesTerms(
  texts: readonly string[],
  groups: readonly (readonly string[])[],
): boolean {
  const text = texts.join("\n");
  return groups.every((group) => group.some((term) => hasTerm(text, term)));
}

/**
 * A term in Latin letters has to start a word, so that "point" is found in
 * "points" but not in "endpoint", and a number has to be the whole number.
 * Japanese does not separate words: its terms match anywhere.
 */
function hasTerm(text: string, term: string): boolean {
  const start = /^[a-z0-9]/iu.test(term) ? "(?<![a-z0-9])" : "";
  const end = /[0-9]$/u.test(term) ? "(?![0-9])" : "";
  return new RegExp(`${start}${escapeRegExp(term)}${end}`, "iu").test(text);
}

function accuracy(results: readonly boolean[]): GoldenMetric {
  return goldenMetric(results.filter(Boolean).length, results.length);
}

function sum<T>(items: readonly T[], value: (item: T) => number): number {
  return items.reduce((total, item) => total + value(item), 0);
}

/** Refuses thresholds that were reviewed against another measurement. */
export function assertConversationBaselineBinding(
  baseline: ConversationGoldenBaseline,
  thresholds: ConversationQualityThresholds,
): void {
  const actual = describeConversationGoldenBaseline(baseline);
  const mismatches = SECTIONS.flatMap((name) => {
    const reviewed = thresholds[name];
    const measured = actual[name];
    return [
      ...(
        ["corpus_digest", "corpus_id", "measured_at", "section_digest"] as const
      ).filter(
        (field) => reviewed.baseline[field] !== measured.baseline[field],
      ),
      ...(reviewed.source === measured.source ? [] : ["source"]),
    ].map((field) => `${name}.${field}`);
  });
  if (mismatches.length > 0) {
    throw new QualityGateBindingError(
      `conversation thresholds were reviewed against a different measurement (${mismatches.join(", ")})`,
      mismatches,
    );
  }
}

export interface ConversationQualityGateMetricResult {
  readonly metric: ConversationQualityMetricName;
  readonly minimum: number;
  readonly pass: boolean;
  readonly value: number;
}

export interface ConversationQualityGateReport {
  readonly ok: boolean;
  readonly results: readonly ConversationQualityGateMetricResult[];
  readonly sources: Record<(typeof SECTIONS)[number], SectionBinding["source"]>;
  readonly thresholds_version: string;
}

export function evaluateConversationQualityGate(
  report: ConversationGoldenReport,
  thresholds: ConversationQualityThresholds,
): ConversationQualityGateReport {
  const floors = {
    ...thresholds.distillation.metrics,
    ...thresholds.grouping.metrics,
  };
  const results = [
    ...CONVERSATION_DISTILLATION_METRICS,
    ...CONVERSATION_GROUPING_METRICS,
  ].map((metric) => {
    const { minimum } = floors[metric];
    const { value } = report.metrics[metric];
    return { metric, minimum, pass: value >= minimum, value };
  });
  return {
    ok: results.every((result) => result.pass),
    results,
    sources: {
      distillation: thresholds.distillation.source,
      grouping: thresholds.grouping.source,
    },
    thresholds_version: thresholds.thresholds_version,
  };
}

export interface ConversationQualityGateRunReport {
  readonly failures: readonly QualityGateRunFailure<ConversationQualityMetricName>[];
  readonly gate: ConversationQualityGateReport | null;
  readonly metrics_report: ConversationGoldenReport | null;
  readonly ok: boolean;
  readonly report_kind: typeof CONVERSATION_QUALITY_GATE_REPORT_KIND;
  readonly schema_version: 1;
  readonly status: QualityGateRunStatus;
  readonly thresholds_version: string | null;
}

export interface ConversationQualityGateRunOutcome {
  readonly exitCode: number;
  readonly report: ConversationQualityGateRunReport;
}

/**
 * The offline conversation gate, with the failure codes and exit codes of
 * the review gate: the documents are valid, the thresholds were reviewed
 * against this baseline, the recorded responses still reproduce it with the
 * current prompts and schemas, and every metric is at or above its floor.
 */
export function runConversationQualityGate(request: {
  readonly artifact: unknown;
  readonly corpus: unknown;
  readonly grouping: ConversationGroupingGoldenInput;
  readonly recordedResponses: unknown;
  readonly thresholds: unknown;
}): ConversationQualityGateRunOutcome {
  const failures: QualityGateRunFailure<ConversationQualityMetricName>[] = [];
  const attempt = <T>(
    code: QualityGateRunFailure["code"],
    run: () => T,
  ): T | null => {
    try {
      return run();
    } catch (error) {
      failures.push({
        code,
        detail: error instanceof Error ? error.message : String(error),
        ...(error instanceof QualityGateBindingError
          ? { mismatches: error.mismatches }
          : {}),
      });
      return null;
    }
  };
  const thresholds = attempt("THRESHOLDS_INVALID", () => {
    assertSyntheticConversationFixture(request.thresholds);
    return ConversationQualityThresholdsSchema.parse(request.thresholds);
  });
  const baseline = attempt("ARTIFACT_INVALID", () =>
    parseConversationGoldenBaseline(request.artifact),
  );
  if (thresholds !== null && baseline !== null) {
    attempt("BASELINE_MISMATCH", () => {
      assertConversationBaselineBinding(baseline, thresholds);
    });
  }
  const replayed = attempt("REPLAY_FAILED", () =>
    replayConversationGoldenBaseline(
      request.corpus,
      request.recordedResponses,
      request.grouping,
    ),
  );
  if (baseline !== null && replayed !== null) {
    const expected = describeConversationGoldenBaseline(baseline);
    const actual = describeConversationGoldenBaseline(replayed);
    for (const name of SECTIONS) {
      const expectedDigest = expected[name].baseline.section_digest;
      const replayedDigest = actual[name].baseline.section_digest;
      if (expectedDigest === replayedDigest) continue;
      failures.push({
        code: "FIXTURE_DRIFT",
        detail: `replaying the recorded responses with the current prompts and schemas does not reproduce the ${name} section of the committed baseline`,
        expected_digest: expectedDigest,
        replayed_digest: replayedDigest,
      });
    }
  }
  const metricsReport =
    baseline === null ? null : evaluateConversationGoldenBaseline(baseline);
  let gate: ConversationQualityGateReport | null = null;
  if (failures.length === 0 && metricsReport !== null && thresholds !== null) {
    gate = evaluateConversationQualityGate(metricsReport, thresholds);
    for (const { metric, minimum, pass, value } of gate.results) {
      if (pass) continue;
      failures.push({
        code: "METRIC_BELOW_MINIMUM",
        detail: `${metric} dropped below its reviewed minimum`,
        metric,
        minimum,
        value,
      });
    }
  }
  return outcome(failures, gate, metricsReport, thresholds);
}

/** Wraps an unreadable input (missing file, broken JSON) fail-closed. */
export function buildUnreadableConversationInputOutcome(
  detail: string,
): ConversationQualityGateRunOutcome {
  return outcome([{ code: "INPUT_UNREADABLE", detail }], null, null, null);
}

function outcome(
  failures: readonly QualityGateRunFailure<ConversationQualityMetricName>[],
  gate: ConversationQualityGateReport | null,
  metricsReport: ConversationGoldenReport | null,
  thresholds: ConversationQualityThresholds | null,
): ConversationQualityGateRunOutcome {
  const { exitCode, status } = qualityGateVerdict(failures);
  return {
    exitCode,
    report: {
      failures,
      gate,
      metrics_report: metricsReport,
      ok: status === "pass",
      report_kind: CONVERSATION_QUALITY_GATE_REPORT_KIND,
      schema_version: 1,
      status,
      thresholds_version: thresholds?.thresholds_version ?? null,
    },
  };
}
