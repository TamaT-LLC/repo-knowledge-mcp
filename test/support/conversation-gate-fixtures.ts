import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type {
  ConversationGoldenBaseline,
  ConversationGoldenCorpus,
} from "../../src/conversation-golden-baseline.js";
import type { ConversationGroupingCorpus } from "../../src/conversation-golden-grouping.js";
import type { ConversationGoldenRecording } from "../../src/conversation-golden-recording.js";
import type { ConversationQualityThresholds } from "../../src/conversation-quality-gate.js";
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
