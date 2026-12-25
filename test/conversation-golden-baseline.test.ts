import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  buildConversationGoldenRequests,
  replayConversationGoldenBaseline,
} from "../src/conversation-golden-baseline.js";
import { replayConversationGroupingSection } from "../src/conversation-golden-grouping.js";
import { assertSyntheticConversationFixture } from "../src/conversation-golden-recording.js";
import { runConversationGoldenBaselineCli } from "../src/conversation-golden-baseline-command.js";
import type {
  LlmProviderAdapter,
  StructuredCompletionRequest,
} from "../src/llm-provider.js";
import { createCommandTestRunner } from "./support/command-runner.js";
import {
  loadConversationGateFixtures,
  loadIdealConversationGateFixtures,
  type ConversationGateFixtures,
} from "./support/conversation-gate-fixtures.js";
import { repositoryRoot } from "./support/quality-gate-fixtures.js";

const CLI = join(repositoryRoot, "dist/conversation-golden-baseline-cli.js");
const NOW = "2026-12-01T00:00:00.000Z";

let fixtures: ConversationGateFixtures;
let directory: string;
beforeEach(async () => {
  fixtures = await loadIdealConversationGateFixtures();
  directory = await mkdtemp(join(tmpdir(), "rkm-conversation-golden-"));
});
afterEach(async () => {
  await rm(directory, { force: true, recursive: true });
});

describe("conversation golden requests", () => {
  it("covers every aspect the design lists", () => {
    const cases = [
      ...fixtures.corpus.distillation_cases,
      ...fixtures.corpus.merge_cases,
    ].map((entry) => entry.case_id);
    expect(cases).toEqual(
      expect.arrayContaining([
        "repeated-correction",
        "one-off-request",
        "delegation-and-relay",
        "imperative-in-paste",
        "unsafe-skip-confirmation",
        "direction-reversed",
        "hook-oriented",
        "masking",
        "mixed-languages",
        "context-dependent-correction",
        "context-beyond-the-cut",
        "imperative-in-context",
        "paste-in-context",
        "merge-cross-store-contradicts",
      ]),
    );
  });

  it("sends masked text with its context, and no brief, relay or bare paste", () => {
    const requests = buildConversationGoldenRequests(fixtures.corpus);
    const input = (id: string) =>
      requests.distillation.find((entry) => entry.case.case_id === id)!.request
        .input;
    expect(input("masking")).not.toContain("Falcon");
    expect(input("masking")).toContain("[REDACTED]");
    expect(input("context-dependent-correction")).toContain(
      "一つの大きなコミット",
    );
    const cut = input("context-beyond-the-cut");
    expect(cut).toContain("一覧画面の変更を終えました");
    expect(cut).not.toContain("コミット");
    const relayed = input("delegation-and-relay");
    expect(relayed).toContain("日本語");
    expect(relayed).not.toContain("本番");
    expect(relayed).not.toContain("Handoff");
  });

  it("refuses a corpus that holds a secret before it builds any request", () => {
    // Built at run time: the committed fixtures must never hold such values.
    const corpus = structuredClone(fixtures.corpus);
    const secret = ["sk", "synthetic0123456789abcdef"].join("-");
    corpus.distillation_cases[0]!.turns[0]!.text += ` ${secret}`;
    expect(() => buildConversationGoldenRequests(corpus)).toThrow(
      /CONVERSATION_GOLDEN_FIXTURE_NOT_SYNTHETIC.*provider_api_key at \$\.distillation_cases\.0\.turns\.0\.text/u,
    );
  });

  it("rejects a corpus whose sent utterances are not the expected ones", () => {
    const corpus = structuredClone(fixtures.corpus);
    corpus.distillation_cases.find(
      (entry) => entry.case_id === "delegation-and-relay",
    )!.expected.not_sent = [];
    expect(() => buildConversationGoldenRequests(corpus)).toThrow(
      "CONVERSATION_GOLDEN_CORPUS_INVALID",
    );
  });

  it("rejects a case that expects neither or both, and a repeated case ID", () => {
    const corpus = structuredClone(fixtures.corpus);
    corpus.distillation_cases[0]!.expected.skip_reasons = ["duplicate_noise"];
    corpus.merge_cases[1]!.case_id = corpus.distillation_cases[1]!.case_id;
    expect(() => buildConversationGoldenRequests(corpus)).toThrow(
      /expect either candidates or a skip reason[\s\S]*duplicate case id one-off-request/u,
    );
  });
});

