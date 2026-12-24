import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type CanonicalCommitPoint,
  CanonicalTransactionStore,
} from "../src/canonical-transaction-store.js";
import { ConversationAdminService } from "../src/conversation-admin-service.js";
import {
  CONVERSATION_CONFIG_FILE_NAME,
  type ConversationDistillationConfig,
  parseConversationDistillationConfig,
} from "../src/conversation-config.js";
import {
  ConversationJobCoordinator,
  type DistillConversationsRequest,
  storageRootJobStores,
} from "../src/conversation-job-coordinator.js";
import {
  type ConversationDistillJobEventType,
  createConversationDistillJobEventRecord,
} from "../src/conversation-job-state.js";
import {
  ConversationStore,
  type UtteranceDraft,
} from "../src/conversation-store.js";
import { reduceDomainRecords } from "../src/domain-projection.js";
import { GLOBAL_STORE_ID } from "../src/global-always-return.js";
import { openStore } from "../src/global-store.js";
import { RepositoryRegistry } from "../src/repository-registry.js";
import { captureCanonicalStateReadOnly } from "../src/sqlite-projection.js";

const NOW = new Date("2026-11-20T00:00:00.000Z");
const ASK = "テストを必ず先に書いてから実装してください";
const APP = {
  kind: "repository" as const,
  name_with_owner: "octo/app",
  raw_path: "/home/tester/work/app",
  repo_id: "R_app",
};
const LIB = {
  kind: "repository" as const,
  name_with_owner: "octo/lib",
  raw_path: "/home/tester/work/lib",
  repo_id: "R_lib",
};
const SCRATCH = {
  kind: "no_repository" as const,
  name_with_owner: null,
  raw_path: "/home/tester/scratch",
  repo_id: null,
};

let root: string;
let counter = 0;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "rk-conv-jobs-"));
});

afterEach(async () => {
  await rm(root, { force: true, recursive: true });
});

function config(overrides: Record<string, unknown> = {}) {
  return parseConversationDistillationConfig({
    enabled: true,
    schemaVersion: 1,
    ...overrides,
  });
}

function draft(overrides: Partial<UtteranceDraft> = {}): UtteranceDraft {
  counter += 1;
  return {
    assistant_context: null,
    detector_version: "detector-v1",
    flags: [],
    human_confidence: "high",
    human_reasons: [],
    project: APP,
    session_id: `session-${String(counter)}`,
    session_kind: "real",
    signals: ["correction_keyword"],
    source: "claude-code",
    source_message_id: `message-${String(counter)}`,
    source_origin: "transcript",
    text: ASK,
    timestamp: "2026-11-19T00:00:00.000Z",
    ...overrides,
  };
}

async function register(...projects: (typeof APP)[]) {
  const registry = new RepositoryRegistry(root);
  for (const project of projects) {
    const repository = await registry.register({
      currentName: project.name_with_owner,
      repoId: project.repo_id,
    });
    await mkdir(join(repository.absolutePath, "events"), { recursive: true });
    await mkdir(join(repository.absolutePath, "knowledge"), {
      recursive: true,
    });
  }
  return registry;
}

function setup(options: { readonly now?: () => Date } = {}) {
  const registry = new RepositoryRegistry(root);
  const stores = storageRootJobStores(root, () => registry.listRepositories());
  const coordinator = new ConversationJobCoordinator(stores, {
    now: options.now ?? (() => NOW),
  });
  const conversations = new ConversationStore(root, {
    clock: () => NOW,
    // The same follow-up the admin service wires in.
    followUp: coordinator,
  });
  const distill = (request: Partial<DistillConversationsRequest> = {}) =>
    coordinator.distill(conversations, {
      config: config(),
      isDenied: () => false,
      isExcluded: () => false,
      limit: 20,
      plan: false,
      scope: "all",
      ...request,
    });
  return { conversations, coordinator, distill, registry, stores };
}

async function save(
  drafts: UtteranceDraft[],
  conversationConfig: ConversationDistillationConfig = config(),
) {
  await new ConversationStore(root, { clock: () => NOW }).saveUtterances(
    drafts,
    conversationConfig,
  );
}

async function jobsIn(storeRoot: string) {
  const capture = await captureCanonicalStateReadOnly(storeRoot);
  return reduceDomainRecords(capture.records.map((entry) => entry.record))
    .conversationJobs;
}

