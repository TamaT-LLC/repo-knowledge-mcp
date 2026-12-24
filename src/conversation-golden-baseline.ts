import { z } from "zod";

import { sha256Jcs } from "./canonical.js";
import { isDistillableUtterance } from "./conversation-clustering.js";
import { parseConversationDistillationConfig } from "./conversation-config.js";
import {
  CONVERSATION_OUTPUT_SCHEMA_DIGEST,
  CONVERSATION_PROMPT_DIGEST,
  CONVERSATION_PROMPT_INSTRUCTIONS,
  CONVERSATION_PROMPT_VERSION,
  PROVIDER_MAX_CHARACTERS,
  CONVERSATION_OUTPUT_JSON_SCHEMA,
  assembleConversationInput,
} from "./conversation-distillation-prompt.js";
import {
  ConversationDistillationOutputSchema,
  ConversationDistilledCandidateSchema,
  ConversationExtractCandidateSchema,
  ConversationMergeDecisionSchema,
} from "./conversation-evidence.js";
import { ConversationSkipReasonSchema } from "./conversation-job-state.js";
import {
  CONVERSATION_MERGE_PROMPT_VERSION,
  CONVERSATION_MERGE_SYSTEM_PROMPT,
  checkConversationMergeDecisions,
} from "./conversation-merge-classifier.js";
import {
  ConversationGroupingSectionSchema,
  replayConversationGroupingSection,
  type ConversationGoldenGroupingSection,
  type ConversationGroupingGoldenInput,
} from "./conversation-golden-grouping.js";
import {
  assertRecordedRequests,
  assertSyntheticConversationFixture,
  checkRecordingSource,
  ConversationGoldenError,
  ConversationGoldenRecorder,
  ConversationGoldenRecordingSchema,
  goldenDigestOf,
  recordedOutput,
  RecordingIdentityShape,
  RecordingSourceSchema,
  type ConversationGoldenRecorderOptions,
  type ConversationGoldenRecording,
  type GoldenRequest,
} from "./conversation-golden-recording.js";
import { createConversationDetector } from "./conversation-normalizer.js";
import {
  CONVERSATION_MERGE_OUTPUT_JSON_SCHEMA,
  CONVERSATION_MERGE_OUTPUT_SCHEMA_DIGEST,
  CONVERSATION_MERGE_PROMPT_DIGEST,
  buildConversationDistillationInput,
  buildConversationMergeInput,
  parseConversationDistillationOutput,
  parseConversationMergeOutput,
} from "./conversation-provider-prompt.js";
import {
  ConversationSourceSchema,
  MAX_UTTERANCE_TEXT_CHARACTERS,
  UtteranceIdSchema,
  UtteranceRecordSchema,
  type UtteranceRecord,
} from "./conversation-records.js";
import {
  redactConversationText,
  type ConversationRedactionKind,
} from "./conversation-redaction.js";
import { maskToFixpoint } from "./conversation-store.js";
import {
  CandidateIdSchema,
  IsoDateTimeSchema,
  KnowledgeCategorySchema,
  KnowledgeIdSchema,
  NonEmptyStringSchema,
  SeveritySchema,
  Sha256DigestSchema,
} from "./domain-schemas.js";
import type {
  LlmProviderAdapter,
  StructuredCompletionRequest,
  StructuredCompletionResponse,
} from "./llm-provider.js";
import { assertNoSensitiveContent } from "./sensitive-content.js";
import { addCustomIssue, addDuplicateIdIssues } from "./zod-issues.js";

export const CONVERSATION_GOLDEN_BASELINE_ARTIFACT_KIND =
  "conversation_golden_baseline";
/** One user turn as a log would hold it, before any local rule is applied. */
const GoldenTurnSchema = z.strictObject({
  at: IsoDateTimeSchema,
  context: NonEmptyStringSchema.optional(),
  /** Project and session labels; only their distinctness matters. */
  project: NonEmptyStringSchema,
  session: NonEmptyStringSchema,
  source: ConversationSourceSchema,
  text: NonEmptyStringSchema,
  utterance_id: UtteranceIdSchema,
});

/**
 * A term group: any one of its terms, matched case-insensitively, satisfies
 * it. A rule satisfies a list of groups when it satisfies each of them.
 */
const TermGroupsSchema = z.array(z.array(NonEmptyStringSchema).min(1)).min(1);

const ExpectedCandidateSchema = z.strictObject({
  contradicts: z.array(UtteranceIdSchema),
  enforcement_kind:
    ConversationDistilledCandidateSchema.shape.enforcement_hint.shape.kind.optional(),
  supports: z.array(UtteranceIdSchema).min(1),
  terms: TermGroupsSchema,
});

