import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  buildConversationGoldenRequests,
  replayConversationGoldenBaseline,
  type ConversationGoldenBaseline,
  type ConversationGoldenCorpus,
} from "../../src/conversation-golden-baseline.js";
import {
  recordConversationGroupingResponses,
  type ConversationGroupingCorpus,
} from "../../src/conversation-golden-grouping.js";
import {
  FIXTURE_REPLAY_PROVIDER,
  type ConversationGoldenRecording,
} from "../../src/conversation-golden-recording.js";
import {
  describeConversationGoldenBaseline,
  type ConversationQualityThresholds,
} from "../../src/conversation-quality-gate.js";
import type { LlmProviderAdapter } from "../../src/llm-provider.js";
import { repositoryRoot } from "./quality-gate-fixtures.js";

export interface ConversationGateFixtures {
  readonly baseline: ConversationGoldenBaseline;
  readonly corpus: ConversationGoldenCorpus;
  readonly grouping: {
    readonly corpus: ConversationGroupingCorpus;
    readonly recording: ConversationGoldenRecording;
  };
  readonly recording: ConversationGoldenRecording;
  readonly thresholds: ConversationQualityThresholds;
}

export function conversationGateFixturePath(name: string): string {
  return join(
    repositoryRoot,
    "test/fixtures/golden",
    `conversation-${name}.json`,
  );
}

/** The committed inputs of the conversation gate, exactly as CI uses them. */
export async function loadConversationGateFixtures(): Promise<ConversationGateFixtures> {
  const read = async (name: string) =>
    JSON.parse(
      await readFile(conversationGateFixturePath(name), "utf8"),
    ) as unknown;
  return {
    baseline: (await read("baseline")) as ConversationGoldenBaseline,
    corpus: (await read("corpus")) as ConversationGoldenCorpus,
    grouping: {
      corpus: (await read("grouping-corpus")) as ConversationGroupingCorpus,
      recording: (await read(
        "grouping-recorded-responses",
      )) as ConversationGoldenRecording,
    },
    recording: (await read(
      "recorded-responses",
    )) as ConversationGoldenRecording,
    thresholds: (await read(
      "quality-thresholds",
    )) as ConversationQualityThresholds,
  };
}

const IDEAL_RECORDING = {
  provenance: { model: "synthetic", provider: FIXTURE_REPLAY_PROVIDER },
  recorded_at: "2026-12-01T00:00:00.000Z",
  schema_version: 1,
  source: "fixture_replay",
  synthetic: true,
} as const;

/**
 * The committed corpora with an answer to each case that is exactly the
 * expected one. Tests that edit an answer and count the difference use these,
 * so that they hold whatever a provider answered in the committed recording.
 */
export async function loadIdealConversationGateFixtures(): Promise<ConversationGateFixtures> {
  const {
    corpus,
    grouping: { corpus: groupingCorpus },
    thresholds,
  } = await loadConversationGateFixtures();
  const { distillation, merge, requests_digest } =
    buildConversationGoldenRequests(corpus);
  const grouping = {
    corpus: groupingCorpus,
    recording: await idealGroupingRecording(groupingCorpus),
  };
  const recording: ConversationGoldenRecording = {
    ...IDEAL_RECORDING,
    corpus_id: corpus.corpus_id,
    outputs: Object.fromEntries([
      ...distillation.map(({ case: { case_id, expected } }) => [
        case_id,
        {
          candidates: expected.candidates.map((candidate) => ({
            category: "other",
            confidence: 0.8,
            detail: "Synthetic.",
            enforcement_hint: {
              kind: candidate.enforcement_kind ?? "prose",
              rationale: "Synthetic.",
            },
            evidence: (["supports", "contradicts"] as const).flatMap(
              (polarity) =>
                candidate[polarity].map((utterance_id) => ({
                  polarity,
                  utterance_id,
                })),
            ),
            rule: candidate.terms.map(([term]) => term).join(" "),
            scope: [],
            severity: "should",
            tags: [],
          })),
          skip_reason: expected.skip_reasons[0] ?? null,
        },
      ]),
      ...merge.map(({ case: { case_id, expected } }) => [
        case_id,
        { decisions: expected },
      ]),
    ]),
    requests_digest,
  };
  const baseline = replayConversationGoldenBaseline(
    corpus,
    recording,
    grouping,
  );
  const reviewed = describeConversationGoldenBaseline(baseline);
  Object.assign(thresholds.distillation, reviewed.distillation);
  Object.assign(thresholds.grouping, reviewed.grouping);
  return { baseline, corpus, grouping, recording, thresholds };
}

/**
 * Gives every cluster a label of its own and joins the labels of one
 * preference in the comparison, so that aliases are followed as well.
 */
async function idealGroupingRecording(
  corpus: ConversationGroupingCorpus,
): Promise<ConversationGoldenRecording> {
  const clusters = corpus.jobs.flatMap((job) => job.clusters);
  const labelOf = (cluster: (typeof clusters)[number]) =>
    `Preference ${cluster.preference} as in ${cluster.cluster_id}`;
  const preferences = new Map(
    clusters.map((cluster) => [labelOf(cluster), cluster.preference]),
  );
  const answer = (request: GroupingRequestData) => {
    if ("clusters" in request) {
      return {
        labels: request.clusters.map(({ id, utterance }) => ({
          cluster_id: id,
          label: labelOf(
            clusters.find((cluster) => cluster.utterance === utterance)!,
          ),
        })),
      };
    }
    const labels = [...request.new_labels, ...request.other_labels];
    return {
      same_pairs: request.new_labels.flatMap((left, index) =>
        labels
          .slice(index + 1)
          .filter(
            (right) =>
              preferences.get(left.label) === preferences.get(right.label),
          )
          .map((right) => ({ left_id: left.id, right_id: right.id })),
      ),
    };
  };
  const adapter: LlmProviderAdapter = {
    completeStructured: ({ input }) =>
      Promise.resolve({
        model: "synthetic",
        outputText: JSON.stringify(answer(groupingRequestData(input))),
        provider: "openai",
      }),
    provider: "openai",
  };
  const recording = await recordConversationGroupingResponses({
    adapter,
    authorize: () => Promise.resolve(),
    corpus,
    now: () => IDEAL_RECORDING.recorded_at,
  });
  return { ...recording, ...IDEAL_RECORDING };
}

type GroupingRequestData =
  | { readonly clusters: readonly { id: string; utterance: string }[] }
  | {
      readonly new_labels: readonly { id: string; label: string }[];
      readonly other_labels: readonly { id: string; label: string }[];
    };

/** The JSON a grouping request wraps as untrusted data. */
function groupingRequestData(input: string): GroupingRequestData {
  return JSON.parse(
    input.slice(input.indexOf("{"), input.lastIndexOf("}") + 1),
  ) as GroupingRequestData;
}
