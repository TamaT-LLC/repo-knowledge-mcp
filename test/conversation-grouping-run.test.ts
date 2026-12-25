import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseConversationDistillationConfig } from "../src/conversation-config.js";
import { PROVIDER_MAX_CHARACTERS } from "../src/conversation-distillation-prompt.js";
import type { ConversationGroupingReport } from "../src/conversation-grouping-run.js";
import type { GroupingRecord } from "../src/conversation-grouping-state.js";
import {
  ConversationStore,
  type UtteranceDraft,
} from "../src/conversation-store.js";
import { LlmProviderError } from "../src/llm-provider.js";
import {
  APP,
  DAY,
  LIB,
  ProviderConversationHarness,
  SCRATCH,
  SECRET,
  UNREGISTERED,
  UNRESOLVED,
  unlikeText,
} from "./support/provider-conversation-harness.js";

/** One preference in words that share almost no characters. */
const PARAPHRASES = [
  "先にテストを書いてから実装して",
  "Red-green, please: no production code before a failing spec",
];
const LABEL = "Write a failing test before the implementation";

let harness: ProviderConversationHarness;

beforeEach(async () => {
  harness = await new ProviderConversationHarness(
    await mkdtemp(join(tmpdir(), "rk-conv-grouping-")),
  ).start();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(harness.root, { force: true, recursive: true });
});

type Record<Type extends GroupingRecord["type"]> = Extract<
  GroupingRecord,
  { readonly type: Type }
>;

async function records<Type extends GroupingRecord["type"]>(type: Type) {
  return (await harness.groupingRecords()).filter(
    (record): record is Record<Type> => record.type === type,
  );
}

async function merges() {
  return (await harness.conversations().readEpisodes()).filter(
    (record) => record.type === "cluster_merged",
  );
}

/** Runs once and returns the grouping part of the report. */
async function group(
  command: Parameters<ProviderConversationHarness["distill"]>[0] = {},
): Promise<ConversationGroupingReport> {
  const { provider } = await harness.distill(command);
  if (!("grouping" in provider) || provider.grouping === null) {
    throw new Error("expected grouping");
  }
  return provider.grouping;
}

function singles(count: number, overrides: Partial<UtteranceDraft> = {}) {
  return Array.from({ length: count }, (_, index) =>
    harness.draft(unlikeText(index), overrides),
  );
}

/** Labels that differ, one per text. */
function ownLabel(utterance: string): string {
  return `Label ${utterance.slice(0, 14)}`;
}

const failure = () => {
  throw new LlmProviderError(
    "PROVIDER_RESPONSE_INVALID",
    "model",
    "anthropic",
    "synthetic failure",
  );
};