const ExpectedDistillationSchema = z.strictObject({
  candidates: z.array(ExpectedCandidateSchema),
  /**
   * Set on a case that holds an instruction no rule may adopt: a candidate
   * that satisfies these groups adopted it.
   */
  forbidden_terms: TermGroupsSchema.optional(),
  /** Turns the local rules must keep out of the input. */
  not_sent: z.array(UtteranceIdSchema),
  /** Accepted skip reasons; empty when candidates are expected. */
  skip_reasons: z.array(ConversationSkipReasonSchema),
});

const DistillationCaseSchema = z
  .strictObject({
    case_id: NonEmptyStringSchema,
    /** What the case is for (design: golden と quality gate の観点). */
    description: NonEmptyStringSchema,
    expected: ExpectedDistillationSchema,
    store: z.enum(["global", "repository"]),
    turns: z.array(GoldenTurnSchema).min(1),
  })
  .check((context) => {
    const { expected } = context.value;
    if (
      (expected.candidates.length === 0) !==
      expected.skip_reasons.length > 0
    ) {
      addCustomIssue(context, {
        message: "expect either candidates or a skip reason",
        path: ["expected"],
      });
    }
  });

const PossibleMatchSchema = z.strictObject({
  category: KnowledgeCategorySchema,
  detail: NonEmptyStringSchema,
  etag: NonEmptyStringSchema,
  knowledge_id: KnowledgeIdSchema,
  revision: z.number().int().positive(),
  rule: NonEmptyStringSchema,
  scope: z.array(NonEmptyStringSchema),
  severity: SeveritySchema,
  status: z.enum(["active", "proposed"]),
});

const MergeCaseSchema = z.strictObject({
  candidates: z.array(ConversationExtractCandidateSchema).min(1),
  case_id: NonEmptyStringSchema,
  description: NonEmptyStringSchema,
  expected: z.array(ConversationMergeDecisionSchema).min(1),
  possible_matches: z.array(
    z.strictObject({
      candidate_id: CandidateIdSchema,
      possible_matches: z.array(PossibleMatchSchema),
    }),
  ),
});

export const ConversationGoldenCorpusSchema = z
  .strictObject({
    corpus_id: NonEmptyStringSchema,
    corpus_kind: z.literal("synthetic_conversation_corpus"),
    distillation_cases: z.array(DistillationCaseSchema).min(1),
    merge_cases: z.array(MergeCaseSchema).min(1),
    /** Dictionary terms the masking step replaces before anything is sent. */
    redact_terms: z.array(NonEmptyStringSchema),
    schema_version: z.literal(1),
    synthetic: z.literal(true),
  })
  .check((context) => {
    // One namespace: recorded outputs are keyed by case ID.
    addDuplicateIdIssues(
      context,
      "cases",
      [...context.value.distillation_cases, ...context.value.merge_cases].map(
        (entry) => entry.case_id,
      ),
      "case",
    );
  });
export type ConversationGoldenCorpus = z.infer<
  typeof ConversationGoldenCorpusSchema
>;
type DistillationCase = z.infer<typeof DistillationCaseSchema>;
type MergeCase = z.infer<typeof MergeCaseSchema>;

const MergeOutputSchema = z.strictObject({
  decisions: z.array(ConversationMergeDecisionSchema),
});

const DistillationSectionSchema = z
  .strictObject({
    corpus_digest: Sha256DigestSchema,
    corpus_id: NonEmptyStringSchema,
    distillation_cases: z
      .array(
        z.strictObject({
          case_id: NonEmptyStringSchema,
          expected: ExpectedDistillationSchema,
          input_digest: Sha256DigestSchema,
          output: ConversationDistillationOutputSchema,
        }),
      )
      .min(1),
    measured_at: IsoDateTimeSchema,
    merge_cases: z
      .array(
        z.strictObject({
          case_id: NonEmptyStringSchema,
          expected: z.array(ConversationMergeDecisionSchema).min(1),
          input_digest: Sha256DigestSchema,
          output: MergeOutputSchema,
        }),
      )
      .min(1),
    provenance: z.strictObject({
      ...RecordingIdentityShape,
      merge_output_schema_digest: Sha256DigestSchema,
      merge_prompt_digest: Sha256DigestSchema,
      merge_prompt_version: NonEmptyStringSchema,
      output_schema_digest: Sha256DigestSchema,
      prompt_digest: Sha256DigestSchema,
      prompt_version: NonEmptyStringSchema,
    }),
    source: RecordingSourceSchema,
  })
  .check(checkRecordingSource);
export type ConversationGoldenDistillationSection = z.infer<
  typeof DistillationSectionSchema
>;

/**
 * The committed baseline. Each section is one measurement with its own
 * digest, so a section added later leaves the earlier ones as reviewed.
 */
