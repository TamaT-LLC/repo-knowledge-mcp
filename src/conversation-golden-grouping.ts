import { z } from "zod";

import {
  characterTrigrams,
  jaccard,
  SIMILARITY_THRESHOLD,
} from "./conversation-clustering.js";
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
import {
  CONVERSATION_GROUP_OUTPUT_SCHEMA_DIGEST,
  CONVERSATION_GROUP_PROMPT_DIGEST,
  CONVERSATION_GROUP_PROMPT_VERSION,
  LABEL_COMPARISON_CHUNK_SIZE,
  LabelComparisonOutputSchema,
  labelComparisonRequest,
  LabelingOutputSchema,
  labelingRequest,
  MAX_LABELING_CLUSTERS,
  parseLabelComparisonOutput,
  parseLabelingOutput,
  REPRESENTATIVE_MAX_CHARACTERS,
  samePairs,
  usableLabels,
} from "./conversation-grouping-prompt.js";
import {
  aliasRecords,
  type GroupingRecord,
  type LabeledCluster,
  labelRecords,
  readGroupingState,
} from "./conversation-grouping-state.js";
import {
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  Sha256DigestSchema,
} from "./domain-schemas.js";
import { assertNoSensitiveContent } from "./sensitive-content.js";
import { addDuplicateIdIssues } from "./zod-issues.js";

/** The `conversation-group-v1` measurement of the conversation baseline. */

const GroupingClusterSchema = z.strictObject({
  cluster_id: NonEmptyStringSchema,
  /** Clusters with the same value state the same preference. */
  preference: NonEmptyStringSchema,
  utterance: z.string().min(1).max(REPRESENTATIVE_MAX_CHARACTERS),
});

const ConversationGroupingCorpusSchema = z
  .strictObject({
    corpus_id: NonEmptyStringSchema,
    corpus_kind: z.literal("synthetic_conversation_grouping_corpus"),
    /** In order: a later job is offered the labels of the earlier ones. */
    jobs: z
      .array(
        z.strictObject({
          case_id: NonEmptyStringSchema,
          clusters: z
            .array(GroupingClusterSchema)
            .min(1)
            .max(MAX_LABELING_CLUSTERS),
          description: NonEmptyStringSchema,
        }),
      )
      .min(1),
    schema_version: z.literal(1),
    synthetic: z.literal(true),
  })
  .check((context) => {
    const { jobs } = context.value;
    addDuplicateIdIssues(
      context,
      "jobs",
      jobs.map((job) => job.case_id),
      "case",
    );
    addDuplicateIdIssues(
      context,
      "jobs",
      jobs.flatMap((job) => job.clusters.map((cluster) => cluster.cluster_id)),
      "cluster",
    );
  });
export type ConversationGroupingCorpus = z.infer<
  typeof ConversationGroupingCorpusSchema
>;

export const ConversationGroupingSectionSchema = z
  .strictObject({
    /** What each cluster ended up with once every job was answered. */
    clusters: z
      .array(
        z.strictObject({
          cluster_id: NonEmptyStringSchema,
          /** Its label after aliases; `null` without a usable one. */
          label: NonEmptyStringSchema.nullable(),
          preference: NonEmptyStringSchema,
        }),
      )
      .min(1),
    corpus_digest: Sha256DigestSchema,
    corpus_id: NonEmptyStringSchema,
    measured_at: IsoDateTimeSchema,
    provenance: z.strictObject({
      ...RecordingIdentityShape,
      output_schema_digest: Sha256DigestSchema,
      prompt_digest: Sha256DigestSchema,
      prompt_version: NonEmptyStringSchema,
    }),
    /** Binds the section to every request and answer it was built from. */
    requests_digest: Sha256DigestSchema,
    source: RecordingSourceSchema,
  })
  .check(checkRecordingSource);
export type ConversationGoldenGroupingSection = z.infer<
  typeof ConversationGroupingSectionSchema
>;

export interface ConversationGroupingGoldenInput {
  readonly corpus: unknown;
  readonly recording: unknown;
}

interface GroupingResult {
  readonly clusters: ConversationGoldenGroupingSection["clusters"];
  readonly requests_digest: string;
}

/**
 * Yields the request of each step and takes its answer: a job labels its
 * clusters, then its new labels are compared. Labels, aliases and their
 * order come from the code a real run uses.
 */