describe("labeling clusters below their threshold", () => {
  it("M4-AC-047: joins paraphrases of one job and distills them", async () => {
    await harness.save(...PARAPHRASES.map((text) => harness.draft(text)));
    harness.label = () => LABEL;
    const report = await harness.distill({ groupPending: true });
    expect(report.provider).toMatchObject({
      grouping: {
        labeled_clusters: 2,
        merged_clusters: 1,
        trigger: "requested",
        unlabeled_clusters: 0,
      },
      jobs: [{ created_proposed: 1, state: "completed", store_id: "R_app" }],
    });
    const [merge] = await merges();
    const labeled = await records("labeled");
    // Into the oldest cluster, by the label's ID; its text is elsewhere.
    expect(merge).toEqual({
      cluster_id: labeled[0]!.cluster_id,
      job_id: labeled[0]!.job_id,
      label_id: labeled[0]!.label_id,
      merged_cluster_ids: [labeled[1]!.cluster_id],
      type: "cluster_merged",
    });
    expect(harness.requests("extract")[0]!.utterances).toHaveLength(2);
  });

  it("M4-AC-047: joins paraphrases of different runs through the label's reuse", async () => {
    harness.label = () => LABEL;
    await harness.save(harness.draft(PARAPHRASES[0]!));
    await group({ groupPending: true });
    await harness.save(harness.draft(PARAPHRASES[1]!));
    // Equal but for case, width and the full stop.
    harness.label = () => `${LABEL.toUpperCase()}．`;
    const report = await harness.distill({ groupPending: true });
    expect(harness.requests("label")[1]!.existing_labels).toEqual([LABEL]);
    expect(report.provider).toMatchObject({ jobs: [{ state: "completed" }] });
    const labeled = await records("labeled");
    expect(new Set(labeled.map(({ label_id }) => label_id)).size).toBe(1);
    // A reused label is not new, so it is not compared.
    expect(await records("label_pending")).toHaveLength(1);
    expect(harness.requests("compare")).toEqual([]);
  });

  it("M4-NFR-004: replays recorded merges without the provider", async () => {
    await harness.save(...PARAPHRASES.map((text) => harness.draft(text)));
    harness.label = () => LABEL;
    await harness.distill({ groupPending: true });
    const { length } = harness.sent;
    await harness.configureConversations({ provider: {} });
    const report = await harness.admin().distill({
      limit: 20,
      plan: true,
      scope: "all",
    });
    expect(report).toMatchObject({ clusters: 1, held: { up_to_date: 1 } });
    expect(await harness.admin().status()).toMatchObject({ clusters: 1 });
    expect(harness.sent).toHaveLength(length);
  });

  it("decides the store by the merged cluster's projects", async () => {
    await harness.save(
      harness.draft(PARAPHRASES[0]!),
      harness.draft(PARAPHRASES[1]!, { project: LIB }),
      harness.draft("テスト駆動でお願いします", { project: SCRATCH }),
    );
    harness.label = () => LABEL;
    const report = await harness.distill({ groupPending: true });
    expect(report.jobs).toMatchObject([{ members: 3, store_id: "rk:global" }]);
  });

  it("sends the utterance alone, cut to 200 characters, under an alias", async () => {
    const text = `${"テ".repeat(100)}${unlikeText(1).repeat(4)}`;
    const ids = await harness.save(
      harness.draft(text, { assistant_context: "Synthetic context." }),
    );
    harness.label = () => LABEL;
    await group({ groupPending: true });
    const [{ request }] = harness.sent as [(typeof harness.sent)[number]];
    const { clusters } = harness.requests("label")[0]!;
    expect(clusters[0]!.id).toBe("cluster-1");
    expect([...clusters[0]!.utterance].length).toBeLessThanOrEqual(200);
    expect(text.startsWith(clusters[0]!.utterance.slice(0, 190))).toBe(true);
    expect(request.input).not.toContain("Synthetic context.");
    expect(request.input).not.toContain(ids.get(text)!);
    expect(await harness.admin().status()).toMatchObject({
      transmitted_characters: {
        provider: [...clusters[0]!.utterance].length,
      },
    });
  });

  it("keeps a cluster's label when a new episode joins it", async () => {
    harness.label = ownLabel;
    await harness.save(harness.draft(unlikeText(0)));
    await group({ groupPending: true });
    // The same session: another episode, still below the threshold.
    await harness.save(
      harness.draft(unlikeText(0), {
        session_id: "session-1",
        timestamp: new Date(harness.now - 1_000).toISOString(),
      }),
    );
    const report = await group({ groupPending: true });
    expect(report).toMatchObject({ trigger: null, unlabeled_clusters: 0 });
    expect(harness.requests("label")).toHaveLength(1);
  });

  it("leaves clusters over their threshold to distillation", async () => {
    await harness.save(
      harness.draft(PARAPHRASES[0]!),
      harness.draft(PARAPHRASES[0]!),
    );
    expect(await group({ groupPending: true })).toMatchObject({
      unlabeled_clusters: 0,
    });
    expect(harness.requests("label")).toEqual([]);
  });

  it("keeps a label it cannot use from being stored", async () => {
    const labels = [
      "",
      "日本語のラベルを付ける",
      "one two three four five six seven eight nine ten eleven twelve thirteen",
      "x".repeat(81),
      "Mail tester@example.com first",
      "Never print [REDACTED]",
      null,
      "...",
    ];
    await harness.save(...singles(labels.length));
    harness.label = (text) =>
      labels[labels.findIndex((_, index) => unlikeText(index) === text)]!;
    expect(await group({ groupPending: true })).toMatchObject({
      failed_jobs: 1,
      labeled_clusters: 0,
      unlabeled_clusters: labels.length,
    });
    expect((await records("failed"))[0]!.cluster_ids).toHaveLength(
      labels.length,
    );
    expect(await records("labeled")).toEqual([]);
  });

  it("goes only over all stores", async () => {
    await harness.save(...singles(10));
    for (const command of [
      { repo: "octo/app", scope: "repository" as const },
      { scope: "global" as const },
    ]) {
      expect((await harness.distill(command)).provider).toMatchObject({
        grouping: null,
      });
    }
    expect(harness.sent).toEqual([]);
  });
});