async function repositoryRoot(repoId: string) {
  return (await new RepositoryRegistry(root).resolveById(repoId))!.absolutePath;
}

describe("conversation job creation", () => {
  it("creates a repository job from synthetic logs without calling a model", async () => {
    await register(APP);
    await save([draft(), draft()]);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { distill } = setup();

    const report = await distill();

    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
    expect(report).toMatchObject({
      clusters: 1,
      deferred: 0,
      new_episodes: 2,
      plan: false,
    });
    expect(report.jobs).toEqual([
      expect.objectContaining({
        action: "create",
        members: 2,
        reason: "first",
        store_id: "R_app",
      }),
    ]);
    const [job] = await jobsIn(await repositoryRoot("R_app"));
    expect(job).toMatchObject({
      job_id: report.jobs[0]!.job_id,
      state: "pending",
      store_id: "R_app",
    });
    expect(job!.session_keys).toHaveLength(2);
    // Canonical holds HMACs and IDs only, never text or raw session IDs.
    const events = await readFile(
      join(
        await repositoryRoot("R_app"),
        "events/conversation_distillation.jsonl",
      ),
      "utf8",
    );
    expect(events).not.toContain(ASK);
    expect(events).not.toContain("session-");
    expect(events).not.toContain("/home/tester");
  });

  it("is idempotent and keeps existing clusters", async () => {
    await register(APP);
    await save([draft(), draft()]);
    const { distill, conversations } = setup();
    const first = await distill();
    const episodes = await conversations.readEpisodes();
    const second = await distill();
    expect(second).toMatchObject({
      held: { in_progress: 1 },
      jobs: [],
      new_episodes: 0,
    });
    expect(await conversations.readEpisodes()).toEqual(episodes);
    expect(await jobsIn(await repositoryRoot("R_app"))).toHaveLength(1);
    expect(first.jobs).toHaveLength(1);
  });

  it("M4-AC-009: makes no job below the threshold, and writes no store", async () => {
    await register(APP);
    await save([draft()]);
    const report = await setup().distill();
    expect(report).toMatchObject({ held: { below_threshold: 1 }, jobs: [] });
    expect(await jobsIn(await repositoryRoot("R_app"))).toEqual([]);
    await expect(stat(join(root, "global"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("M4-AC-010: creates a job for a two-project cluster in the global store", async () => {
    await register(APP);
    await save([
      draft(),
      draft({ project: SCRATCH }),
      draft({ project: SCRATCH }),
    ]);
    const report = await setup().distill();
    expect(report.jobs).toEqual([
      expect.objectContaining({ store_id: GLOBAL_STORE_ID }),
    ]);
    const [job] = await jobsIn(join(root, "global"));
    expect(job).toMatchObject({ state: "pending", store_id: GLOBAL_STORE_ID });
    expect(job!.project_keys).toHaveLength(2);
    expect(await jobsIn(await repositoryRoot("R_app"))).toEqual([]);
  });

  it("writes nothing with --plan", async () => {
    await register(APP);
    await save([draft(), draft()]);
    const { distill, conversations } = setup();
    const report = await distill({ plan: true });
    expect(report.jobs).toEqual([
      expect.objectContaining({ action: "create", job_id: null }),
    ]);
    expect(await conversations.readEpisodes()).toEqual([]);
    expect(await jobsIn(await repositoryRoot("R_app"))).toEqual([]);
  });

  it("honors the limit, the store scope, and --repo", async () => {
    await register(APP, LIB);
    await save([
      draft(),
      draft(),
      draft({ project: LIB, text: "コミットメッセージは英語で書くこと" }),
      draft({ project: LIB, text: "コミットメッセージは英語で書くこと" }),
    ]);
    const { distill } = setup();
    expect(await distill({ limit: 1, plan: true })).toMatchObject({
      deferred: 1,
      jobs: [expect.anything()],
    });
    expect((await distill({ plan: true, scope: "global" })).jobs).toEqual([]);
    const lib = await distill({ repoId: "R_lib", scope: "repository" });
    expect(lib.jobs.map((job) => job.store_id)).toEqual(["R_lib"]);
    expect(lib.deferred).toBe(1);
  });

  it("keeps a cluster's job when the cluster is merged into another", async () => {
    await register(APP);
    await save([draft(), draft()]);
    const { conversations, distill } = setup();
    const [job] = (await distill()).jobs;
    await save([draft({ text: "コミットメッセージは英語で短く書いて" })]);
    expect(await distill()).toMatchObject({ clusters: 2, jobs: [] });

    const other = (await conversations.readEpisodes()).find(
      (record) => record.cluster_id !== job!.cluster_id,
    )!;
    await conversations.withJobPlanningLock((area) =>
      area.appendEpisodes([
        {
          cluster_id: other.cluster_id,
          job_id: `job_${"0".repeat(26)}`,
          label_id: `lbl_${"0".repeat(32)}`,
          merged_cluster_ids: [job!.cluster_id],
          type: "cluster_merged",
        },
      ]),
    );

    // Its unfinished job stands for the merged cluster: no second one.
    const after = await distill();
    expect(after).toMatchObject({ clusters: 1, jobs: [] });
    expect(Object.values(after.held)).toEqual([1]);
    expect(await jobsIn(await repositoryRoot("R_app"))).toHaveLength(1);
  });

  it("leaves out a repository repoPolicies refuses", async () => {
    await register(APP);
    await save([draft(), draft()]);
    const report = await setup().distill({
      isDenied: (repoId) => repoId === "R_app",
    });
    expect(report).toMatchObject({
      excluded: { repository_policy_denied: 2 },
      held: { no_members: 1 },
      jobs: [],
    });
  });

  it("refuses to plan, even with --plan, while a purge is unfinished", async () => {
    await register(APP);
    await save([draft(), draft()]);
    const { distill } = setup();
    const crashing = new ConversationStore(root, {
      checkpoint: (name) => {
        if (name === "purge:compacted") throw new Error("stop");
      },
      clock: () => NOW,
    });
    await expect(crashing.purge({ source: "codex" })).resolves.toBeDefined();
    await save([draft({ session_id: "doomed" })]);
    await expect(crashing.purge({ session_id: "doomed" })).rejects.toThrow(
      "stop",
    );
    await expect(distill()).rejects.toThrow("CONVERSATION_PURGE_PENDING");
    await expect(distill({ plan: true })).rejects.toThrow(
      "CONVERSATION_PURGE_PENDING",
    );
  });
});

describe("a data area without its key", () => {
  it("refuses to plan stored utterances once local.key is gone", async () => {
    await register(APP);
    const { distill } = setup();
    // A store nothing was ever saved to plans nothing.
    expect(await distill({ plan: true })).toMatchObject({ jobs: [] });
    expect(await distill()).toMatchObject({ jobs: [] });

    await save([draft(), draft()]);
    await rm(join(root, "conversations", "local.key"));

    await expect(distill()).rejects.toThrow("CONVERSATION_KEY_MISSING");
    await expect(distill({ plan: true })).rejects.toThrow(
      "CONVERSATION_KEY_MISSING",
    );
  });
});

describe("ending jobs whose inputs are removed", () => {
  it("M4-AC-022: purge stage 5 fails an unfinished job with a purged member", async () => {
    await register(APP);
    await save([
      draft({ session_id: "keep" }),
      draft({ session_id: "doomed" }),
    ]);
    const { distill, conversations } = setup();
    await distill();

    const result = await conversations.purge({ session_id: "doomed" });

    expect(result.removed_utterances).toBe(1);
    const [job] = await jobsIn(await repositoryRoot("R_app"));
    expect(job).toMatchObject({
      last_error: "utterances_purged",
      state: "failed",
    });
    // A rerun of the stage changes nothing: the job is already failed.
    await conversations.purge(null);
    expect(await jobsIn(await repositoryRoot("R_app"))).toEqual([job]);
  });

  it("purges and resets the key past a broken rule in a store with no jobs", async () => {
    await register(APP, LIB);
    await save([
      draft({ session_id: "keep" }),
      draft({ session_id: "doomed" }),
    ]);
    const { distill, conversations } = setup();
    await distill();
    await writeFile(
      join(await repositoryRoot(LIB.repo_id!), "knowledge", "broken.md"),
      "not a rule\n",
    );

    await expect(
      conversations.purge({ session_id: "doomed" }),
    ).resolves.toMatchObject({ removed_utterances: 1 });
    await expect(conversations.resetKey()).resolves.toBeDefined();
    expect(await jobsIn(await repositoryRoot("R_app"))).toEqual([
      expect.objectContaining({ last_error: "utterances_purged" }),
    ]);
  });

  it("fails the jobs of a name purge that an ingest project update finishes", async () => {
    await register(APP);
    await save([draft(), draft()]);
    const { conversations, distill } = setup();
    await distill();
    let armed = true;
    await expect(
      new ConversationStore(root, {
        checkpoint: (name) => {
          if (armed && name === "purge:compacted") {
            armed = false;
            throw new Error("stopped");
          }
        },
        clock: () => NOW,
      }).purge({ name_with_owner: APP.name_with_owner }),
    ).rejects.toThrow("stopped");
    // Ingest re-resolving a project finishes the purge (any update will
    // do), through the same follow-up as conversations purge.
    await conversations.withIngestLock((session) =>
      session.updateProjects(
        new Map([
          [
            "unmatched",
            {
              from: { kind: "unregistered", name_with_owner: "octo/other" },
              kind: "repository",
              name_with_owner: "octo/other",
              repo_id: "R_other",
            },
          ],
        ]),
        [],
      ),
    );

    expect(await jobsIn(await repositoryRoot("R_app"))).toEqual([
      expect.objectContaining({
        last_error: "utterances_purged",
        state: "failed",
      }),
    ]);
  });

  describe("a job write that was interrupted", () => {
    /** Undoes the job's append and replays it through a crashing writer. */
    async function interrupt(point: CanonicalCommitPoint, cut = 0) {
      const storeRoot = await repositoryRoot("R_app");
      const log = join(storeRoot, "events", "conversation_distillation.jsonl");
      const lines = (await readFile(log, "utf8")).split("\n").filter(Boolean);
      const records = lines.map((line) => JSON.parse(line));
      await writeFile(log, "");
      await rm(join(storeRoot, "index.sqlite"), { force: true });
      await expect(
        new CanonicalTransactionStore(storeRoot, {
          faultInjector(at) {
            if (at === point) throw new Error("stopped");
          },
        }).commit({
          appendRecords: records.map((record) => ({
            record,
            targetPath: "events/conversation_distillation.jsonl",
          })),
          createdAt: records[0].recorded_at,
          fileWrites: [],
          transactionId: records[0].transaction_id,
        }),
      ).rejects.toThrow("stopped");
      if (cut > 0) {
        const bytes = await readFile(log);
        await writeFile(log, bytes.subarray(0, bytes.length - cut));
      }
      return storeRoot;
    }

    it.each<[string, CanonicalCommitPoint, number]>([
      ["before its append", "after_prepared", 0],
      ["in the middle of its append", "after_append_write", 1],
    ])(
      "is recovered and failed by purge when stopped %s",
      async (_n, point, cut) => {
        await register(APP);
        await save([
          draft({ session_id: "keep" }),
          draft({ session_id: "doomed" }),
        ]);
        const { conversations, distill } = setup();
        await distill();
        const storeRoot = await interrupt(point, cut);

        await conversations.purge({ session_id: "doomed" });

        expect(await jobsIn(storeRoot)).toEqual([
          expect.objectContaining({
            last_error: "utterances_purged",
            state: "failed",
          }),
        ]);
      },
    );

    it("is completed without parsing knowledge where nothing is failed", async () => {
      await register(APP);
      await save([draft(), draft()]);
      await save([
        draft({ project: SCRATCH, session_id: "lonely", text: "zzz qqq xxx" }),
      ]);
      const { conversations, distill } = setup();
      await distill();
      const storeRoot = await interrupt("after_prepared");
      await writeFile(
        join(storeRoot, "knowledge", "broken.md"),
        "not a rule\n",
      );

      await expect(
        conversations.purge({ session_id: "lonely" }),
      ).resolves.toMatchObject({ removed_utterances: 1 });
      // The job the transaction held was appended; the rule is fixed later.
      await rm(join(storeRoot, "knowledge", "broken.md"));
      expect(await jobsIn(storeRoot)).toEqual([
        expect.objectContaining({ state: "pending" }),
      ]);
    });

    it("is recovered before distill-conversations plans", async () => {
      await register(APP);
      await save([draft(), draft()]);
      const { distill } = setup();
      await distill();
      const storeRoot = await interrupt("after_append_write", 1);

      await expect(distill()).resolves.toMatchObject({
        held: { in_progress: 1 },
        jobs: [],
      });
      expect(await jobsIn(storeRoot)).toHaveLength(1);
    });
  });

  it("M4-AC-055: recreates the job when what is left still meets the threshold", async () => {
    await register(APP);
    await save([
      draft({ session_id: "a" }),
      draft({ session_id: "b" }),
      draft({ session_id: "doomed" }),
    ]);
    const { distill, conversations } = setup();
    const first = await distill();
    await conversations.purge({ session_id: "doomed" });
    const again = await distill();
    expect(again.jobs).toEqual([
      expect.objectContaining({
        action: "create",
        cluster_id: first.jobs[0]!.cluster_id,
        members: 2,
        reason: "unfinished_end",
      }),
    ]);
  });

  it("M4-AC-051: fails a job whose member expired before a later purge matched it", async () => {
    await register(APP);
    await save([
      draft({ session_id: "keep", timestamp: "2026-11-19T00:00:00.000Z" }),
      draft({ session_id: "old", timestamp: "2026-10-01T00:00:00.000Z" }),
    ]);
    const { distill, conversations } = setup();
    await distill();
    const expired = await conversations.applyRetention(
      config({ retentionDays: 30 }),
    );
    expect(expired.expired).toBe(1);
    // Expiry alone is not deletion: the job is untouched.
    expect((await jobsIn(await repositoryRoot("R_app")))[0]!.state).toBe(
      "pending",
    );
    await conversations.purge({ session_id: "old" });
    expect((await jobsIn(await repositoryRoot("R_app")))[0]).toMatchObject({
      last_error: "utterances_purged",
      state: "failed",
    });
  });

  it("keeps the members left after expiry in their episode and cluster", async () => {
    await register(APP);
    // One episode across the retention cutoff (NOW - 30 days), and two
    // more sessions so the cluster meets the threshold without it.
    await save([
      draft({ session_id: "a", timestamp: "2026-10-20T23:58:00.000Z" }),
      draft({ session_id: "a", timestamp: "2026-10-21T00:03:00.000Z" }),
      draft({ session_id: "b" }),
      draft({ session_id: "c" }),
    ]);
    const { distill, conversations } = setup();
    const first = await distill();
    expect(first.jobs).toHaveLength(1);

    const retention = await conversations.applyRetention(
      config({ retentionDays: 30 }),
    );
    expect(retention).toMatchObject({ expired: 1, removed_episodes: 0 });

    await expect(distill({ plan: true })).resolves.toMatchObject({
      clusters: 1,
      held: { in_progress: 1 },
      jobs: [],
      new_episodes: 0,
    });
  });

  it("reset-key stage 3 fails every unfinished job of the old key", async () => {
    await register(APP);
    await save([draft(), draft(), draft({ project: SCRATCH })]);
    await save([draft({ project: SCRATCH }), draft({ project: SCRATCH })]);
    // A cluster of the repository alone, so both stores hold a job.
    const text = "コミット前に必ず lint を通してください";
    await save([draft({ text }), draft({ text })]);
    const { distill, conversations } = setup();
    await distill();
    const stores = [await repositoryRoot("R_app"), join(root, "global")];
    const before = new Map<string, string>();
    for (const storeRoot of stores) {
      const jobs = await jobsIn(storeRoot);
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({ state: "pending" });
      before.set(storeRoot, jobs[0]!.job_id);
    }

    await conversations.resetKey();

    for (const storeRoot of stores) {
      expect(await jobsIn(storeRoot)).toEqual([
        expect.objectContaining({
          job_id: before.get(storeRoot),
          last_error: "key_reset",
          state: "failed",
        }),
      ]);
    }
  });

  it("M4-AC-058: retries a failed job with the same key in place", async () => {
    await register(APP);
    await save([draft(), draft()]);
    const { distill } = setup();
    const first = await distill();
    const storeRoot = await repositoryRoot("R_app");
    // A worker fails the job (PR4b's path): a lease, then a model failure
    // with no retry time.
    const jobId = first.jobs[0]!.job_id!;
    const store = openStore({
      absolutePath: storeRoot,
      kind: "repository",
      repoId: "R_app",
    });
    const transactionId = "txn_01ARZ3NDEKTSV4RRFFQ69G5FZZ";
    let n = 0;
    const record = (type: string, payload: unknown, at: string) => {
      n += 1;
      return createConversationDistillJobEventRecord({
        eventId: `evt_01ARZ3NDEKTSV4RRFFQ69G5F${String(n).padStart(2, "0")}`,
        payload,
        recordedAt: at,
        transactionId,
        type: type as ConversationDistillJobEventType,
      });
    };
    await store.runLockedMutation(() => ({
      transaction: {
        appendRecords: [
          record(
            "ConversationDistillJobLeased",
            {
              job_id: jobId,
              lease_expires_at: "2026-11-20T01:00:00.000Z",
              lease_generation: 1,
              lease_token_hash: `sha256:${"b".repeat(64)}`,
            },
            "2026-11-20T00:00:01.000Z",
          ),
          record(
            "ConversationDistillJobFailed",
            {
              failure_kind: "model",
              job_id: jobId,
              last_error: "model unavailable",
              lease_generation: 1,
              next_retry_at: null,
            },
            "2026-11-20T00:00:02.000Z",
          ),
        ].map((entry) => ({
          record: entry,
          targetPath: "events/conversation_distillation.jsonl",
        })),
        createdAt: "2026-11-20T00:00:02.000Z",
        fileWrites: [],
        transactionId,
      },
      value: undefined,
    }));

    const again = await distill();

    expect(again.jobs).toEqual([
      expect.objectContaining({
        action: "retry",
        job_id: jobId,
        reason: "unfinished_end",
      }),
    ]);
    const jobs = await jobsIn(storeRoot);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ job_id: jobId, state: "pending" });
  });
});

describe("ConversationAdminService distill and job counts", () => {
  async function service(settings: Record<string, unknown> | null) {
    if (settings !== null) {
      await writeFile(
        join(root, CONVERSATION_CONFIG_FILE_NAME),
        JSON.stringify(settings),
        { mode: 0o600 },
      );
    }
    const registry = new RepositoryRegistry(root);
    return new ConversationAdminService(root, {
      clock: () => NOW,
      repositories: () => registry.listRepositories(),
    });
  }

  it("reports disabled without a config file or when it is off", async () => {
    const request = { limit: 20, plan: false, scope: "all" } as const;
    await expect((await service(null)).distill(request)).resolves.toEqual({
      missing_settings: ["conversation-distillation.json", "enabled"],
      state: "disabled",
    });
    await expect(
      (await service({ enabled: false, schemaVersion: 1 })).distill(request),
    ).resolves.toEqual({ missing_settings: ["enabled"], state: "disabled" });
  });

  it("creates jobs by --repo name or alias and counts them in status", async () => {
    await register(APP, LIB);
    await save([
      draft(),
      draft(),
      draft({ project: LIB, text: "コミット前に必ず lint を通してください" }),
      draft({ project: LIB, text: "コミット前に必ず lint を通してください" }),
    ]);
    const admin = await service({ enabled: true, schemaVersion: 1 });
    expect((await admin.status()).jobs).toEqual({
      awaiting_finalize: 0,
      done: 0,
      failed: 0,
      pending: 0,
      processing: 0,
      skipped: 0,
    });

    const report = await admin.distill({
      limit: 20,
      plan: false,
      repo: "OCTO/LIB",
      scope: "repository",
    });

    expect(report).toMatchObject({ state: "completed" });
    expect(
      report.state === "completed" && report.jobs.map((job) => job.store_id),
    ).toEqual(["R_lib"]);
    expect((await admin.status()).jobs).toMatchObject({ pending: 1 });
    await expect(
      admin.distill({
        limit: 20,
        plan: false,
        repo: "octo/unknown",
        scope: "repository",
      }),
    ).rejects.toMatchObject({ code: "CLI_ARGUMENT_INVALID" });
  });

  it("names the store whose jobs cannot be read in status", async () => {
    const registry = await register(LIB);
    await save([
      draft({ project: LIB, text: "コミット前に必ず lint を通してください" }),
      draft({ project: LIB, text: "コミット前に必ず lint を通してください" }),
    ]);
    const admin = await service({ enabled: true, schemaVersion: 1 });
    await admin.distill({ limit: 20, plan: false, scope: "all" });
    const [repository] = await registry.listRepositories();
    const events = join(repository!.absolutePath, "events");
    await appendFile(
      join(events, "conversation_distillation.jsonl"),
      "{not json\n",
    );

    const status = await admin.status();

    expect(status.jobs).toBeNull();
    expect(status.jobs_error).toEqual({
      code: "CANONICAL_LOG_CORRUPT",
      store_id: LIB.repo_id,
    });
    expect(status).toHaveProperty("utterances");
  });

  it("keeps the rest of status when the registry cannot be read", async () => {
    await register(LIB);
    await save([draft({ project: LIB })]);
    const admin = await service({ enabled: true, schemaVersion: 1 });
    await writeFile(join(root, "repositories.json"), "{not json");

    const status = await admin.status();

    expect(status.jobs).toBeNull();
    expect(status.jobs_error).toMatchObject({ store_id: null });
    expect(status).toHaveProperty("utterances");
  });

  it("refuses a --repo name two registered repositories answer to", async () => {
    await register(APP);
    await new RepositoryRegistry(root).register({
      aliases: ["octo/app"],
      currentName: "octo/renamed",
      repoId: "R_other",
    });
    const admin = await service({ enabled: true, schemaVersion: 1 });
    await expect(
      admin.distill({
        limit: 20,
        plan: true,
        repo: "octo/app",
        scope: "repository",
      }),
    ).rejects.toThrow(/more than one registered repository/u);
  });

  describe("resolves policy and exclusion names through the registry", () => {
    async function renamedApp() {
      await register(APP);
      // Stored as octo/app; the repository is now octo/app-v2.
      await save([draft(), draft()]);
      await new RepositoryRegistry(root).register({
        aliases: ["octo/app"],
        currentName: "octo/app-v2",
        repoId: "R_app",
      });
    }

    async function planWith(settings: {
      readonly denied?: readonly string[];
      readonly excludeProjects?: readonly string[];
    }) {
      await writeFile(
        join(root, "config.json"),
        JSON.stringify({
          repoPolicies: Object.fromEntries(
            (settings.denied ?? []).map((name) => [
              name,
              { allowCloudTransmission: false },
            ]),
          ),
        }),
      );
      const admin = await service({
        enabled: true,
        excludeProjects: settings.excludeProjects ?? [],
        schemaVersion: 1,
      });
      return admin.distill({ limit: 20, plan: true, scope: "all" });
    }

    it.each([["octo/app-v2"], ["OCTO/APP"]])(
      "denies a renamed repository by %s",
      async (name) => {
        await renamedApp();
        await expect(planWith({ denied: [name] })).resolves.toMatchObject({
          excluded: { repository_policy_denied: 2 },
          jobs: [],
        });
      },
    );

    it("excludes a renamed repository by its new name", async () => {
      await renamedApp();
      await expect(
        planWith({ excludeProjects: ["octo/app-v2"] }),
      ).resolves.toMatchObject({ excluded: { excluded_project: 2 }, jobs: [] });
    });

    it("denies every repository an ambiguous name answers to", async () => {
      await register(APP, LIB);
      await save([
        draft(),
        draft(),
        draft({ project: LIB, text: "コミット前に必ず lint を通してください" }),
        draft({ project: LIB, text: "コミット前に必ず lint を通してください" }),
      ]);
      await new RepositoryRegistry(root).register({
        aliases: ["octo/shared"],
        currentName: "octo/lib",
        repoId: "R_lib",
      });
      await new RepositoryRegistry(root).register({
        aliases: ["octo/shared"],
        currentName: "octo/app",
        repoId: "R_app",
      });
      await expect(
        planWith({ denied: ["octo/shared"] }),
      ).resolves.toMatchObject({
        excluded: { repository_policy_denied: 4 },
        jobs: [],
      });
    });

    it("plans the renamed repository when nothing names it", async () => {
      await renamedApp();
      const report = await planWith({ denied: ["octo/other"] });
      expect(
        report.state === "completed" && report.jobs.map((job) => job.store_id),
      ).toEqual(["R_app"]);
    });
  });

  it("takes refused repositories from config.json repoPolicies", async () => {
    await register(APP);
    await save([draft(), draft()]);
    await writeFile(
      join(root, "config.json"),
      JSON.stringify({
        repoPolicies: { "Octo/App": { allowCloudTransmission: false } },
      }),
    );
    const admin = await service({ enabled: true, schemaVersion: 1 });
    const report = await admin.distill({
      limit: 20,
      plan: true,
      scope: "all",
    });
    expect(report).toMatchObject({ jobs: [], state: "completed" });
  });

  it("is unavailable without the registry", async () => {
    await expect(
      new ConversationAdminService(root).distill({
        limit: 20,
        plan: true,
        scope: "all",
      }),
    ).rejects.toMatchObject({ code: "CLI_COMMAND_UNAVAILABLE" });
  });
});
