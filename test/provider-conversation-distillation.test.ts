import { chmod, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CONVERSATION_CONFIG_FILE_NAME,
  parseConversationDistillationConfig,
} from "../src/conversation-config.js";
import { PROVIDER_MAX_CHARACTERS } from "../src/conversation-distillation-prompt.js";
import { ConversationStore } from "../src/conversation-store.js";
import { RepoKnowledgeConfigSchema } from "../src/domain-schemas.js";
import {
  LlmProviderError,
  type LlmProviderErrorCode,
} from "../src/llm-provider.js";
import { GlobalStore } from "../src/global-store.js";
import { HostAssistedConversationService } from "../src/host-assisted-conversation-service.js";
import { ModelPlaneKnowledgeService } from "../src/model-plane-knowledge-service.js";
import { withPosixFileLock } from "../src/posix-file-lock.js";
import { RepositoryRegistry } from "../src/repository-registry.js";
import { evaluateConversationProviderTransmission } from "../src/provider-transmission.js";
import {
  APP,
  candidate,
  LIB,
  ProviderConversationHarness,
  SCRATCH,
  SECRET,
  UNREGISTERED,
  UNRESOLVED,
} from "./support/provider-conversation-harness.js";

const ASK = "コミットの前に必ずテストを実行してください";

let harness: ProviderConversationHarness;

beforeEach(async () => {
  harness = await new ProviderConversationHarness(
    await mkdtemp(join(tmpdir(), "rk-conv-provider-")),
  ).start();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(harness.root, { force: true, recursive: true });
});

/** As the CLI adapters throw them: every failure is of kind `system`. */
function providerError(code: LlmProviderErrorCode) {
  return new LlmProviderError(code, "system", "anthropic", "synthetic failure");
}

/** The jobs of a completed or stopped provider run. */
function jobsOf(
  report: Awaited<ReturnType<ProviderConversationHarness["distill"]>>,
) {
  if (!("jobs" in report.provider)) throw new Error("nothing was sent");
  return report.provider.jobs;
}

/**
 * Has something else (a purge, an ingest) take `.lock` right after a run
 * chose what to send, and keep it until `sent`. A request that waited for the
 * lock then would go out on settings and utterances from before the wait.
 */
function holdLockOnceChosen(sent: Promise<unknown>): void {
  const lockPath = join(harness.root, "conversations", ".lock");
  let held = false;
  for (const method of ["withDataAreaLock", "withJobPlanningLock"] as const) {
    const original = ConversationStore.prototype[method] as LockedWork;
    vi.spyOn(
      ConversationStore.prototype as unknown as Record<string, LockedWork>,
      method,
    ).mockImplementation(async function (this: unknown, work) {
      const result = await original.call(this, work);
      if (!held && CHOSE_CONTENT[method](result)) {
        held = true;
        await new Promise<void>((entered) => {
          void withPosixFileLock(lockPath, 0, () => {
            entered();
            return sent;
          });
        });
      }
      return result;
    });
  }
}

type LockedWork = (this: unknown, work: unknown) => Promise<unknown>;

/** Whether a prepare returned jobs, or a grouping step clusters to label. */
const CHOSE_CONTENT = {
  withDataAreaLock: (result: unknown) =>
    ((result as { readonly jobs?: readonly unknown[] }).jobs ?? []).length > 0,
  withJobPlanningLock: (result: unknown) =>
    (result as { readonly kind?: string } | null)?.kind === "labeling",
};