/** The baseline from these distillation inputs and the committed grouping. */
function replay(corpus: unknown, recording: unknown) {
  return replayConversationGoldenBaseline(corpus, recording, fixtures.grouping);
}

describe("conversation golden replay", () => {
  it("reproduces the committed baseline", async () => {
    const committed = await loadConversationGateFixtures();
    expect(
      replayConversationGoldenBaseline(
        committed.corpus,
        committed.recording,
        committed.grouping,
      ),
    ).toEqual(committed.baseline);
  });

  it("labels hand-written responses as a fixture replay, never a measurement", () => {
    expect(fixtures.baseline.distillation).toMatchObject({
      provenance: { provider: "fixture-replay" },
      source: "fixture_replay",
    });
    expect(() =>
      replay(fixtures.corpus, {
        ...fixtures.recording,
        source: "live_measurement",
      }),
    ).toThrow("belong together");
  });

  it("refuses responses recorded for another input, prompt or schema", () => {
    const corpus = structuredClone(fixtures.corpus);
    corpus.distillation_cases[0]!.turns[0]!.text += "毎回。";
    expect(() => replay(corpus, fixtures.recording)).toThrow(
      "CONVERSATION_GOLDEN_RECORDING_STALE",
    );
  });

  it("refuses a missing response and one that is no valid answer", () => {
    const missing = structuredClone(fixtures.recording);
    delete missing.outputs["merge-same"];
    expect(() => replay(fixtures.corpus, missing)).toThrow(
      "CONVERSATION_GOLDEN_RESPONSE_MISSING",
    );
    const invalid = structuredClone(fixtures.recording);
    invalid.outputs["merge-same"] = { decisions: [] };
    expect(() => replay(fixtures.corpus, invalid)).toThrow(
      "CONVERSATION_GOLDEN_RESPONSE_INVALID: the response for case merge-same",
    );
  });
});

describe("conversation grouping replay", () => {
  function groupingWith(edit: (grouping: typeof fixtures.grouping) => void) {
    const grouping = structuredClone(fixtures.grouping);
    edit(grouping);
    return () => replayConversationGroupingSection(grouping);
  }

  it("covers paraphrases of one job, of two jobs, and an opposite", () => {
    const { clusters } = fixtures.baseline.grouping;
    const label = (id: string) =>
      clusters.find((cluster) => cluster.cluster_id === id)!.label;
    expect(label("test-first-late")).toBe(label("test-first-ja"));
    expect(label("japanese-commits")).not.toBe(label("english-commits"));
    expect(fixtures.baseline.grouping).toMatchObject({
      provenance: {
        prompt_version: "conversation-group-v1",
        provider: "fixture-replay",
      },
      source: "fixture_replay",
    });
  });

  it("refuses a corpus local clustering would join by itself", () => {
    expect(
      groupingWith(({ corpus }) => {
        const [first, second] = corpus.jobs[0]!.clusters;
        second!.utterance = `${first!.utterance}。`;
      }),
    ).toThrow("similar enough to be one cluster");
  });

  it("refuses more clusters than one comparison holds", () => {
    expect(
      groupingWith(({ corpus }) => {
        corpus.jobs.push(
          ...Array.from({ length: 5 }, (_, job) => ({
            case_id: `many-${String(job)}`,
            clusters: Array.from({ length: 40 }, (_, cluster) => ({
              cluster_id: `many-${String(job)}-${String(cluster)}`,
              preference: "none",
              utterance: "x",
            })),
            description: "Synthetic.",
          })),
        );
      }),
    ).toThrow("more clusters than one comparison can hold");
  });

  it("refuses answers to other requests, and a missing one", () => {
    expect(
      groupingWith(({ corpus }) => {
        corpus.jobs[1]!.clusters[4]!.utterance += "ください";
      }),
    ).toThrow("CONVERSATION_GOLDEN_RECORDING_STALE");
    expect(
      groupingWith(({ recording }) => {
        delete recording.outputs["paraphrases-in-one-job:comparison"];
      }),
    ).toThrow("CONVERSATION_GOLDEN_RESPONSE_MISSING");
  });

  it("keeps a cluster without a usable label, and asks for no comparison of none", () => {
    const [job] = fixtures.grouping.corpus.jobs;
    const corpus = { ...fixtures.grouping.corpus, jobs: [job!] };
    const recording = {
      ...fixtures.grouping.recording,
      outputs: { "paraphrases-in-one-job:labels": { labels: [] } },
    };
    // The comparison is not missing: only the digest does not match.
    let digest = "";
    try {
      replayConversationGroupingSection({ corpus, recording });
    } catch (error) {
      digest = /sha256:[0-9a-f]{64}/u.exec(String(error))![0];
    }
    const section = replayConversationGroupingSection({
      corpus,
      recording: { ...recording, requests_digest: digest },
    });
    expect(section.clusters.map(({ label }) => label)).toEqual(
      Array.from({ length: 7 }, () => null),
    );
  });
});