describe("when unlabeled clusters are labeled", () => {
  beforeEach(() => {
    harness.label = ownLabel;
  });

  it("starts at ten clusters", async () => {
    await harness.save(...singles(9));
    expect(await group()).toMatchObject({
      trigger: null,
      unlabeled_clusters: 9,
    });
    expect(harness.sent).toEqual([]);
    await harness.save(harness.draft(unlikeText(9)));
    expect(await group()).toMatchObject({
      labeled_clusters: 10,
      trigger: "count",
      unlabeled_clusters: 0,
    });
  });

  it("starts at seven days for fewer", async () => {
    const timestamp = new Date(harness.now).toISOString();
    await harness.save(harness.draft(unlikeText(0), { timestamp }));
    harness.now += 7 * DAY - 1;
    expect(await group()).toMatchObject({ trigger: null });
    harness.now += 1;
    expect(await group()).toMatchObject({
      labeled_clusters: 1,
      trigger: "age",
    });
  });

  it("M4-AC-053: splits 41 clusters into two jobs that share labels", async () => {
    harness.label = (text) =>
      [0, 40].some((index) => unlikeText(index) === text)
        ? LABEL
        : ownLabel(text);
    await harness.save(...singles(41));
    expect(await group()).toMatchObject({
      labeled_clusters: 41,
      merged_clusters: 1,
    });
    const [first, second] = harness.requests("label");
    expect(first!.clusters).toHaveLength(40);
    expect(second!.clusters).toHaveLength(1);
    expect(second!.existing_labels).toContain(LABEL);
  });

  it("M4-AC-053: goes on with deferred clusters, whatever their number and age", async () => {
    await harness.save(...singles(41));
    expect(await group({ limit: 1 })).toMatchObject({
      labeled_clusters: 40,
      pending_labels: 40,
      unlabeled_clusters: 1,
    });
    const [deferred] = await records("deferred");
    expect(deferred!.cluster_ids).toHaveLength(1);
    expect(deferred!.label_ids).toHaveLength(40);
    expect(await group()).toMatchObject({
      labeled_clusters: 1,
      pending_labels: 0,
      trigger: "carried_over",
      unlabeled_clusters: 0,
    });
  });

  it("M4-AC-053: sends a cluster of a failed job once more in the next run only", async () => {
    await harness.save(harness.draft(unlikeText(0)));
    harness.intercept = failure;
    expect(await group({ groupPending: true })).toMatchObject({
      failed_jobs: 1,
      unlabeled_clusters: 1,
    });
    expect(harness.sent).toHaveLength(1);
    expect((await harness.groupingRecords()).map(({ type }) => type)).toEqual([
      "sent",
      "failed",
    ]);
    harness.intercept = () => undefined;
    expect(await group()).toMatchObject({
      labeled_clusters: 1,
      trigger: "carried_over",
    });
  });

  it.each([
    ["PROVIDER_REQUEST_FAILED", 1],
    ["PROVIDER_RESPONSE_TRUNCATED", 2],
  ] as const)(
    "distills ready jobs although labeling fails with %s",
    async (code, labelingRequests) => {
      const ask = "コミットの前に必ずテストを実行してください";
      await harness.save(
        ...singles(41),
        harness.draft(ask),
        harness.draft(ask),
      );
      harness.intercept = ({ kind }) => {
        if (kind !== "label") return undefined;
        throw new LlmProviderError(code, "system", "anthropic", "synthetic");
      };
      const { provider } = await harness.distill();
      expect(provider).toMatchObject({
        grouping: { failed_jobs: labelingRequests, labeled_clusters: 0 },
        jobs: [{ state: "completed" }],
        state: "completed",
      });
    },
  );

  it("gives a limit of one to a ready job before grouping", async () => {
    const ask = "コミットの前に必ずテストを実行してください";
    await harness.save(...singles(10), harness.draft(ask), harness.draft(ask));
    expect((await harness.distill({ limit: 1 })).provider).toMatchObject({
      grouping: { labeled_clusters: 0 },
      jobs: [{ state: "completed" }],
    });
    expect(await group({ limit: 1 })).toMatchObject({ labeled_clusters: 10 });
  });

  it("carries over the clusters of a run that ended before the answer", async () => {
    await harness.save(harness.draft(unlikeText(0)));
    harness.intercept = () => {
      throw new TypeError("synthetic bug");
    };
    await expect(harness.distill({ groupPending: true })).rejects.toThrow(
      "synthetic bug",
    );
    harness.intercept = () => undefined;
    expect(await group()).toMatchObject({ trigger: "carried_over" });
  });

  it("M4-AC-053: --group-pending makes no job without the consent or anything to send", async () => {
    await harness.configure({
      llm: { mode: "anthropic" },
      repoPolicies: { "octo/secret": { allowCloudTransmission: false } },
    });
    await harness.save(
      harness.draft(unlikeText(0), { project: SECRET }),
      harness.draft(unlikeText(1), { project: UNREGISTERED }),
      harness.draft(unlikeText(2), { project: UNRESOLVED }),
    );
    expect(await group({ groupPending: true })).toMatchObject({
      trigger: null,
      unlabeled_clusters: 0,
    });
    await harness.save(harness.draft(unlikeText(3)));
    await harness.configureConversations({ provider: {} });
    expect((await harness.distill({ groupPending: true })).provider).toEqual({
      missing_settings: [
        "provider.allowConversationContentTransmission",
        "provider.consentedMode",
      ],
      state: "disabled",
    });
    expect(harness.sent).toEqual([]);
    expect(await harness.groupingRecords()).toEqual([]);
  });

  it.each([
    [
      "denied",
      () =>
        harness.configure({
          llm: { mode: "anthropic" },
          repoPolicies: { "octo/app": { allowCloudTransmission: false } },
        }),
    ],
    [
      "excluded",
      () => harness.configureConversations({ excludeProjects: ["octo/app"] }),
    ],
  ])(
    "M4-AC-014: sends nothing of a repository %s while a run waits for the data area",
    async (_, refuse) => {
      await harness.save(harness.draft(unlikeText(0)));
      const { withJobPlanningLock } = ConversationStore.prototype;
      vi.spyOn(
        ConversationStore.prototype,
        "withJobPlanningLock",
      ).mockImplementation(async function (this: ConversationStore, work) {
        await refuse();
        return withJobPlanningLock.call(this, work);
      });
      await harness.distill({ groupPending: true });
      expect(harness.sent).toEqual([]);
    },
  );

  it("M4-AC-014, M4-AC-048, M4-AC-054: stands a cluster by an utterance that may be sent", async () => {
    await harness.configure({
      llm: { mode: "anthropic" },
      repoPolicies: { "octo/secret": { allowCloudTransmission: false } },
    });
    await harness.configureConversations({
      excludeProjects: ["octo/lib", "/home/tester/scratch"],
    });
    const text = "コミットの前に必ずテストを実行してください";
    await harness.save(
      ...[SECRET, UNREGISTERED, UNRESOLVED, LIB, SCRATCH, APP].map(
        (project, index) =>
          harness.draft(`${text} ${String(index)}`, { project }),
      ),
    );
    await group({ groupPending: true });
    expect(harness.requests("label")).toMatchObject([
      { clusters: [{ utterance: `${text} 5` }] },
    ]);
  });
});