describe("consent for conversation content", () => {
  const allowed = {
    conversation: {
      enabled: true,
      provider: {
        allowConversationContentTransmission: true,
        consentedMode: "anthropic",
      },
    },
    mode: "anthropic",
    present: true,
  };

  it.each([
    ["every condition", allowed, []],
    [
      "no settings file",
      { ...allowed, present: false },
      ["conversation-distillation.json"],
    ],
    [
      "conversation distillation off",
      {
        ...allowed,
        conversation: { ...allowed.conversation, enabled: false },
      },
      ["enabled"],
    ],
    [
      "no consent for conversation content",
      {
        ...allowed,
        conversation: {
          enabled: true,
          provider: {
            allowConversationContentTransmission: false,
            consentedMode: "anthropic",
          },
        },
      },
      ["provider.allowConversationContentTransmission"],
    ],
    [
      "consent for another provider",
      { ...allowed, mode: "openai" },
      ["provider.consentedMode"],
    ],
    [
      "consent for no provider",
      {
        ...allowed,
        conversation: {
          enabled: true,
          provider: { allowConversationContentTransmission: true },
        },
      },
      ["provider.consentedMode"],
    ],
    [
      "llm.mode off",
      { ...allowed, mode: "disabled" },
      ["llm.mode", "provider.consentedMode"],
    ],
  ])("M4-AC-013: with %s, names what is missing", (_, settings, missing) => {
    const decision = evaluateConversationProviderTransmission(
      RepoKnowledgeConfigSchema.parse({ llm: { mode: settings.mode } }),
      {
        config: parseConversationDistillationConfig({
          schemaVersion: 1,
          ...settings.conversation,
        }),
        present: settings.present,
        private: true,
      },
    );
    expect(decision).toEqual(
      missing.length === 0
        ? { allowed: true, mode: "anthropic", model: null }
        : { allowed: false, missing_settings: missing },
    );
  });

  it("M4-AC-013: no review content consent sends a conversation", async () => {
    await harness.configure({
      hostAssistedDistillation: {
        allowReviewContentTransmission: true,
        enabled: true,
        includeDiffHunk: true,
        maxCharactersPerJob: 30_000,
      },
      llm: { allowCloudTransmission: true, mode: "anthropic" },
      mergeClassifier: { allowCloudTransmission: true, mode: "jev" },
      repoPolicies: { "octo/app": { allowCloudTransmission: true } },
    });
    await harness.configureConversations({
      hostAssisted: {
        allowConversationContentTransmission: true,
        allowGlobalStore: true,
        enabled: true,
      },
      provider: {},
    });
    await harness.save(harness.draft(ASK), harness.draft(ASK));
    const report = await harness.distill({ groupPending: true });
    expect(report.provider).toEqual({
      missing_settings: [
        "provider.allowConversationContentTransmission",
        "provider.consentedMode",
      ],
      state: "disabled",
    });
    // The job is still created, as without a provider.
    expect(report.jobs).toMatchObject([{ action: "create" }]);
    expect(harness.sent).toEqual([]);
    expect(await harness.groupingRecords()).toEqual([]);
  });

  it("M4-AC-013: asks again after llm.mode changes, whatever the mode", async () => {
    await harness.save(harness.draft(ASK), harness.draft(ASK));
    await harness.configure({ llm: { mode: "xai" } });
    expect((await harness.distill()).provider).toEqual({
      missing_settings: ["provider.consentedMode"],
      state: "disabled",
    });
    expect(harness.sent).toEqual([]);
    await harness.configureConversations({
      provider: {
        allowConversationContentTransmission: true,
        consentedMode: "xai",
      },
    });
    expect(jobsOf(await harness.distill())).toMatchObject([
      { state: "completed" },
    ]);
    expect(harness.sent.map(({ mode }) => mode)).toEqual(["xai"]);
  });

  it("M4-AC-013: stops before the next request once the consent is withdrawn", async () => {
    await harness.save(
      harness.draft(ASK),
      harness.draft(ASK),
      harness.draft(ASK, { project: LIB }),
    );
    await harness.save(
      harness.draft("変数名は省略しないでください", { project: LIB }),
      harness.draft("変数名は省略しないでください", { project: LIB }),
    );
    harness.intercept = () =>
      harness.configureConversations({ provider: {} }).then(() => undefined);
    const report = await harness.distill();
    expect(harness.sent).toHaveLength(1);
    // Saving the answer already received sends nothing, so it is kept.
    expect(jobsOf(report)).toMatchObject([{ state: "completed" }]);
    expect(report.provider).toMatchObject({
      state: "stopped",
      stopped_by: {
        missing_settings: [
          "provider.allowConversationContentTransmission",
          "provider.consentedMode",
        ],
      },
    });
  });

  it.each([
    ["a ready job", () => [harness.draft(ASK), harness.draft(ASK)]],
    ["clusters to label", () => [harness.draft(ASK)]],
  ])(
    "M4-AC-013: sends %s without another wait for the data area",
    async (_, drafts) => {
      await harness.save(...drafts());
      const sent = Promise.withResolvers<undefined>();
      harness.intercept = () => {
        sent.resolve(undefined);
        return undefined;
      };
      holdLockOnceChosen(sent.promise);
      await harness.distill({ groupPending: true }, { lockTimeoutMs: 200 });
      expect(harness.sent).toHaveLength(1);
    },
  );

  it("without config.json, llm.mode is off", async () => {
    await rm(join(harness.root, "config.json"));
    expect((await harness.distill()).provider).toMatchObject({
      missing_settings: ["llm.mode", "provider.consentedMode"],
      state: "disabled",
    });
  });
});