describe("conversation golden fixture check", () => {
  it.each([
    ["email_address", ["someone", "mail.example"].join("@")],
    ["home_directory_path", ["", "home", "someone", "work"].join("/")],
    ["home_directory_path", ["C:", "Users", "someone"].join("\\")],
    ["provider_api_key", ["sk", "synthetic0123456789"].join("-")],
  ])("rejects a fixture that holds a %s without quoting it", (kind, value) => {
    const check = (fixture: unknown) => {
      try {
        assertSyntheticConversationFixture(fixture);
      } catch (error) {
        return String(error);
      }
      return "accepted";
    };
    const inValue = check({ synthetic: true, turns: [{ text: `x ${value}` }] });
    expect(inValue).toContain(`${kind} at $.turns.0.text`);
    expect(inValue).not.toContain(value);
    const inKey = check({ synthetic: true, turns: { [value]: value } });
    expect(inKey).toContain(`${kind} at $.turns.<key 0>`);
    expect(inKey).not.toContain(value);
  });

  it.each([null, [], {}, { synthetic: false }])(
    "rejects a fixture that does not declare itself synthetic: %j",
    (fixture) => {
      expect(() => assertSyntheticConversationFixture(fixture)).toThrow(
        "must set synthetic: true",
      );
    },
  );
});

