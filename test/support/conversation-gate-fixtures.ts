import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type {
  ConversationGoldenBaseline,
  ConversationGoldenCorpus,
  ConversationGoldenRecording,
} from "../../src/conversation-golden-baseline.js";
import type { ConversationQualityThresholds } from "../../src/conversation-quality-gate.js";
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