describe("distillation by the provider", () => {
  it.each(["anthropic", "openai", "xai"])(
    "makes a proposed rule with %s",
    async (mode) => {
      await harness.configure({ llm: { mode, model: "model-1" } });
      await harness.configureConversations({
        provider: {
          allowConversationContentTransmission: true,
          consentedMode: mode,
        },
      });
      const ids = await harness.save(harness.draft(ASK), harness.draft(ASK));
      const report = await harness.distill();
      expect(jobsOf(report)).toEqual([
        {
          conflicts: 0,
          created_proposed: 1,
          job_id: report.jobs[0]!.job_id,
          merged_evidence: 0,
          revision_proposals: 0,
          state: "completed",
          store_id: "R_app",
        },
      ]);
      const { conversationJobs, knowledge } = await harness.domain("R_app");
      expect(conversationJobs).toMatchObject([{ state: "done" }]);
      expect(knowledge).toMatchObject([
        { rule: "Run the test suite before committing.", status: "proposed" },
      ]);
      const { absolutePath } = (await new RepositoryRegistry(
        harness.root,
      ).resolveById("R_app"))!;
      const document = await readFile(
        join(absolutePath, "knowledge", `${knowledge[0]!.id}.md`),
        "utf8",
      );
      expect(document).toContain(`provider: ${mode}`);
      expect(document).toContain("model: model-1");
      expect(harness.sent[0]!.request.model).toBe("model-1");
      expect(harness.sent[0]!.body.utterances.map(({ id }) => id)).toContain(
        ids.get(ASK),
      );
      // Nothing is left to do, so nothing is sent again.
      await harness.distill();
      expect(harness.sent).toHaveLength(1);
    },
  );

  it("asks for a merge decision when an existing rule may match", async () => {
    await harness.save(harness.draft(ASK), harness.draft(ASK));
    await harness.distill();
    const other = "コミットする際はテスト一式の成功を確認すること";
    await harness.save(harness.draft(other), harness.draft(other));
    harness.intercept = ({ body, kind }) =>
      kind !== "merge"
        ? undefined
        : JSON.stringify({
            decisions: body.candidates.map(({ candidate_id }) => ({
              candidate_id,
              relation: "same",
              severity_change: null,
              target_id: (
                body as unknown as {
                  possible_matches: {
                    possible_matches: { knowledge_id: string }[];
                  }[];
                }
              ).possible_matches[0]!.possible_matches[0]!.knowledge_id,
            })),
          });
    expect(jobsOf(await harness.distill())).toMatchObject([
      { created_proposed: 0, state: "completed" },
    ]);
    expect(harness.sent.map(({ kind }) => kind)).toEqual([
      "extract",
      "extract",
      "merge",
    ]);
    const { conversationEvidence, knowledge } = await harness.domain("R_app");
    expect(knowledge).toHaveLength(1);
    expect(conversationEvidence).toHaveLength(4);
  });

  it("keeps the candidates when only the merge fails, and finishes later", async () => {
    await harness.save(harness.draft(ASK), harness.draft(ASK));
    await harness.distill();
    const other = "コミットする際はテスト一式の成功を確認すること";
    await harness.save(harness.draft(other), harness.draft(other));
    harness.intercept = ({ kind }) =>
      kind === "merge" ? "not JSON" : undefined;
    expect(jobsOf(await harness.distill())).toMatchObject([
      { code: "PROVIDER_OUTPUT_INVALID", state: "failed" },
    ]);
    harness.intercept = () => undefined;
    harness.now += 1_000;
    expect(jobsOf(await harness.distill())).toMatchObject([
      { state: "completed" },
    ]);
    // The second extract was not repeated.
    expect(harness.sent.map(({ kind }) => kind)).toEqual([
      "extract",
      "extract",
      "merge",
      "merge",
    ]);
  });

  it("fails a job whose merge fails three times", async () => {
    await harness.save(harness.draft(ASK), harness.draft(ASK));
    await harness.distill();
    const other = "コミットする際はテスト一式の成功を確認すること";
    await harness.save(harness.draft(other), harness.draft(other));
    harness.intercept = ({ kind }) =>
      kind === "merge" ? "not JSON" : undefined;
    for (let run = 0; run < 5; run += 1) {
      await harness.distill();
      harness.now += 1_000;
    }
    expect(harness.requests("merge")).toHaveLength(3);
    expect(
      (await harness.domain("R_app")).conversationJobs.at(-1),
    ).toMatchObject({ last_error: "PROVIDER_OUTPUT_INVALID", state: "failed" });
  });

  it("records a skip, and an answer that is not the schema", async () => {
    await harness.save(harness.draft(ASK), harness.draft(ASK));
    harness.intercept = () =>
      JSON.stringify({ candidates: [], skip_reason: "one_off_request" });
    expect(jobsOf(await harness.distill())).toMatchObject([
      { reason: "one_off_request", state: "skipped" },
    ]);
    const other = "変数名は省略しないでください";
    await harness.save(harness.draft(other), harness.draft(other));
    harness.intercept = () => "not JSON";
    expect(jobsOf(await harness.distill())).toMatchObject([
      { code: "CONVERSATION_OUTPUT_INVALID", state: "failed" },
    ]);
  });

  it("goes on after an unusable answer and stops without a login", async () => {
    for (const project of [APP, LIB, SECRET]) {
      await harness.save(
        harness.draft(`${ASK} ${project.repo_id}`, { project }),
        harness.draft(`${ASK} ${project.repo_id}`, { project }),
      );
    }
    let failures = 0;
    harness.intercept = () => {
      failures += 1;
      throw providerError(
        failures === 1 ? "PROVIDER_RESPONSE_INVALID" : "AUTHENTICATION_MISSING",
      );
    };
    // The three texts are close enough to be one cluster of the global store.
    const report = await harness.distill();
    expect(report.provider).toMatchObject({ state: "completed" });
    harness.now += 1_000;
    const again = await harness.distill();
    expect(again.provider).toMatchObject({
      jobs: [{ code: "AUTHENTICATION_MISSING", state: "failed" }],
      state: "stopped",
      stopped_by: { code: "AUTHENTICATION_MISSING" },
    });
  });

  it("sends no rule of another store, whatever a host agent may receive", async () => {
    const rule = "Run the test suite before committing; global-marker.";
    const global = new GlobalStore(harness.root);
    await global.initialize();
    await new ModelPlaneKnowledgeService({
      repo: "octo/global",
      repoId: "rk:global",
      repository: global.store,
    }).addKnowledge({
      category: "test",
      detail: "Synthetic.",
      rule,
      scope: ["src/**"],
      severity: "should",
    });
    await harness.configureConversations({
      hostAssisted: {
        allowConversationContentTransmission: true,
        allowGlobalStore: true,
        enabled: true,
      },
    });
    await harness.save(harness.draft(ASK), harness.draft(ASK));
    expect(jobsOf(await harness.distill())).toMatchObject([
      { state: "completed", store_id: "R_app" },
    ]);
    expect(JSON.stringify(harness.sent)).not.toContain("global-marker");
  });

  it("does not retire a job while no provider can be used", async () => {
    await harness.save(harness.draft(ASK), harness.draft(ASK));
    harness.intercept = () => {
      throw providerError("AUTHENTICATION_MISSING");
    };
    for (let run = 0; run < 4; run += 1) {
      expect((await harness.distill()).provider).toMatchObject({
        state: "stopped",
      });
      harness.now += 1_000;
    }
    harness.intercept = () => undefined;
    expect(jobsOf(await harness.distill())).toMatchObject([
      { created_proposed: 1, state: "completed" },
    ]);
  });

  it("keeps extracted candidates while no provider can be used", async () => {
    await harness.save(harness.draft(ASK), harness.draft(ASK));
    await harness.distill();
    const other = "コミットする際はテスト一式の成功を確認すること";
    await harness.save(harness.draft(other), harness.draft(other));
    harness.intercept = ({ kind }) => {
      if (kind === "merge") throw providerError("AUTHENTICATION_MISSING");
      return undefined;
    };
    for (let run = 0; run < 4; run += 1) {
      await harness.distill();
      harness.now += 1_000;
    }
    harness.intercept = () => undefined;
    expect(jobsOf(await harness.distill())).toMatchObject([
      { state: "completed" },
    ]);
    // Only the merge was repeated.
    expect(harness.requests("extract")).toHaveLength(2);
  });

  it("retires a job whose own requests fail three times", async () => {
    await harness.save(harness.draft(ASK), harness.draft(ASK));
    harness.intercept = () => {
      throw providerError("PROVIDER_REQUEST_FAILED");
    };
    for (let run = 0; run < 5; run += 1) {
      await harness.distill();
      harness.now += 1_000;
    }
    expect(harness.requests("extract")).toHaveLength(3);
  });

  it.each(["extract", "merge"] as const)(
    "counts no missing login among the three failures of the %s",
    async (failing) => {
      await harness.save(harness.draft(ASK), harness.draft(ASK));
      await harness.distill();
      const other = "コミットする際はテスト一式の成功を確認すること";
      await harness.save(harness.draft(other), harness.draft(other));
      const requestsBefore = harness.requests(failing).length;
      let requests = 0;
      harness.intercept = ({ kind }) => {
        if (kind !== failing) return undefined;
        requests += 1;
        throw providerError(
          requests % 2 === 1
            ? "AUTHENTICATION_MISSING"
            : "PROVIDER_REQUEST_FAILED",
        );
      };
      for (let run = 0; run < 8; run += 1) {
        await harness.distill();
        harness.now += 1_000;
      }
      // Three requests failed on their own, each after one without a login.
      expect(harness.requests(failing)).toHaveLength(requestsBefore + 6);
      expect(
        (await harness.domain("R_app")).conversationJobs.at(-1),
      ).toMatchObject({
        attempts: 3,
        last_error: "PROVIDER_REQUEST_FAILED",
        state: "failed",
      });
    },
  );

  it("throws an error that is not the provider's, with the job given back", async () => {
    await harness.save(harness.draft(ASK), harness.draft(ASK));
    harness.intercept = () => {
      throw new TypeError("synthetic bug");
    };
    await expect(harness.distill()).rejects.toThrow("synthetic bug");
    expect((await harness.domain("R_app")).conversationJobs).toMatchObject([
      { last_error: "UNEXPECTED_ERROR", state: "failed" },
    ]);
  });

  it("leaves the sending to a run that is already at it", async () => {
    await harness.save(harness.draft(ASK), harness.draft(ASK));
    let second: unknown;
    harness.intercept = async () => {
      second = (await harness.distill()).provider;
    };
    expect(jobsOf(await harness.distill())).toMatchObject([
      { state: "completed" },
    ]);
    expect(second).toEqual({ state: "busy" });
    expect(harness.sent).toHaveLength(1);
  });

  it("--plan sends and writes nothing", async () => {
    await harness.save(harness.draft(ASK), harness.draft(ASK));
    await harness.save(harness.draft("変数名は省略しないでください"));
    const settings = join(harness.root, CONVERSATION_CONFIG_FILE_NAME);
    await chmod(settings, 0o644);
    const report = await harness.distill({ groupPending: true, plan: true });
    expect((await stat(settings)).mode & 0o777).toBe(0o644);
    expect(report.provider).toEqual({
      grouping: {
        failed_jobs: 0,
        labeled_clusters: 0,
        merged_clusters: 0,
        pending_labels: 0,
        trigger: "requested",
        unlabeled_clusters: 1,
      },
      mode: "anthropic",
      state: "planned",
    });
    expect(report.jobs).toMatchObject([{ action: "create", job_id: null }]);
    expect(harness.sent).toEqual([]);
    expect((await harness.domain("R_app")).conversationJobs).toEqual([]);
    expect(await harness.groupingRecords()).toEqual([]);
  });

  it.each([1, 20])(
    "reports the episodes --plan showed, with a limit of %i",
    async (limit) => {
      await harness.save(harness.draft(ASK), harness.draft(ASK));
      const planned = await harness.distill({ limit, plan: true });
      expect(planned.new_episodes).toBe(2);
      expect((await harness.distill({ limit })).new_episodes).toBe(2);
      expect((await harness.distill({ limit })).new_episodes).toBe(0);
    },
  );

  it("sends only the jobs of the chosen store", async () => {
    await harness.save(
      harness.draft(ASK),
      harness.draft(ASK),
      harness.draft("変数名は省略しないでください", { project: LIB }),
      harness.draft("変数名は省略しないでください", { project: LIB }),
    );
    const report = await harness.distill({
      repo: "octo/lib",
      scope: "repository",
    });
    expect(jobsOf(report)).toMatchObject([{ store_id: "R_lib" }]);
    expect(report.provider).toMatchObject({ grouping: null });
  });
});