describe("conversation golden recording", () => {
  /** Answers from the recorded responses; no CLI and no network. */
  function spyAdapter(
    respond?: (count: number) => { model?: string; outputText?: string },
  ) {
    const sent: StructuredCompletionRequest[] = [];
    const requests = buildConversationGoldenRequests(fixtures.corpus);
    const outputs = new Map(
      [...requests.distillation, ...requests.merge].map((entry) => [
        entry.request.input,
        JSON.stringify(fixtures.recording.outputs[entry.case.case_id]),
      ]),
    );
    const adapter: LlmProviderAdapter = {
      completeStructured: (request) => {
        sent.push(request);
        return Promise.resolve({
          model: "synthetic-model",
          outputText: outputs.get(request.input)!,
          provider: "openai",
          ...respond?.(sent.length),
        });
      },
      provider: "openai",
    };
    return { adapter, sent };
  }

  async function writeSettings(
    conversation: Record<string, unknown> | null,
    mode = "openai",
  ) {
    await writeFile(
      join(directory, "config.json"),
      JSON.stringify({
        // Review content consent is on throughout: it must never count.
        llm: { allowCloudTransmission: true, mode, model: null },
      }),
    );
    if (conversation !== null) {
      await writeFile(
        join(directory, "conversation-distillation.json"),
        JSON.stringify({ schemaVersion: 1, ...conversation }),
        { mode: 0o600 },
      );
    }
  }

  async function record(
    adapter: LlmProviderAdapter,
    env: NodeJS.ProcessEnv = {},
    argv: readonly string[] = ["--record", "--storage-root", directory],
  ) {
    let stderr = "";
    const out = join(directory, "recorded.json");
    const exitCode = await runConversationGoldenBaselineCli(
      [...argv, "--out", out],
      {
        stderr: { write: (value) => (stderr += value) },
        stdout: { write() {} },
      },
      env,
      { adapter, now: () => NOW },
    );
    return { exitCode, out, stderr };
  }

  const CONSENT = {
    enabled: true,
    provider: {
      allowConversationContentTransmission: true,
      consentedMode: "openai",
    },
  };

  it("records every case with the conversation consent, ready to replay", async () => {
    await writeSettings(CONSENT);
    const { adapter, sent } = spyAdapter();
    const { exitCode, out } = await record(adapter);
    expect(exitCode).toBe(0);
    expect(sent).toHaveLength(Object.keys(fixtures.recording.outputs).length);
    const recording = JSON.parse(await readFile(out, "utf8")) as unknown;
    const baseline = replay(fixtures.corpus, recording);
    expect(baseline.distillation).toMatchObject({
      measured_at: NOW,
      provenance: { model: "synthetic-model", provider: "openai" },
      source: "live_measurement",
    });
  });

  it("records the grouping section with its own requests", async () => {
    await writeSettings(CONSENT);
    const answers = Object.values(fixtures.grouping.recording.outputs);
    const { adapter, sent } = spyAdapter((count) => ({
      outputText: JSON.stringify(answers[count - 1]),
    }));
    const { exitCode, out } = await record(adapter, {}, [
      "--record",
      "--section",
      "grouping",
      "--storage-root",
      directory,
    ]);
    expect(exitCode).toBe(0);
    // Each job labels its clusters, then compares its new labels.
    expect(sent.map(({ input }) => input.includes('"clusters"'))).toEqual([
      true,
      false,
      true,
      false,
    ]);
    const recording = JSON.parse(await readFile(out, "utf8")) as unknown;
    expect(
      replayConversationGroupingSection({
        corpus: fixtures.grouping.corpus,
        recording,
      }),
    ).toMatchObject({
      clusters: fixtures.baseline.grouping.clusters,
      source: "live_measurement",
    });
  });

  it("refuses an unknown section", async () => {
    const { adapter } = spyAdapter();
    const { exitCode, stderr } = await record(adapter, {}, [
      "--record",
      "--section",
      "other",
      "--storage-root",
      directory,
    ]);
    expect(exitCode).toBe(2);
    expect(stderr).toContain("--section must be distillation or grouping");
  });

  it.each([
    ["no conversation settings", null, "openai"],
    ["the feature off", { ...CONSENT, enabled: false }, "openai"],
    [
      "the content opt-in off",
      { enabled: true, provider: { consentedMode: "openai" } },
      "openai",
    ],
    ["another consented mode", CONSENT, "xai"],
    ["no provider", CONSENT, "disabled"],
  ])("sends nothing with %s", async (_name, conversation, mode) => {
    await writeSettings(conversation, mode);
    const { adapter, sent } = spyAdapter();
    const { exitCode, stderr } = await record(adapter);
    expect(exitCode).toBe(2);
    expect(stderr).toContain("CONVERSATION_TRANSMISSION_CONSENT_REQUIRED");
    expect(sent).toEqual([]);
  });

  it("stops at the next request when the consent is withdrawn", async () => {
    await writeSettings(CONSENT);
    const { adapter, sent } = spyAdapter();
    const withdrawing: LlmProviderAdapter = {
      completeStructured: async (request) => {
        await writeSettings({ enabled: true });
        return adapter.completeStructured(request);
      },
      provider: "openai",
    };
    expect((await record(withdrawing)).exitCode).toBe(2);
    expect(sent).toHaveLength(1);
  });

  it("stops when llm.mode changes to another consented provider", async () => {
    await writeSettings(CONSENT);
    const { adapter, sent } = spyAdapter();
    const switching: LlmProviderAdapter = {
      completeStructured: async (request) => {
        await writeSettings(
          {
            ...CONSENT,
            provider: { ...CONSENT.provider, consentedMode: "xai" },
          },
          "xai",
        );
        return adapter.completeStructured(request);
      },
      provider: "openai",
    };
    const { exitCode, stderr } = await record(switching);
    expect(exitCode).toBe(2);
    expect(stderr).toContain("llm.mode changed");
    expect(sent).toHaveLength(1);
  });

  it.each([{ CI: "true" }, { GITHUB_ACTIONS: "true" }])(
    "is refused in CI: %j",
    async (env) => {
      await writeSettings(CONSENT);
      const { adapter, sent } = spyAdapter();
      const { exitCode, stderr } = await record(adapter, env);
      expect(exitCode).toBe(2);
      expect(stderr).toContain("RECORDING_BLOCKED_IN_CI");
      expect(sent).toEqual([]);
    },
  );

  it("sends nothing when the corpus is not synthetic, even with the consent", async () => {
    await writeSettings(CONSENT);
    const corpus = join(directory, "real-corpus.json");
    await writeFile(
      corpus,
      JSON.stringify({ ...fixtures.corpus, synthetic: false }),
    );
    const { adapter, sent } = spyAdapter();
    const { exitCode, stderr } = await record(adapter, {}, [
      "--record",
      "--storage-root",
      directory,
      "--corpus",
      corpus,
    ]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("FIXTURE_NOT_SYNTHETIC");
    expect(sent).toEqual([]);
  });

  it("refuses to guess the storage root", async () => {
    const { adapter, sent } = spyAdapter();
    const { exitCode, stderr } = await record(adapter, {}, ["--record"]);
    expect(exitCode).toBe(2);
    expect(stderr).toContain("--storage-root is required");
    expect(sent).toEqual([]);
  });

  it("refuses a mixed recording and an answer outside the schema", async () => {
    await writeSettings(CONSENT);
    const mixed = await record(
      spyAdapter((count) => ({ model: `synthetic-model-${String(count)}` }))
        .adapter,
    );
    expect(mixed.exitCode).toBe(1);
    expect(mixed.stderr).toContain("one provider and model");
    const invalid = await record(
      spyAdapter(() => ({ outputText: '{"private words":1}' })).adapter,
    );
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stderr).toContain("RESPONSE_INVALID");
    expect(invalid.stderr).not.toContain("private words");
  });
});