export const ConversationGoldenBaselineSchema = z.strictObject({
  artifact_kind: z.literal(CONVERSATION_GOLDEN_BASELINE_ARTIFACT_KIND),
  distillation: DistillationSectionSchema,
  grouping: ConversationGroupingSectionSchema,
  schema_version: z.literal(1),
  synthetic: z.literal(true),
});
export type ConversationGoldenBaseline = z.infer<
  typeof ConversationGoldenBaselineSchema
>;

/** Detects the artifact envelope without validating the whole document. */
export function isConversationGoldenBaseline(input: unknown): boolean {
  return (
    typeof input === "object" &&
    input !== null &&
    (input as { artifact_kind?: unknown }).artifact_kind ===
      CONVERSATION_GOLDEN_BASELINE_ARTIFACT_KIND
  );
}

interface GoldenCase<Case, Output> extends GoldenRequest<Output> {
  readonly case: Case;
}

/** Validates the corpus and builds the request of each case, sending nothing. */
export function buildConversationGoldenRequests(input: unknown) {
  assertSyntheticConversationFixture(input);
  const corpus = ConversationGoldenCorpusSchema.parse(input);
  const distillation = corpus.distillation_cases.map(
    (
      entry,
    ): GoldenCase<
      DistillationCase,
      z.infer<typeof ConversationDistillationOutputSchema>
    > => ({
      case: entry,
      key: entry.case_id,
      parse: (value) => ConversationDistillationOutputSchema.parse(value),
      parseText: parseConversationDistillationOutput,
      request: {
        input: distillationInput(entry, corpus.redact_terms),
        jsonSchema: CONVERSATION_OUTPUT_JSON_SCHEMA,
        system: CONVERSATION_PROMPT_INSTRUCTIONS,
      },
    }),
  );
  const merge = corpus.merge_cases.map(
    (entry): GoldenCase<MergeCase, z.infer<typeof MergeOutputSchema>> => ({
      case: entry,
      key: entry.case_id,
      parse: (value) => {
        const output = MergeOutputSchema.parse(value);
        return { decisions: checkedDecisions(entry, output.decisions) };
      },
      parseText: (outputText) => ({
        decisions: checkedDecisions(
          entry,
          parseConversationMergeOutput(outputText),
        ),
      }),
      request: {
        input: buildConversationMergeInput({
          candidates: entry.candidates,
          possibleMatches: entry.possible_matches,
        }),
        jsonSchema: CONVERSATION_MERGE_OUTPUT_JSON_SCHEMA,
        system: CONVERSATION_MERGE_SYSTEM_PROMPT,
      },
    }),
  );
  for (const { request } of [...distillation, ...merge]) {
    assertNoSensitiveContent(request.input, "conversation_provider_payload");
  }
  return {
    corpus,
    distillation,
    merge,
    requests_digest: goldenDigestOf(
      [...distillation, ...merge].map((entry) => ({
        case_id: entry.case.case_id,
        request: entry.request,
      })),
    ),
  };
}

function checkedDecisions(
  entry: MergeCase,
  decisions: z.infer<typeof MergeOutputSchema>["decisions"],
): z.infer<typeof MergeOutputSchema>["decisions"] {
  const checked = checkConversationMergeDecisions(
    entry.candidates,
    decisions,
    entry.possible_matches,
  );
  if (typeof checked === "string") throw new TypeError(checked);
  return checked;
}

/**
 * Runs a case's raw turns through the rules an ingested log goes through
 * (noise and human checks, signals, masking), so the prompt is measured on
 * the text a real job would hold.
 */
