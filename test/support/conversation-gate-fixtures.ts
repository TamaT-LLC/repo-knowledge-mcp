import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  buildConversationGoldenRequests,
  FIXTURE_REPLAY_PROVIDER,
  replayConversationGoldenBaseline,
  type ConversationGoldenBaseline,
  type ConversationGoldenCorpus,
  type ConversationGoldenRecording,
} from "../../src/conversation-golden-baseline.js";
import {
  describeConversationGoldenBaseline,
  type ConversationQualityThresholds,
} from "../../src/conversation-quality-gate.js";
import { repositoryRoot } from "./quality-gate-fixtures.js";

export interface ConversationGateFixtures {
  readonly baseline: ConversationGoldenBaseline;
  readonly corpus: ConversationGoldenCorpus;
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
    recording: (await read(
      "recorded-responses",
    )) as ConversationGoldenRecording,
    thresholds: (await read(
      "quality-thresholds",
    )) as ConversationQualityThresholds,
  };
}

/**
 * The committed corpus with an answer to each case that is exactly the
 * expected one. Tests that edit an answer and count the difference use these,
 * so that they hold whatever a provider answered in the committed recording.
 */
export async function loadIdealConversationGateFixtures(): Promise<ConversationGateFixtures> {
  const { corpus, thresholds } = await loadConversationGateFixtures();
  const { distillation, merge, requests_digest } =
    buildConversationGoldenRequests(corpus);
  const recording: ConversationGoldenRecording = {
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
    provenance: { model: "synthetic", provider: FIXTURE_REPLAY_PROVIDER },
    recorded_at: "2026-12-01T00:00:00.000Z",
    requests_digest,
    schema_version: 1,
    source: "fixture_replay",
    synthetic: true,
  };
  const baseline = replayConversationGoldenBaseline(corpus, recording);
  Object.assign(
    thresholds.distillation,
    describeConversationGoldenBaseline(baseline),
  );
  return { baseline, corpus, recording, thresholds };
}