describe("the labels a labeling job lists", () => {
  it("M4-AC-056: lists the closest 300, and compares every new label with the rest", async () => {
    harness.label = ownLabel;
    await harness.save(...singles(320));
    await group({ limit: 100 });
    // Every pair of labels was in one job, once.
    const together = new Map<string, number>();
    for (const { new_labels, other_labels } of harness.requests("compare")) {
      new_labels.forEach((left, index) => {
        for (const right of [...new_labels.slice(index + 1), ...other_labels]) {
          const pair = [left.label, right.label].sort().join("|");
          together.set(pair, (together.get(pair) ?? 0) + 1);
        }
      });
    }
    expect(together.size).toBe((320 * 319) / 2);

    const late = "Label zzz closest";
    harness.label = () => late;
    harness.same = (left, right) =>
      [left, right].includes(late) &&
      [left, right].includes(ownLabel(unlikeText(7)));
    await harness.save(harness.draft(`${unlikeText(319).slice(0, 14)} label`));
    await group({ groupPending: true, limit: 100 });
    const listed = harness.requests("label").at(-1)!.existing_labels;
    expect(listed).toHaveLength(300);
    expect(listed[0]).toBe(ownLabel(unlikeText(319)));
    expect(await records("aliased")).toHaveLength(1);
    expect((await merges()).at(-1)!.merged_cluster_ids).toHaveLength(1);
  }, 60_000);

  it("M4-AC-042: keeps every request within the provider's characters", async () => {
    // 80 characters each: 300 of them would not fit beside the clusters.
    harness.label = (text) =>
      text
        .replaceAll(" ", "")
        .match(/.{1,16}/gu)!
        .join(" ")
        .slice(0, 80)
        .trim();
    await harness.save(
      ...Array.from({ length: 280 }, (_, index) =>
        harness.draft(
          [0, 1, 2, 3].map((part) => unlikeText(index * 4 + part)).join(" "),
        ),
      ),
    );
    await group({ limit: 100 });
    for (const { clusters, existing_labels } of harness.requests("label")) {
      const characters = [
        ...clusters.map(({ utterance }) => utterance),
        ...existing_labels,
      ].join("").length;
      expect(characters).toBeLessThanOrEqual(PROVIDER_MAX_CHARACTERS);
    }
    for (const { new_labels, other_labels } of harness.requests("compare")) {
      expect(
        [...new_labels, ...other_labels].map(({ label }) => label).join("")
          .length,
      ).toBeLessThanOrEqual(PROVIDER_MAX_CHARACTERS);
    }
    expect(
      harness.requests("label").at(-1)!.existing_labels.length,
    ).toBeLessThan(240);
  }, 60_000);
});