function* groupingRequests(
  corpus: ConversationGroupingCorpus,
): Generator<GoldenRequest<unknown>, GroupingResult, unknown> {
  const records: GroupingRecord[] = [];
  const sent: unknown[] = [];
  const clusterIds = corpus.jobs.flatMap((job) =>
    job.clusters.map((cluster) => cluster.cluster_id),
  );
  let labels = 0;
  // Numbered, so the same answers give the same section.
  const nextLabelId = () => `lbl_${String((labels += 1)).padStart(32, "0")}`;
  function* ask<T>(
    entry: GoldenRequest<T>,
  ): Generator<GoldenRequest<unknown>, T, unknown> {
    assertNoSensitiveContent(
      entry.request.input,
      "conversation_provider_payload",
    );
    const output = (yield entry) as T;
    sent.push({ key: entry.key, request: entry.request });
    return output;
  }
  for (const job of corpus.jobs) {
    const before = readGroupingState(records);
    const answer = yield* ask({
      key: `${job.case_id}:labels`,
      parse: (value) => LabelingOutputSchema.parse(value),
      parseText: parseLabelingOutput,
      request: labelingRequest(
        job.clusters.map((cluster) => cluster.utterance),
        [...before.labels.values()].map((label) => label.text),
      ),
    });
    const labeled = usableLabels(answer, job.clusters.length).flatMap(
      (label, index): LabeledCluster[] =>
        label === undefined
          ? []
          : [
              {
                clusterId: job.clusters[index]!.cluster_id,
                label,
                utteranceId: job.clusters[index]!.cluster_id,
              },
            ],
    );
    records.push(
      ...labelRecords(
        job.case_id,
        labeled,
        { sendable: before.labels, state: before },
        nextLabelId,
      ),
    );
    const state = readGroupingState(records);
    const added = [...state.labels.values()].filter(
      (label) => !before.labels.has(label.id),
    );
    const others = [...before.labels.values()];
    if (added.length + others.length < 2 || added.length === 0) continue;
    const comparison = yield* ask({
      key: `${job.case_id}:comparison`,
      parse: (value) => LabelComparisonOutputSchema.parse(value),
      parseText: parseLabelComparisonOutput,
      request: labelComparisonRequest(added, others),
    });
    records.push(
      ...aliasRecords(job.case_id, samePairs(comparison, added, others), state),
    );
  }
  const state = readGroupingState(records);
  return {
    clusters: corpus.jobs.flatMap((job) =>
      job.clusters.map(({ cluster_id, preference }) => {
        const labelId = state.labelOfCluster.get(cluster_id);
        return {
          cluster_id,
          label:
            labelId === undefined
              ? null
              : state.labels.get(state.resolveLabel(labelId))!.text,
          preference,
        };
      }),
    ),
    requests_digest: goldenDigestOf(sent),
  };
}

function parseCorpus(input: unknown): ConversationGroupingCorpus {
  assertSyntheticConversationFixture(input);
  const corpus = ConversationGroupingCorpusSchema.parse(input);
  const clusters = corpus.jobs.flatMap((job) =>
    job.clusters.map((cluster) => ({
      ...cluster,
      grams: characterTrigrams(cluster.utterance),
    })),
  );
  // One comparison per job, as the fixture's size allows.
  if (clusters.length > LABEL_COMPARISON_CHUNK_SIZE) {
    throw invalidCorpus("more clusters than one comparison can hold");
  }
  for (const [index, left] of clusters.entries()) {
    for (const right of clusters.slice(index + 1)) {
      // Local clustering joins these by itself: they would never be asked.
      if (jaccard(left.grams, right.grams) >= SIMILARITY_THRESHOLD) {
        throw invalidCorpus(
          `${left.cluster_id} and ${right.cluster_id} are similar enough to be one cluster`,
        );
      }
    }
  }
  return corpus;
}

function invalidCorpus(message: string): ConversationGoldenError {
  return new ConversationGoldenError(
    "CONVERSATION_GOLDEN_CORPUS_INVALID",
    message,
  );
}

/** Sends the grouping corpus to a provider and returns the answers to commit. */
export async function recordConversationGroupingResponses({
  corpus: input,
  ...options
}: ConversationGoldenRecorderOptions & {
  readonly corpus: unknown;
}): Promise<ConversationGoldenRecording> {
  const corpus = parseCorpus(input);
  const recorder = new ConversationGoldenRecorder(options);
  const requests = groupingRequests(corpus);
  let step = requests.next();
  while (step.done !== true) {
    step = requests.next(await recorder.ask(step.value));
  }
  return recorder.finish(corpus.corpus_id, step.value.requests_digest);
}

/** Builds the section from recorded answers; no network access. */
export function replayConversationGroupingSection(
  input: ConversationGroupingGoldenInput,
): ConversationGoldenGroupingSection {
  const corpus = parseCorpus(input.corpus);
  assertSyntheticConversationFixture(input.recording);
  const recording = ConversationGoldenRecordingSchema.parse(input.recording);
  const requests = groupingRequests(corpus);
  let step = requests.next();
  while (step.done !== true) {
    step = requests.next(recordedOutput(recording, step.value));
  }
  assertRecordedRequests(recording, step.value.requests_digest);
  return {
    clusters: step.value.clusters,
    corpus_digest: goldenDigestOf(corpus),
    corpus_id: corpus.corpus_id,
    measured_at: recording.recorded_at,
    provenance: {
      ...recording.provenance,
      output_schema_digest: CONVERSATION_GROUP_OUTPUT_SCHEMA_DIGEST,
      prompt_digest: CONVERSATION_GROUP_PROMPT_DIGEST,
      prompt_version: CONVERSATION_GROUP_PROMPT_VERSION,
    },
    requests_digest: recording.requests_digest,
    source: recording.source,
  };
}