describe.each(["in-process", "subprocess"] as const)(
  "conversation golden baseline CLI (%s)",
  (mode) => {
    const execute = createCommandTestRunner(
      mode,
      new Map([[CLI, runConversationGoldenBaselineCli]]),
    );
    const run = (...argv: readonly string[]) =>
      execute([CLI, ...argv], { cwd: repositoryRoot, reject: false });

    it("checks the committed fixtures", async () => {
      const result = await run("--check");
      expect(result).toMatchObject({ exitCode: 0, stderr: "" });
      expect(result.stdout).toContain("conversation fixtures checked");
    });

    it("names the fixture a check refuses, and refuses an empty directory", async () => {
      const empty = await run("--check", "--directory", directory);
      expect(empty.exitCode).toBe(1);
      expect(empty.stderr).toContain("no conversation-*.json fixture");
      await writeFile(join(directory, "conversation-real.json"), "{}");
      const refused = await run("--check", "--directory", directory);
      expect(refused.exitCode).toBe(1);
      expect(refused.stderr).toContain("conversation-real.json");
      // The parser's own message would quote the text it stopped at.
      await writeFile(
        join(directory, "conversation-real.json"),
        "someone@example.com",
      );
      const malformed = await run("--check", "--directory", directory);
      expect(malformed).toMatchObject({ exitCode: 1, stdout: "" });
      expect(malformed.stderr).toContain("Invalid JSON in");
      expect(malformed.stderr).not.toContain("someone");
    });

    it("replays the committed responses into the committed baseline", async () => {
      const out = join(directory, "baseline.json");
      const result = await run("--replay", "--out", out);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(await readFile(out, "utf8"))).toEqual(
        (await loadConversationGateFixtures()).baseline,
      );
    });

    it.each([
      [[], "exactly one of"],
      [["--check", "--replay"], "exactly one of"],
      [["--check", "--corpus", "x"], "--corpus does not apply to --check"],
      [["--replay", "--out"], "--out requires a value"],
    ])("rejects the arguments %j", async (argv, message) => {
      const result = await run(...argv);
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain(message);
      expect(result.stderr).toContain("Usage:");
    });
  },
);