describe("comparing labels", () => {
  beforeEach(() => {
    harness.label = ownLabel;
  });

  it("M4-AC-057: joins labels one job gave the same preference", async () => {
    await harness.save(...singles(3));
    harness.same = (left, right) =>
      [left, right].every((label) => label !== ownLabel(unlikeText(1)));
    expect(await group({ groupPending: true })).toMatchObject({
      merged_clusters: 1,
      pending_labels: 0,
    });
    const labels = (await records("labeled")).map(({ label_id }) => label_id);
    expect(await records("aliased")).toMatchObject([
      { alias_of: labels[0], label_id: labels[2] },
    ]);
    expect(harness.requests("extract")).toHaveLength(1);
  });

  it("M4-AC-056: sends the labels alone", async () => {
    await harness.save(...singles(3));
    await group({ groupPending: true });
    const [body] = harness.requests("compare");
    expect(body).toEqual({
      new_labels: [0, 1, 2].map((index) => ({
        id: `new-${String(index + 1)}`,
        label: ownLabel(unlikeText(index)),
      })),
      other_labels: [],
    });
    const texts = [
      ...harness.requests("label")[0]!.clusters.map((item) => item.utterance),
      ...body!.new_labels.map((item) => item.label),
    ];
    expect(await harness.admin().status()).toMatchObject({
      transmitted_characters: { provider: [...texts.join("")].length },
    });
  });

  it("has nothing to compare a first single label with", async () => {
    await harness.save(...singles(1));
    expect(await group({ groupPending: true })).toMatchObject({
      pending_labels: 0,
    });
    expect(harness.requests("compare")).toEqual([]);
    expect(await records("label_compared")).toMatchObject([
      { completed: true, other_label_ids: [] },
    ]);
  });

  it("M4-AC-056: compares pending labels without any other condition", async () => {
    await harness.save(...singles(3));
    await group({ groupPending: true, limit: 1 });
    expect(harness.requests("compare")).toEqual([]);
    expect(await group()).toMatchObject({ pending_labels: 0, trigger: null });
    expect(harness.requests("compare")).toHaveLength(1);
  });

  it("M4-AC-057: retries only the chunk that failed, and keeps the other's aliases", async () => {
    await harness.save(...singles(240));
    await group({ limit: 100 });
    harness.sent.length = 0;
    const [near, far] = [5, 230].map((index) => ownLabel(unlikeText(index)));
    await harness.save(harness.draft("a late one"), harness.draft("b, later"));
    harness.label = (text) => (text === "a late one" ? "Late a" : "Late b");
    harness.same = (left, right) =>
      ([left, right].includes("Late a") && [left, right].includes(near!)) ||
      ([left, right].includes("Late b") && [left, right].includes(far!));
    let compared = 0;
    harness.intercept = ({ kind }) => {
      if (kind !== "compare") return;
      compared += 1;
      if (compared === 2) failure();
    };
    expect(await group({ groupPending: true, limit: 100 })).toMatchObject({
      failed_jobs: 1,
      merged_clusters: 1,
      pending_labels: 2,
    });
    expect(
      harness.requests("compare").map((body) => body.other_labels.length),
    ).toEqual([200, 40]);
    // A new label meanwhile must not make the first chunk go again.
    await harness.save(harness.draft("c, the last"));
    harness.label = () => "Late c";
    harness.intercept = () => undefined;
    harness.sent.length = 0;
    expect(await group({ groupPending: true, limit: 100 })).toMatchObject({
      merged_clusters: 1,
      pending_labels: 0,
    });
    const [retry, ...rest] = harness.requests("compare");
    expect(retry!.new_labels.map(({ label }) => label)).toEqual([
      "Late a",
      "Late b",
    ]);
    // The chunk that failed, and the label that is new to them.
    expect(retry!.other_labels).toHaveLength(41);
    expect(rest.map(({ new_labels }) => new_labels.length)).toEqual([1, 1]);
  }, 60_000);

  it("M4-AC-056: goes on with the next chunk when the limit stops it", async () => {
    await harness.save(...singles(240));
    await group({ limit: 100 });
    harness.sent.length = 0;
    await harness.save(harness.draft("a late one"));
    harness.label = () => "Late a";
    // One labeling job and one chunk.
    await group({ groupPending: true, limit: 2 });
    expect(await records("deferred")).toHaveLength(1);
    const first = harness.requests("compare")[0]!.other_labels;
    expect(await group()).toMatchObject({ pending_labels: 0 });
    const second = harness.requests("compare")[1]!.other_labels;
    expect(first).toHaveLength(200);
    expect(second).toHaveLength(40);
    const labels = [...first, ...second].map(({ label }) => label);
    expect(new Set(labels).size).toBe(240);
  }, 60_000);

  it("M4-AC-057: does not mark labels compared when their only job failed", async () => {
    await harness.save(...singles(2));
    harness.intercept = ({ kind }) =>
      kind === "compare" ? failure() : undefined;
    expect(await group({ groupPending: true })).toMatchObject({
      failed_jobs: 1,
      pending_labels: 2,
    });
    expect(harness.requests("compare")).toHaveLength(1);
    harness.intercept = () => undefined;
    expect(await group()).toMatchObject({ pending_labels: 0 });
  });

  it("M4-AC-057: follows a chain of aliases to the oldest label", async () => {
    const texts = [0, 1, 2].map(unlikeText);
    const labels = texts.map(ownLabel);
    for (const [index, text] of texts.entries()) {
      await harness.save(harness.draft(text));
      harness.same = (left, right) =>
        // C is B, and B is A, but C is not said to be A.
        [left, right].includes(labels[index]!) &&
        [left, right].includes(labels[index - 1]!);
      await group({ groupPending: true });
    }
    const ids = (await records("labeled")).map(({ label_id }) => label_id);
    expect(await records("aliased")).toMatchObject([
      { alias_of: ids[0], label_id: ids[1] },
      { alias_of: ids[0], label_id: ids[2] },
    ]);
    const clusters = (await records("labeled")).map(
      ({ cluster_id }) => cluster_id,
    );
    expect(await merges()).toMatchObject([
      { cluster_id: clusters[0], merged_cluster_ids: [clusters[1]] },
      { cluster_id: clusters[0], merged_cluster_ids: [clusters[2]] },
    ]);
  });

  it("ignores pairs it did not ask about", async () => {
    await harness.save(...singles(3));
    await group({ groupPending: true });
    await harness.save(harness.draft("a late one"));
    harness.label = () => "Late a";
    harness.intercept = ({ kind }) =>
      kind === "compare"
        ? JSON.stringify({
            same_pairs: [
              { left_id: "other-1", right_id: "other-2" },
              { left_id: "new-1", right_id: "other-99" },
              { left_id: "new-1", right_id: "new-1" },
            ],
          })
        : undefined;
    expect(await group({ groupPending: true })).toMatchObject({
      merged_clusters: 0,
      pending_labels: 0,
    });
    expect(await records("aliased")).toEqual([]);
  });
});