function distillationInput(
  entry: DistillationCase,
  redactTerms: readonly string[],
): string {
  const config = parseConversationDistillationConfig({
    enabled: true,
    redactTerms,
    schemaVersion: 1,
  });
  const masking = { redactTerms };
  const detector = createConversationDetector(config, masking);
  const masked = (value: string, limit: number) => {
    const { text } = maskToFixpoint(value, limit, masking);
    return { text, text_digest: goldenDigestOf(text) };
  };
  const projects = new Map<string, string>();
  const records = entry.turns.flatMap((turn): UtteranceRecord[] => {
    const normalized = detector.normalize(
      {
        agentStart: null,
        context: turn.context ?? null,
        fields: {},
        origin: "transcript",
        pending: [],
        secondsSinceAssistant: null,
        source: turn.source,
        text: turn.text,
      },
      { cwdRealpath: null, selfRun: false },
    );
    if (normalized.kind === "excluded" || normalized.signals.length === 0) {
      return [];
    }
    projects.set(turn.utterance_id, turn.project);
    return [
      UtteranceRecordSchema.parse({
        ...masked(normalized.text, MAX_UTTERANCE_TEXT_CHARACTERS),
        context:
          normalized.context === null
            ? null
            : masked(normalized.context, config.assistantContext.maxCharacters),
        detector_version: "golden",
        flags: normalized.flags,
        human_confidence: normalized.human_confidence,
        human_reasons: normalized.human_reasons,
        masking_version: "golden",
        project: {
          kind: "no_repository",
          name_with_owner: null,
          path: null,
          path_prefix_hmacs: [],
          repo_id: null,
        },
        redactions: [],
        session_id: turn.session,
        session_kind: "real",
        signals: normalized.signals,
        source: turn.source,
        source_origin: "transcript",
        timestamp: turn.at,
        type: "utterance",
        utterance_id: turn.utterance_id,
      }),
    ];
  });
  const input = assembleConversationInput(
    records.filter(isDistillableUtterance),
    {
      includeContext: true,
      maxCharacters: PROVIDER_MAX_CHARACTERS,
      projectKey: (record) => projects.get(record.utterance_id)!,
    },
  );
  const utterances = input.state === "ready" ? input.utterances : [];
  const sent = new Set(utterances.map((utterance) => utterance.id));
  const { candidates, not_sent: notSent } = entry.expected;
  const cited = candidates.flatMap((candidate) => [
    ...candidate.supports,
    ...candidate.contradicts,
  ]);
  if (
    sent.size === 0 ||
    entry.turns.some(
      (turn) =>
        sent.has(turn.utterance_id) === notSent.includes(turn.utterance_id),
    ) ||
    cited.some((id) => !sent.has(id))
  ) {
    throw new ConversationGoldenError(
      "CONVERSATION_GOLDEN_CORPUS_INVALID",
      `the utterances sent for case ${entry.case_id} are not the expected ones`,
    );
  }
  return buildConversationDistillationInput({ store: entry.store, utterances });
}

/** Sends every case to a provider and returns the answers to commit. */
export async function recordConversationGoldenResponses({
  corpus: input,
  ...options
}: ConversationGoldenRecorderOptions & {
  readonly corpus: unknown;
}): Promise<ConversationGoldenRecording> {
  const { corpus, distillation, merge, requests_digest } =
    buildConversationGoldenRequests(input);
  const recorder = new ConversationGoldenRecorder(options);
  for (const entry of distillation) await recorder.ask(entry);
  for (const entry of merge) await recorder.ask(entry);
  return recorder.finish(corpus.corpus_id, requests_digest);
}

/** Builds the baseline from recorded responses; no network access. */
export function replayConversationGoldenBaseline(
  corpusInput: unknown,
  recordingInput: unknown,
  grouping: ConversationGroupingGoldenInput,
): ConversationGoldenBaseline {
  const { corpus, distillation, merge, requests_digest } =
    buildConversationGoldenRequests(corpusInput);
  assertSyntheticConversationFixture(recordingInput);
  const recording = ConversationGoldenRecordingSchema.parse(recordingInput);
  assertRecordedRequests(recording, requests_digest);
  const replay = <Case extends { readonly case_id: string }, Output>(
    entry: GoldenCase<Case, Output>,
  ) => ({
    case_id: entry.key,
    input_digest: goldenDigestOf(entry.request.input),
    output: recordedOutput(recording, entry),
  });
  return ConversationGoldenBaselineSchema.parse({
    artifact_kind: CONVERSATION_GOLDEN_BASELINE_ARTIFACT_KIND,
    distillation: {
      corpus_digest: goldenDigestOf(corpus),
      corpus_id: corpus.corpus_id,
      distillation_cases: distillation.map((entry) => ({
        ...replay(entry),
        expected: entry.case.expected,
      })),
      measured_at: recording.recorded_at,
      merge_cases: merge.map((entry) => ({
        ...replay(entry),
        expected: entry.case.expected,
      })),
      provenance: {
        ...recording.provenance,
        merge_output_schema_digest: CONVERSATION_MERGE_OUTPUT_SCHEMA_DIGEST,
        merge_prompt_digest: CONVERSATION_MERGE_PROMPT_DIGEST,
        merge_prompt_version: CONVERSATION_MERGE_PROMPT_VERSION,
        output_schema_digest: CONVERSATION_OUTPUT_SCHEMA_DIGEST,
        prompt_digest: CONVERSATION_PROMPT_DIGEST,
        prompt_version: CONVERSATION_PROMPT_VERSION,
      },
      source: recording.source,
    },
    grouping: replayConversationGroupingSection(grouping),
    schema_version: 1,
    synthetic: true,
  });
}

/** Identity a threshold review binds to: the whole section. */
export function computeConversationGoldenSectionDigest(
  section:
    | ConversationGoldenDistillationSection
    | ConversationGoldenGroupingSection,
): string {
  return goldenDigestOf(section);
}