describe("what a job sends", () => {
  it("M4-AC-035: sends the context by default and none once it is off", async () => {
    const context = "Committed the change without running the suite.";
    const drafts = () => [
      harness.draft(ASK, { assistant_context: context }),
      harness.draft(ASK, { assistant_context: context }),
    ];
    await harness.save(...drafts());
    await harness.distill();
    expect(harness.sent[0]!.request.input).toContain(context);

    await harness.configureConversations({
      assistantContext: { enabled: false, maxCharacters: 500 },
    });
    await harness.save(...drafts());
    await harness.distill();
    expect(harness.requests("extract")).toHaveLength(2);
    for (const { request } of harness.sent.slice(1)) {
      expect(request.input).not.toContain(context);
    }
  });

  it("M4-AC-035: cuts a stored context to a limit lowered since", async () => {
    const context = `Committed ${"[REDACTED]".repeat(2)} without the suite.`;
    await harness.save(
      harness.draft(ASK, { assistant_context: context }),
      harness.draft(ASK, { assistant_context: context }),
    );
    // Ends inside the second placeholder, which is left out as a whole.
    await harness.configureConversations({
      assistantContext: { enabled: true, maxCharacters: 25 },
    });
    await harness.distill();
    const { utterances } = harness.requests("extract")[0]!;
    expect(utterances).toMatchObject([
      { context: "Committed [REDACTED]" },
      { context: "Committed [REDACTED]" },
    ]);
    expect(await harness.admin().status()).toMatchObject({
      transmitted_characters: {
        provider: 2 * ([...ASK].length + "Committed [REDACTED]".length),
      },
    });
  });

  it("M4-AC-014: sends nothing chosen before a denial, and goes on without it", async () => {
    await harness.save(
      harness.draft(`${ASK} 0`, { project: SCRATCH }),
      harness.draft(`${ASK} 1`, { project: SCRATCH }),
      harness.draft(`${ASK} 2`, { project: SCRATCH }),
      harness.draft(`${ASK} 3`, { project: SECRET }),
    );
    let denied = false;
    const { prepare } = HostAssistedConversationService.prototype;
    vi.spyOn(
      HostAssistedConversationService.prototype,
      "prepare",
    ).mockImplementation(async function (
      this: HostAssistedConversationService,
      ...args
    ) {
      const prepared = await prepare.apply(this, args);
      if (
        !denied &&
        prepared.state === "prepared" &&
        prepared.jobs.length > 0
      ) {
        denied = true;
        await harness.configure({
          llm: { mode: "anthropic" },
          repoPolicies: { "octo/secret": { allowCloudTransmission: false } },
        });
      }
      return prepared;
    });
    expect(jobsOf(await harness.distill())).toMatchObject([
      { code: "CONVERSATION_CONTENT_WITHHELD", state: "failed" },
    ]);
    expect(harness.sent).toEqual([]);

    harness.now += 1_000;
    expect(jobsOf(await harness.distill())).toMatchObject([
      { state: "completed" },
    ]);
    expect(
      harness.requests("extract")[0]!.utterances.map(({ text }) => text),
    ).not.toContain(`${ASK} 3`);
  });

  it("M4-AC-014: asks for no merge of candidates whose evidence was denied since", async () => {
    await harness.save(harness.draft(ASK), harness.draft(ASK));
    await harness.distill();
    const other = "コミットする際はテスト一式の成功を確認すること";
    await harness.save(harness.draft(other), harness.draft(other));
    const { submit } = HostAssistedConversationService.prototype;
    vi.spyOn(
      HostAssistedConversationService.prototype,
      "submit",
    ).mockImplementationOnce(async function (
      this: HostAssistedConversationService,
      ...args
    ) {
      const extracted = await submit.apply(this, args);
      await harness.configure({
        llm: { mode: "anthropic" },
        repoPolicies: { "octo/app": { allowCloudTransmission: false } },
      });
      return extracted;
    });
    expect(jobsOf(await harness.distill())).toMatchObject([
      { code: "CONVERSATION_CONTENT_WITHHELD", state: "failed" },
    ]);
    expect(harness.requests("extract")).toHaveLength(2);
    expect(harness.requests("merge")).toEqual([]);
  });

  it("M4-AC-014, M4-AC-054: leaves out denied, unregistered and unresolved utterances", async () => {
    await harness.configure({
      llm: { mode: "anthropic" },
      repoPolicies: { "octo/secret": { allowCloudTransmission: false } },
    });
    await harness.save(
      harness.draft(`${ASK} 0`, { project: SCRATCH }),
      harness.draft(`${ASK} 1`, { project: SCRATCH }),
      harness.draft(`${ASK} 2`, { project: SCRATCH }),
      harness.draft(`${ASK} 3`, { project: SECRET }),
      harness.draft(`${ASK} 4`, { project: UNREGISTERED }),
      harness.draft(`${ASK} 5`, { project: UNRESOLVED }),
    );
    expect(jobsOf(await harness.distill())).toMatchObject([
      { state: "completed", store_id: "rk:global" },
    ]);
    const { utterances } = harness.requests("extract")[0]!;
    expect(utterances.map(({ text }) => text).sort()).toEqual([
      `${ASK} 0`,
      `${ASK} 1`,
      `${ASK} 2`,
    ]);
  });

  it("M4-AC-014: a denial after the job was made wins", async () => {
    await harness.configure({ llm: { mode: "disabled" } });
    await harness.save(harness.draft(ASK), harness.draft(ASK));
    await harness.distill();
    await harness.configure({
      llm: { mode: "anthropic" },
      repoPolicies: { "octo/app": { allowCloudTransmission: false } },
    });
    expect(jobsOf(await harness.distill())).toMatchObject([
      { reason: "transmission_denied_by_policy", state: "blocked" },
    ]);
    expect(harness.sent).toEqual([]);
  });

  it("M4-AC-042: keeps a job within its characters and a run within its jobs", async () => {
    const long = (index: number) =>
      `${ASK}${"あ".repeat(1_900)}${String(index)}`;
    await harness.save(
      ...Array.from({ length: 16 }, (_, index) => harness.draft(long(index))),
    );
    await harness.distill();
    const characters = harness
      .requests("extract")[0]!
      .utterances.reduce(
        (sum, { context, text }) =>
          sum + [...text].length + [...(context ?? "")].length,
        0,
      );
    expect(characters).toBeGreaterThan(15_000);
    expect(characters).toBeLessThanOrEqual(PROVIDER_MAX_CHARACTERS);
    // The total of `conversations status` is what was sent.
    expect(await harness.admin().status()).toMatchObject({
      transmitted_characters: { host_assisted: 0, provider: characters },
    });
  });

  it("M4-AC-042: sends at most --limit jobs, 20 by default", async () => {
    await harness.configure({ llm: { mode: "disabled" } });
    const words = "abcdefghijklmnopqrstuvwxyz";
    const drafts = Array.from({ length: 25 }, (_, index) =>
      [0, 1].map(() =>
        harness.draft(words[index]!.repeat(3).padEnd(9, words[index])),
      ),
    ).flat();
    await harness.save(...drafts);
    await harness.distill();
    await harness.distill();
    await harness.configure();
    const first = await harness.distill({ limit: 3 });
    expect(jobsOf(first)).toHaveLength(3);
    expect(harness.requests("extract")).toHaveLength(3);
    await harness.distill();
    expect(harness.requests("extract")).toHaveLength(23);
    await harness.distill();
    expect(harness.requests("extract")).toHaveLength(25);
  });

  it("does not send a job the sensitive content check refuses", async () => {
    const secret = "tester@example.com";
    await harness.save(harness.draft(ASK), harness.draft(ASK));
    harness.intercept = ({ body }) =>
      JSON.stringify({
        candidates: [
          candidate(
            body.utterances.map(({ id }) => id),
            { rule: `Mail ${secret} before committing.` },
          ),
        ],
        skip_reason: null,
      });
    expect(jobsOf(await harness.distill())).toMatchObject([
      { code: "CONVERSATION_OUTPUT_INVALID", state: "failed" },
    ]);
    expect(harness.sent).toHaveLength(1);
  });
});