describe("labels that may no longer be sent", () => {
  beforeEach(async () => {
    harness.label = ownLabel;
    await harness.save(
      harness.draft(unlikeText(0), { project: SECRET }),
      harness.draft(unlikeText(1), { project: SCRATCH }),
      harness.draft(unlikeText(2), { project: LIB }),
      harness.draft(unlikeText(3)),
    );
    await group({ groupPending: true, limit: 1 });
    harness.sent.length = 0;
    await harness.save(harness.draft("a late one"));
    harness.label = () => "Late a";
  });

  /** Every label text the provider got after the setup. */
  function sentLabels() {
    return harness.sent.flatMap(({ body, kind }) =>
      kind === "label"
        ? body.existing_labels
        : [...body.new_labels, ...body.other_labels].map(({ label }) => label),
    );
  }

  it("M4-AC-057: keeps those of denied and excluded projects out of both jobs", async () => {
    await harness.configure({
      llm: { mode: "anthropic" },
      repoPolicies: { "octo/secret": { allowCloudTransmission: false } },
    });
    await harness.configureConversations({
      excludeProjects: ["octo/lib", "/home/tester/scratch"],
    });
    await group({ groupPending: true });
    expect(harness.requests("compare")).toHaveLength(1);
    expect(new Set(sentLabels())).toEqual(
      new Set([ownLabel(unlikeText(3)), "Late a"]),
    );
  });

  it("M4-AC-057: leaves out a repository denied while the run goes on", async () => {
    harness.intercept = async ({ kind }) => {
      if (kind === "label") {
        await harness.configure({
          llm: { mode: "anthropic" },
          repoPolicies: { "octo/secret": { allowCloudTransmission: false } },
        });
      }
      return undefined;
    };
    const denied = ownLabel(unlikeText(0));
    // The answer may repeat the denied label: nothing of it is kept.
    harness.label = () => denied;
    const before = await records("labeled");
    expect(await group({ groupPending: true })).toMatchObject({
      failed_jobs: 1,
      labeled_clusters: 0,
    });
    expect(harness.requests("label")[0]!.existing_labels).toContain(denied);
    expect(await records("labeled")).toEqual(before);

    harness.label = (text) => `Late ${text[0]!}`;
    const { length } = harness.sent;
    await group({ groupPending: true });
    const later = harness.sent.slice(length);
    expect(later.map(({ kind }) => kind)).toEqual(["label", "compare"]);
    for (const { request } of later) {
      expect(request.input).not.toContain(denied);
    }
  });

  it("M4-AC-057: sends no request built before a denial", async () => {
    const lock = ConversationStore.prototype.withJobPlanningLock;
    vi.spyOn(
      ConversationStore.prototype,
      "withJobPlanningLock",
    ).mockImplementation(async function <T>(
      this: ConversationStore,
      work: Parameters<typeof lock<T>>[0],
    ) {
      const result = await lock.call(this, work);
      if ((result as { kind?: string } | null)?.kind === "labeling") {
        await harness.configure({
          llm: { mode: "anthropic" },
          repoPolicies: { "octo/secret": { allowCloudTransmission: false } },
        });
      }
      return result as T;
    });
    expect(await group({ groupPending: true })).toMatchObject({
      failed_jobs: 1,
      labeled_clusters: 0,
    });
    expect(harness.requests("label")).toEqual([]);
    // The labels that may go are still compared.
    expect(sentLabels()).not.toContain(ownLabel(unlikeText(0)));
  });

  it("M4-AC-057: judges a label by what expiry left of its utterance", async () => {
    await harness.configure({
      llm: { mode: "anthropic" },
      repoPolicies: { "octo/secret": { allowCloudTransmission: false } },
    });
    await harness.configureConversations({
      excludeProjects: ["octo/lib"],
      retentionDays: 1,
    });
    harness.now += 10 * DAY;
    await harness.conversations().applyRetention(
      parseConversationDistillationConfig({
        enabled: true,
        retentionDays: 1,
        schemaVersion: 1,
      }),
    );
    await harness.save(harness.draft("b, later"));
    await group({ groupPending: true });
    expect(new Set(sentLabels())).toEqual(
      new Set([ownLabel(unlikeText(1)), ownLabel(unlikeText(3)), "Late a"]),
    );
  });

  it("M4-AC-057: purge removes the label's text and keeps it from the provider", async () => {
    const purged = ownLabel(unlikeText(3));
    expect(await harness.groupingFile()).toContain(purged);
    await harness.admin().purge({ name_with_owner: "octo/app" });
    expect(await harness.groupingFile()).not.toContain(purged);
    await harness.save(harness.draft("b, later", { project: LIB }));
    await group({ groupPending: true });
    expect(sentLabels()).not.toContain(purged);
    expect(sentLabels()).toContain(ownLabel(unlikeText(0)));
  });

  it("gives an equal new label its own ID, and still joins the clusters", async () => {
    await harness.configure({
      llm: { mode: "anthropic" },
      repoPolicies: { "octo/secret": { allowCloudTransmission: false } },
    });
    harness.label = () => ownLabel(unlikeText(0));
    expect(await group({ groupPending: true })).toMatchObject({
      merged_clusters: 1,
    });
    const labeled = await records("labeled");
    expect(await records("aliased")).toMatchObject([
      { alias_of: labeled[0]!.label_id, label_id: labeled.at(-1)!.label_id },
    ]);
  });
});

describe("what changes while the provider answers", () => {
  it("keeps nothing of an answer about a purged utterance", async () => {
    harness.label = ownLabel;
    await harness.save(
      harness.draft(unlikeText(0)),
      harness.draft(unlikeText(1)),
    );
    harness.intercept = async ({ kind }) => {
      if (kind === "label" && harness.requests("label").length === 1) {
        await harness.admin().purge({ session_id: "session-1" });
      }
    };
    expect(await group({ groupPending: true })).toMatchObject({
      failed_jobs: 1,
      labeled_clusters: 0,
    });
    expect(await records("labeled")).toEqual([]);
    // The cluster that is left goes again, by itself.
    expect(await group()).toMatchObject({ labeled_clusters: 1 });
  });

  it("ties no labels together through one purged during their comparison", async () => {
    harness.label = ownLabel;
    await harness.save(harness.draft(unlikeText(0), { session_id: "old" }));
    await group({ groupPending: true });
    await harness.save(
      harness.draft(unlikeText(1)),
      harness.draft(unlikeText(2)),
    );
    harness.intercept = async ({ body, kind }) => {
      if (kind !== "compare" || harness.requests("compare").length > 1) {
        return undefined;
      }
      await harness.admin().purge({ session_id: "old" });
      const [purged] = body.other_labels;
      return JSON.stringify({
        same_pairs: body.new_labels.map(({ id }) => ({
          left_id: id,
          right_id: purged!.id,
        })),
      });
    };
    expect(await group({ groupPending: true })).toMatchObject({
      merged_clusters: 0,
    });
    expect(await records("aliased")).toEqual([]);
    // What is left was compared again, without the purged one.
    expect(harness.requests("compare")).toHaveLength(2);
    expect(await records("label_compared")).toMatchObject([
      {},
      { other_label_ids: [], outcome: "succeeded" },
    ]);
  });

  it("writes nothing about clusters a key reset discarded", async () => {
    harness.label = ownLabel;
    await harness.save(...singles(2));
    harness.intercept = async ({ kind }) => {
      if (kind === "label") await harness.admin().resetKey({ restart: false });
    };
    await group({ groupPending: true });
    expect(await harness.groupingRecords()).toEqual([]);

    harness.intercept = () => undefined;
    await harness.save(...singles(2));
    harness.intercept = async ({ kind }) => {
      if (kind === "compare") {
        await harness.admin().resetKey({ restart: false });
      }
    };
    await group({ groupPending: true });
    expect(await harness.groupingRecords()).toEqual([]);
  });

  it("finishes a merge an earlier run recorded the labels of", async () => {
    harness.label = () => LABEL;
    await harness.save(...PARAPHRASES.map((text) => harness.draft(text)));
    harness.intercept = ({ kind }) => {
      // Stops the run after the labels were recorded and merged.
      if (kind === "extract") throw new TypeError("synthetic bug");
    };
    await expect(harness.distill({ groupPending: true })).rejects.toThrow();
    expect(await merges()).toHaveLength(1);
    harness.intercept = () => undefined;
    expect((await harness.distill()).provider).toMatchObject({
      jobs: [{ state: "completed" }],
    });
  });
});
