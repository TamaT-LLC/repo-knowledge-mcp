import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CONVERSATION_OUTPUT_SCHEMA_DIGEST,
  CONVERSATION_PROMPT_DIGEST,
} from "../src/conversation-distillation-prompt.js";
import {
  MAX_REMOTE_STORES,
  readRemoteKnowledge,
  selectRemoteStores,
} from "../src/conversation-cross-store.js";
import {
  CONVERSATION_EVIDENCE_EVENTS_FILE,
  type ConversationCrossStoreRelation,
  ConversationMergeDecisionSchema,
} from "../src/conversation-evidence.js";
import {
  CONVERSATION_MERGE_PROMPT_VERSION,
  CONVERSATION_MERGE_SYSTEM_PROMPT,
} from "../src/conversation-merge-classifier.js";
import type { UtteranceRecord } from "../src/conversation-records.js";
import { sha256Jcs } from "../src/canonical.js";
import { CanonicalTransactionStore } from "../src/canonical-transaction-store.js";
import { runDefaultRepoKnowledgeCli } from "../src/cli-runtime.js";
import type { ProjectedKnowledge } from "../src/domain-projection.js";
import type { GlobalStore } from "../src/global-store.js";
import type { ConversationExtractJob } from "../src/host-assisted-conversation-service.js";
import { createDomainId } from "../src/ids.js";
import {
  KnowledgeReadService,
  type KnowledgeReadRepository,
} from "../src/knowledge-read-service.js";
import { captureCanonicalStateReadOnly } from "../src/sqlite-projection.js";

import {
  APP,
  CONVERSATION_CONFIG,
  type ConversationDistillationHarness,
  createConversationDistillationHarness,
  distillationOutput,
  GLOBAL,
  type HostAssistedMaterial,
  LIB,
} from "./support/conversation-distillation-harness.js";
import {
  callTool,
  connectClient,
  toolStructuredContent,
  toolText,
} from "./support/mcp-test-client.js";

const locks = vi.hoisted(() => ({
  held: [] as string[],
  maxWriterLocksHeld: 0,
  taken: [] as string[],
}));
vi.mock("../src/posix-file-lock.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/posix-file-lock.js")>();
  const writerLocks = () =>
    locks.held.filter((path) => path.endsWith(".write.lock")).length;
  return {
    ...actual,
    withPosixFileLock: <T>(
      path: string,
      timeoutMs: number,
      callback: () => Promise<T>,
    ) =>
      actual.withPosixFileLock(path, timeoutMs, async () => {
        locks.taken.push(path);
        locks.held.push(path);
        locks.maxWriterLocksHeld = Math.max(
          locks.maxWriterLocksHeld,
          writerLocks(),
        );
        try {
          return await callback();
        } finally {
          locks.held.splice(locks.held.indexOf(path), 1);
        }
      }),
  };
});

/** Runs once, after a read has the knowledge and before it has the events. */
const midRead = vi.hoisted(() => ({
  hook: undefined as (() => Promise<unknown>) | undefined,
}));
vi.mock("../src/canonical-files.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/canonical-files.js")>();
  return {
    ...actual,
    findCanonicalJsonlPaths: async (root: string) => {
      const { hook } = midRead;
      midRead.hook = undefined;
      await hook?.();
      return actual.findCanonicalJsonlPaths(root);
    },
  };
});

/** Three sessions over two repositories: one job for the global store. */
const GLOBAL_DRAFTS = [{}, {}, { project: LIB }];
/** Two sessions in octo/app: one job for its own store. */
const APP_DRAFTS = [{}, {}];

let root: string;
let harness: ConversationDistillationHarness;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "rk-cross-store-"));
  harness = await createConversationDistillationHarness(root);
  resetLockSpy();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { force: true, recursive: true });
});

function resetLockSpy() {
  locks.taken.length = 0;
  locks.maxWriterLocksHeld = 0;
}

/** Runs after the next submit's reads outside its lock, before it has the lock. */
function whileSubmitWaits(change: () => Promise<void>) {
  const store = CanonicalTransactionStore.prototype;
  const submit = store.runLockedKnowledgeSearchMutation;
  vi.spyOn(store, "runLockedKnowledgeSearchMutation").mockImplementationOnce(
    async function (this: CanonicalTransactionStore, ...args) {
      await change();
      return submit.apply(this, args);
    },
  );
}

async function relations(storeId: string) {
  return (await harness.store(storeId).readSnapshot()).domain
    .conversationCrossStoreRelations;
}

async function canonicalDigest(storeId: string) {
  return (await captureCanonicalStateReadOnly(harness.storeRoot(storeId)))
    .canonicalDigest;
}

async function setStatus(storeId: string, id: string, status: string) {
  const path = join(harness.storeRoot(storeId), `knowledge/${id}.md`);
  await writeFile(
    path,
    (await readFile(path, "utf8")).replace(
      /^status: .*$/mu,
      `status: ${status}`,
    ),
  );
}

function reader(storeId: string, name: string) {
  return new KnowledgeReadService({
    globalStore: harness.global,
    repo: name,
    repoId: storeId,
    repository: harness.store(storeId),
  });
}

/** Records one contradiction straight into a store's events. */
async function recordConflict(
  storeId: string,
  local: string,
  remote: { readonly knowledge_id: string; readonly store_id: string },
) {
  const relationId = `relation_${createDomainId("event").slice(4)}`;
  const recordedAt = "2026-11-20T00:00:00.000Z";
  await writeFile(
    join(harness.storeRoot(storeId), CONVERSATION_EVIDENCE_EVENTS_FILE),
    `${JSON.stringify({
      payload: {
        job_id: createDomainId("job"),
        local_knowledge_id: local,
        newer_side: "local",
        recorded_at: recordedAt,
        relation_id: relationId,
        remote,
      },
      record_id: createDomainId("event"),
      record_type: "ConversationCrossStoreConflictRecorded",
      recorded_at: recordedAt,
      schema_version: 1,
      transaction_id: createDomainId("transaction"),
    })}\n`,
    { flag: "a", mode: 0o600 },
  );
  return relationId;
}

describe("M4-AC-040: recording contradictions across stores", () => {
  it("records a global job's contradiction of a repository rule in the global store only", async () => {
    const target = await harness.writeRule("R_app", {
      updated_at: "2026-10-01T00:00:00.000Z",
    });
    const before = await canonicalDigest("R_app");
    const { result } = await harness.mergeRound({
      decision: { relation: "contradicts", target_id: target },
      drafts: GLOBAL_DRAFTS,
      storeId: GLOBAL,
    });
    expect(result).toMatchObject({
      conflicts: [],
      created_proposed: [expect.any(String)],
      cross_store_conflicts: [expect.stringMatching(/^relation_/u)],
      revision_proposals: [],
    });
    expect(result).not.toHaveProperty("cross_store_links");
    expect(await relations(GLOBAL)).toEqual([
      {
        job_id: expect.any(String),
        kind: "conflict",
        local_knowledge_id: result.created_proposed[0],
        newer_side: "local",
        recorded_at: expect.any(String),
        relation_id: result.cross_store_conflicts![0],
        remote: { knowledge_id: target, store_id: "R_app" },
      },
    ]);
    expect(await canonicalDigest("R_app")).toBe(before);
    expect(await relations("R_app")).toEqual([]);
  });

  it.each(["same", "overlaps"] as const)(
    "links a repository job's candidate that is %s to a global rule and keeps it as its own proposed rule",
    async (relation) => {
      const target = await harness.writeRule(GLOBAL);
      const before = await canonicalDigest(GLOBAL);
      const { result } = await harness.mergeRound({
        decision: {
          relation,
          target_id: target,
          // Nothing in another store can be raised.
          ...(relation === "same" ? { severity_change: "raise" } : {}),
        },
        drafts: APP_DRAFTS,
        storeId: "R_app",
      });
      expect(result).toMatchObject({
        created_proposed: [expect.any(String)],
        cross_store_links: [expect.any(String)],
        merged_evidence: [],
        revision_proposals: [],
      });
      const [link] = await relations("R_app");
      expect(link).toMatchObject({
        kind: "link",
        local_knowledge_id: result.created_proposed[0],
        remote: { knowledge_id: target, store_id: GLOBAL },
      });
      expect(link).not.toHaveProperty("newer_side");
      expect(await canonicalDigest(GLOBAL)).toBe(before);
    },
  );

  it("marks the remote side as newer when its support is more recent", async () => {
    const { result } = await harness.mergeRound({
      decision: { relation: "different" },
      drafts: APP_DRAFTS,
      storeId: "R_app",
    });
    const target = result.created_proposed[0]!;
    await harness.mergeRound({
      candidate: { rule: "Run the test suite before committing." },
      decision: { relation: "contradicts", target_id: target },
      drafts: GLOBAL_DRAFTS.map((item, index) => ({
        ...item,
        text: "Tests may wait until the commit is done in this case.",
        timestamp: `2026-01-0${String(index + 1)}T00:00:00.000Z`,
      })),
      storeId: GLOBAL,
    });
    expect(await relations(GLOBAL)).toMatchObject([
      { kind: "conflict", newer_side: "remote" },
    ]);
  });

  it("dates a rule without evidence by its last update", async () => {
    // Added by hand a day after the newest utterance of the job.
    const target = await harness.writeRule("R_app");
    await harness.mergeRound({
      decision: { relation: "contradicts", target_id: target },
      drafts: GLOBAL_DRAFTS,
      storeId: GLOBAL,
    });
    expect(await relations(GLOBAL)).toMatchObject([
      { kind: "conflict", newer_side: "remote" },
    ]);
  });

  it("sends no global rule for a repository job while allowGlobalStore is off", async () => {
    await rm(root, { force: true, recursive: true });
    harness = await createConversationDistillationHarness(root, {
      hostAssisted: {
        ...CONVERSATION_CONFIG.hostAssisted,
        allowGlobalStore: false,
      },
    });
    const own = await harness.writeRule("R_app");
    await harness.writeRule(GLOBAL);
    await harness.writeRule(GLOBAL, { status: "proposed" });
    const { material, result } = await harness.mergeRound({
      decision: { relation: "different" },
      drafts: APP_DRAFTS,
      storeId: "R_app",
    });
    expect(
      material.possible_matches[0]!.possible_matches.map(
        (match) => match.knowledge_id,
      ),
    ).toEqual([own]);
    expect(result).not.toHaveProperty("cross_store_conflicts");
  });

  it("returns no global rule when allowGlobalStore is turned off while an extract waits for the lock", async () => {
    const own = await harness.writeRule("R_app");
    const global = await harness.writeRule(GLOBAL);
    await harness.plan(APP_DRAFTS);
    const [job] = (await harness.prepare("R_app")).jobs;
    const { conversations } = harness;
    const readRecords = conversations.readRecords.bind(conversations);
    // The submit's first read, after the settings and before its lock.
    vi.spyOn(conversations, "readRecords").mockImplementationOnce(() => {
      harness.configure({
        hostAssisted: {
          ...CONVERSATION_CONFIG.hostAssisted,
          allowGlobalStore: false,
        },
      });
      return readRecords();
    });
    const material = await harness.extract(job as ConversationExtractJob);
    expect(JSON.stringify(material.possible_matches)).toContain(own);
    expect(JSON.stringify(material.possible_matches)).not.toContain(global);
  });

  it("returns no rule of a repository denied while an extract waits for the lock", async () => {
    const allowed = await harness.writeRule("R_app");
    const denied = await harness.writeRule("R_lib");
    await harness.plan([{}, {}, {}, { project: LIB }]);
    const [job] = (await harness.prepare(GLOBAL)).jobs;
    whileSubmitWaits(async () => {
      harness.denied.add("R_lib");
    });
    // It cites only what the policies still allow.
    const extractJob = job as ConversationExtractJob;
    const cited = (await harness.conversations.readRecords()).flatMap(
      (record) =>
        record.type === "utterance" && record.project.repo_id === "R_app"
          ? [record.utterance_id]
          : [],
    );
    expect(cited).toHaveLength(3);
    const material = await harness.extract(extractJob, {
      evidence: cited.map((id) => ({
        polarity: "supports",
        utterance_id: id,
      })),
    });
    expect(JSON.stringify(material.possible_matches)).toContain(allowed);
    expect(JSON.stringify(material.possible_matches)).not.toContain(denied);
  });

  it("refuses an extract whose cited utterance is denied while it waits, and takes it again", async () => {
    await harness.writeRule("R_app");
    await harness.plan([{ project: LIB }, {}, {}, {}]);
    const [prepared] = (await harness.prepare(GLOBAL)).jobs;
    const job = prepared as ConversationExtractJob;
    const request = {
      job_id: job.job_id,
      lease_generation: job.lease_generation,
      lease_token: job.lease_token,
      output: distillationOutput(job),
      phase: "extract" as const,
      submission_id: "denied-while-waiting",
    };
    whileSubmitWaits(async () => {
      harness.denied.add("R_app");
      harness.denied.add("R_lib");
    });
    await expect(harness.service.submit(request)).rejects.toMatchObject({
      code: "CONVERSATION_TRANSMISSION_DISABLED",
    });
    // Nothing was recorded, so the local checks now reject the candidate.
    await expect(harness.service.submit(request)).rejects.toMatchObject({
      code: "CONVERSATION_OUTPUT_INVALID",
    });
  });

  it("refuses a finalize whose offered rule changed while it waits for the lock", async () => {
    const target = await harness.writeRule("R_app");
    await expect(
      harness.mergeRound({
        beforeFinalize: async () => {
          whileSubmitWaits(async () => {
            await harness.writeRule("R_app", { revision: 2 }, target);
          });
        },
        decision: { relation: "contradicts", target_id: target },
        drafts: GLOBAL_DRAFTS,
        storeId: GLOBAL,
      }),
    ).rejects.toMatchObject({ code: "CONVERSATION_MATCH_SET_CHANGED" });
    expect(await relations(GLOBAL)).toEqual([]);
  });

  it("replays past another store's damaged job log, and tells it from a missing job", async () => {
    await harness.plan(GLOBAL_DRAFTS);
    const [prepared] = (await harness.prepare(GLOBAL)).jobs;
    const job = prepared as ConversationExtractJob;
    const request = {
      job_id: job.job_id,
      lease_generation: job.lease_generation,
      lease_token: job.lease_token,
      output: distillationOutput(job),
      phase: "extract" as const,
      submission_id: "extract-once",
    };
    await harness.service.submit(request);
    await writeFile(
      join(
        harness.storeRoot("R_app"),
        "events/conversation_distillation.jsonl",
      ),
      "{half a line",
      { mode: 0o600 },
    );
    await expect(harness.service.submit(request)).resolves.toMatchObject({
      state: "merge_decision_required",
    });
    await expect(
      harness.service.submit({ ...request, job_id: "distill_missing" }),
    ).rejects.toMatchObject({
      code: "CONVERSATION_JOB_STORE_UNREADABLE",
      message: expect.not.stringContaining("R_app"),
    });
  });

  it("takes no writer lock but the job store's, over extract and finalize", async () => {
    const target = await harness.writeRule("R_app");
    await harness.plan(GLOBAL_DRAFTS);
    const [job] = (await harness.prepare(GLOBAL)).jobs;
    resetLockSpy();
    const material = await harness.extract(job as ConversationExtractJob);
    await harness.finalize(job as ConversationExtractJob, material, {
      relation: "contradicts",
      target_id: target,
    });
    expect(new Set(locks.taken)).toEqual(
      new Set([join(harness.storeRoot(GLOBAL), ".write.lock")]),
    );
    expect(locks.maxWriterLocksHeld).toBe(1);
  });

  it("does not read a repository whose transmission is denied, so get_rules returns both rules", async () => {
    const denied = await harness.writeRule("R_lib");
    const allowed = await harness.writeRule("R_app");
    await harness.plan([{}, {}, {}, { project: LIB }]);
    harness.denied.add("R_lib");
    const [job] = (await harness.prepare(GLOBAL)).jobs;
    const material = await harness.extract(job as ConversationExtractJob);
    expect(JSON.stringify(material.possible_matches)).not.toContain(denied);
    expect(JSON.stringify(material.possible_matches)).toContain(allowed);
    const result = await harness.finalize(
      job as ConversationExtractJob,
      material,
      { relation: "contradicts", target_id: allowed },
    );
    if (result.state !== "completed") throw new Error("not completed");
    const created = result.created_proposed[0]!;
    await setStatus(GLOBAL, created, "active");
    const rules = await reader("R_lib", "octo/lib").getRules({
      filePaths: ["src/a.ts"],
    });
    expect(rules.rules.map((rule) => rule.id)).toEqual([denied, created]);
    expect(rules).not.toHaveProperty("suppressed_global_count");
  });

  it("refuses the finalize when another store's offered rule changed since", async () => {
    const target = await harness.writeRule("R_app");
    await expect(
      harness.mergeRound({
        beforeFinalize: async () => {
          await harness.writeRule("R_app", { revision: 2 }, target);
        },
        decision: { relation: "contradicts", target_id: target },
        drafts: GLOBAL_DRAFTS,
        storeId: GLOBAL,
      }),
    ).rejects.toMatchObject({ code: "CONVERSATION_MATCH_SET_CHANGED" });
    expect(await relations(GLOBAL)).toEqual([]);
  });

  it("offers other stores' rules again when an expired finalize is prepared", async () => {
    const target = await harness.writeRule("R_app");
    await harness.plan(GLOBAL_DRAFTS);
    const [job] = (await harness.prepare(GLOBAL)).jobs;
    await harness.extract(job as ConversationExtractJob);
    harness.clock.now += 86_400_000;
    const [resumed] = (await harness.prepare(GLOBAL)).jobs;
    if (resumed?.phase !== "finalize") throw new Error("not a finalize job");
    await expect(
      harness.finalize(resumed, resumed, {
        relation: "contradicts",
        target_id: target,
      }),
    ).resolves.toMatchObject({ cross_store_conflicts: [expect.any(String)] });
  });

  it("offers at most five rules of other stores, and none twice", async () => {
    const own = await harness.writeRule("R_app");
    // The same ID in the other store names this store's rule here.
    await harness.writeRule(GLOBAL, {}, own);
    for (let index = 0; index < 7; index += 1) await harness.writeRule(GLOBAL);
    await harness.writeRule(GLOBAL, { status: "rejected" });
    const { material } = await harness.mergeRound({
      decision: { relation: "different" },
      drafts: APP_DRAFTS,
      storeId: "R_app",
    });
    const ids = material.possible_matches[0]!.possible_matches.map(
      (match) => match.knowledge_id,
    );
    expect(ids).toHaveLength(6);
    expect(ids.filter((id) => id === own)).toHaveLength(1);
  });

  it("offers the rule an earlier job made from the same cluster before better text matches", async () => {
    const { result } = await harness.mergeRound({
      candidate: { detail: "Verbose output helps.", rule: "Print each step." },
      decision: { relation: "different" },
      drafts: APP_DRAFTS,
      storeId: "R_app",
    });
    for (let index = 0; index < 6; index += 1) {
      await harness.writeRule("R_app");
    }
    const { material } = await harness.mergeRound({
      decision: { relation: "different" },
      drafts: [{ project: LIB }],
      storeId: GLOBAL,
    });
    const offered = material.possible_matches[0]!.possible_matches;
    expect(offered).toHaveLength(5);
    expect(offered.map((match) => match.knowledge_id)).toContain(
      result.created_proposed[0],
    );
  });

  it("refuses to merge while another store cannot be read, and still replays", async () => {
    await harness.writeRule("R_app");
    await harness.plan(GLOBAL_DRAFTS);
    const [prepared] = (await harness.prepare(GLOBAL)).jobs;
    const job = prepared as ConversationExtractJob;
    const events = join(harness.storeRoot("R_app"), "events/broken.jsonl");
    const request = {
      job_id: job.job_id,
      lease_generation: job.lease_generation,
      lease_token: job.lease_token,
      output: distillationOutput(job),
      phase: "extract" as const,
      submission_id: "extract-once",
    };
    await writeFile(events, "{half a line", { mode: 0o600 });
    await expect(harness.service.submit(request)).rejects.toMatchObject({
      code: "CONVERSATION_REMOTE_STORE_UNREADABLE",
      message: expect.not.stringContaining("R_app"),
    });
    // A writer's half-written line is complete a moment later.
    setTimeout(() => void rm(events), 60);
    const extracted = await harness.service.submit(request);
    expect(extracted.state).toBe("merge_decision_required");
    await writeFile(events, "{half a line", { mode: 0o600 });
    await expect(harness.service.submit(request)).resolves.toMatchObject({
      state: "merge_decision_required",
    });
  });

  it("blocks only the finalize whose other store cannot be read, and offers it again later", async () => {
    await harness.plan([
      ...GLOBAL_DRAFTS,
      ...GLOBAL_DRAFTS.map((item) => ({
        ...item,
        text: "Write every changelog entry in plain English sentences.",
      })),
    ]);
    const [first] = (await harness.prepare(GLOBAL)).jobs;
    harness.clock.now += 1_000;
    await harness.extract(first as ConversationExtractJob);
    harness.clock.now += 86_400_000;
    const events = join(harness.storeRoot("R_app"), "events/broken.jsonl");
    await writeFile(events, "{half a line", { mode: 0o600 });
    const prepare = () =>
      harness.service.prepare({ limit: 2, target: { kind: "global" } });
    // The other job is leased first; its lease must reach the host.
    expect(await prepare()).toMatchObject({
      blocked_jobs: [
        {
          job: { job_id: first!.job_id, state: "awaiting_finalize" },
          reason: "remote_store_unreadable",
        },
      ],
      jobs: [{ phase: "extract" }],
    });
    // Not picked again until its lease ends, so it holds up no other job.
    expect(await prepare()).toMatchObject({ blocked_jobs: [], jobs: [] });
    await rm(events);
    harness.clock.now += 86_400_000;
    expect(await prepare()).toMatchObject({
      jobs: expect.arrayContaining([
        expect.objectContaining({ job_id: first!.job_id, phase: "finalize" }),
      ]),
    });
  });

  it("keeps the merge schema and the prompts as they were", () => {
    expect(CONVERSATION_MERGE_PROMPT_VERSION).toBe("conversation-merge-v1");
    expect({
      merge_prompt: sha256Jcs(CONVERSATION_MERGE_SYSTEM_PROMPT),
      output_schema: CONVERSATION_OUTPUT_SCHEMA_DIGEST,
      prompt: CONVERSATION_PROMPT_DIGEST,
    }).toEqual({
      merge_prompt:
        "57265f76efe14bf93ed1e9ac90648db9379b992fc1421cc1edc1d098540b1e78",
      output_schema:
        "sha256:ca74fe53ea9413193cf466126b3efca27c9ae825b2a97a082fd209d43b21bf29",
      prompt:
        "sha256:1bfb3a53645d4904395fa1c3ce71b705beac2844569277743d85930ce634b7ac",
    });
    const { shape } = ConversationMergeDecisionSchema;
    expect(Object.keys(shape).sort()).toEqual([
      "candidate_id",
      "relation",
      "severity_change",
      "target_id",
    ]);
    expect(shape.relation.options).toEqual([
      "same",
      "overlaps",
      "contradicts",
      "different",
    ]);
  });
});

describe("readRemoteKnowledge during a commit", () => {
  const read = () =>
    readRemoteKnowledge(
      [
        {
          absolutePath: harness.storeRoot("R_app"),
          kind: "repository",
          repoId: "R_app",
        },
      ],
      () => [],
    );
  const transaction = () =>
    join(
      harness.storeRoot("R_app"),
      "transactions",
      createDomainId("transaction"),
    );

  it.each(["manifest.json", "COMMITTED"])(
    "refuses a store whose transaction still has its %s, until it is gone",
    async (file) => {
      await harness.writeRule("R_app");
      const directory = transaction();
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, file), "{}");
      await expect(read()).rejects.toMatchObject({
        code: "KNOWLEDGE_STORE_INVALID",
      });
      setTimeout(() => void rm(directory, { recursive: true }), 60);
      const [remote] = await read();
      expect(remote!.view.snapshot.knowledge).toHaveLength(1);
    },
  );

  it("reads a store with a transaction that was never applied", async () => {
    await harness.writeRule("R_app");
    await mkdir(join(transaction(), "staged"), { recursive: true });
    const [remote] = await read();
    expect(remote!.view.snapshot.knowledge).toHaveLength(1);
  });

  it("reads again when a whole commit ran during the read", async () => {
    midRead.hook = () =>
      harness.mergeRound({
        decision: { relation: "different" },
        drafts: APP_DRAFTS,
        storeId: "R_app",
      });
    const [remote] = await read();
    const { domain } = remote!.view.snapshot;
    expect(domain.conversationEvidence).toHaveLength(2);
    expect(domain.knowledge).toHaveLength(1);
  });
});

describe("selectRemoteStores", () => {
  const repository = (repoId: string) => ({
    absolutePath: `/stores/${repoId}`,
    kind: "repository" as const,
    repoId,
  });
  const global = {
    absolutePath: "/stores/global",
    kind: "global" as const,
    repoId: "rk:global" as const,
  };
  const members = (counts: Record<string, number>) =>
    Object.entries(counts).flatMap(([repoId, count]) =>
      Array.from(
        { length: count },
        () =>
          ({
            project:
              repoId === "none"
                ? { kind: "no_repository", repo_id: null }
                : { kind: "repository", repo_id: repoId },
          }) as unknown as UtteranceRecord,
      ),
    );

  it("compares a repository job with the global store alone", () => {
    const stores = [repository("R_a"), repository("R_b"), global];
    expect(selectRemoteStores("R_a", members({ R_a: 2 }), stores)).toEqual([
      global,
    ]);
    expect(
      selectRemoteStores("R_a", members({ R_a: 2 }), [repository("R_a")]),
    ).toEqual([]);
    // Every member is refused now: the repository's transmission is denied.
    expect(selectRemoteStores("R_a", [], stores)).toEqual([]);
  });

  it("takes a global job's repositories with most members first, up to the limit", () => {
    const counts = { R_a: 1, R_b: 3, R_c: 1, R_d: 2, R_e: 1, R_f: 1, none: 9 };
    const stores = [
      ...Object.keys(counts).map(repository),
      repository("R_unrelated"),
      global,
    ];
    const selected = selectRemoteStores(
      "rk:global",
      members(counts),
      stores.reverse(),
    );
    expect(selected).toHaveLength(MAX_REMOTE_STORES);
    expect(selected.map((store) => store.repoId)).toEqual([
      "R_b",
      "R_d",
      "R_a",
      "R_c",
      "R_e",
    ]);
  });
});

describe("M4-AC-040: get_rules over recorded contradictions", () => {
  const input = { filePaths: ["src/a.ts"] };

  it.each([
    ["the repository store", "R_app"],
    ["the global store", GLOBAL],
  ])(
    "leaves out the global side of a contradiction recorded in %s, and says how many",
    async (_, recordedIn) => {
      const repository = await harness.writeRule("R_app");
      const contradicted = await harness.writeRule(GLOBAL);
      const other = await harness.writeRule(GLOBAL);
      const service = reader("R_app", "octo/app");
      expect(await service.getRules(input)).toMatchObject({
        rules: [{ id: repository }, {}, {}],
      });
      if (recordedIn === GLOBAL) {
        await recordConflict(GLOBAL, contradicted, {
          knowledge_id: repository,
          store_id: "R_app",
        });
      } else {
        await recordConflict("R_app", repository, {
          knowledge_id: contradicted,
          store_id: GLOBAL,
        });
      }
      const result = await service.getRules(input);
      expect(result.rules.map((rule) => rule.id)).toEqual([repository, other]);
      expect(result).toMatchObject({
        global_matched_count: 2,
        global_truncated: false,
        matched_count: 1,
        suppressed_global_count: 1,
        truncated: false,
      });
      // The relation names one repository; another still gets the rule.
      const elsewhere = await reader("R_lib", "octo/lib").getRules(input);
      expect(elsewhere.rules.map((rule) => rule.id)).toContain(contradicted);
      // Rebuilding either store alone changes neither record nor result.
      for (const storeId of ["R_app", GLOBAL]) {
        await harness.store(storeId).reindex();
        expect(await service.getRules(input)).toEqual(result);
      }
      expect(await relations(recordedIn)).toHaveLength(1);
    },
  );

  it.each(["proposed", "rejected", "deprecated", "stale", "missing"] as const)(
    "returns the global rule while the repository rule is %s",
    async (status) => {
      const contradicted = await harness.writeRule(GLOBAL);
      const repository =
        status === "missing"
          ? createDomainId("knowledge")
          : await harness.writeRule("R_app", { status });
      await recordConflict(GLOBAL, contradicted, {
        knowledge_id: repository,
        store_id: "R_app",
      });
      const result = await reader("R_app", "octo/app").getRules(input);
      expect(result.rules.map((rule) => rule.id)).toEqual([contradicted]);
      expect(result).not.toHaveProperty("suppressed_global_count");
    },
  );

  it("returns the global rule when the repository rule does not match or falls past the limit", async () => {
    const contradicted = await harness.writeRule(GLOBAL);
    const elsewhere = await harness.writeRule("R_app", { scope: ["docs/**"] });
    await recordConflict(GLOBAL, contradicted, {
      knowledge_id: elsewhere,
      store_id: "R_app",
    });
    const service = reader("R_app", "octo/app");
    expect((await service.getRules(input)).rules).toMatchObject([
      { id: contradicted },
    ]);
    // With limit 1, the always-return slot leaves the repository rule out.
    await setStatus(GLOBAL, contradicted, "active");
    await harness.global.setAlwaysReturn(contradicted, true, { actor: "cli" });
    const both = { filePaths: ["docs/a.md"] };
    expect((await service.getRules(both)).rules).toMatchObject([
      { id: elsewhere },
    ]);
    expect((await service.getRules({ ...both, limit: 1 })).rules).toMatchObject(
      [{ id: contradicted }],
    );
  });
});

describe("M4-AC-052: get_rules selection over limits, counts, and contradictions", () => {
  function rule(id: string, severity: "must" | "should" = "should") {
    return {
      appliedCount: 0,
      evidenceCount: 0,
      id,
      repoId: id.startsWith("r") ? "R_app" : GLOBAL,
      rule: id,
      scope: ["src/**"],
      severity,
      status: "active",
      updatedAt: "2026-11-20T00:00:00.000Z",
      violationCount: 0,
    } as unknown as ProjectedKnowledge;
  }

  /** `pairs` holds [repository rule, global rule] IDs that contradict. */
  async function select(options: {
    readonly always: number;
    readonly limit: number;
    readonly matches: number;
    readonly pairs: readonly (readonly [string, string])[];
    readonly repository: number;
  }) {
    const ids = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, index) => `${prefix}${String(index)}`);
    const relation = (local: string, remote: string, storeId: string) =>
      ({
        kind: "conflict",
        local_knowledge_id: local,
        newer_side: "remote",
        remote: { knowledge_id: remote, store_id: storeId },
      }) as ConversationCrossStoreRelation;
    // Half of the pairs are recorded in each store.
    const recorded = (parity: number) =>
      options.pairs.filter((_, index) => index % 2 === parity);
    const always = ids("ga", options.always);
    return new KnowledgeReadService({
      globalStore: {
        readRules: async () => ({
          active: [...always, ...ids("gm", options.matches)].map((id) =>
            rule(id),
          ),
          conflicts: recorded(0).map(([local, global]) =>
            relation(global, local, "R_app"),
          ),
          scores: new Map(),
          settings: new Map(always.map((id) => [id, { actor: "cli" }])),
        }),
      } as unknown as GlobalStore,
      repo: "octo/app",
      repoId: "R_app",
      repository: {
        readKnowledgeView: async () => ({
          searchResult: null,
          snapshot: {
            domain: {
              conversationCrossStoreRelations: [
                ...recorded(1).map(([local, global]) =>
                  relation(local, global, GLOBAL),
                ),
                // A link is no reason to leave a rule out.
                { ...relation("r0", "ga0", GLOBAL), kind: "link" },
              ],
              distillJobs: [],
              evidence: [],
              knowledge: ids("r", options.repository).map((id) => rule(id)),
              pullRequestSnapshots: [],
              pullRequests: [],
              threadRemovals: [],
              threads: [],
            },
          },
        }),
      } as unknown as KnowledgeReadRepository,
    }).getRules({ filePaths: ["src/a.ts"], limit: options.limit });
  }

  const RANGES = {
    always: [0, 1, 3],
    limit: [1, 2, 3, 5, 8, 20],
    matches: [0, 1, 2, 6],
    repository: [0, 1, 2, 4, 9],
  };
  const PATTERNS: Record<
    string,
    (repository: number, global: number) => boolean
  > = {
    diagonal: (repository, global) => repository === global,
    "every other": (repository, global) => (repository + global) % 2 === 0,
    everything: () => true,
    "first rules": (repository, global) => repository === 0 && global === 0,
    none: () => false,
  };

  it.each(Object.keys(PATTERNS))(
    "returns no contradicting pair and loses no repository rule: %s",
    async (name) => {
      for (const always of RANGES.always) {
        for (const matches of RANGES.matches) {
          for (const repository of RANGES.repository) {
            for (const limit of RANGES.limit) {
              const pairs: [string, string][] = [];
              for (let r = 0; r < repository; r += 1) {
                for (const [prefix, count] of [
                  ["ga", always],
                  ["gm", matches],
                ] as const) {
                  for (let g = 0; g < count; g += 1) {
                    if (PATTERNS[name]!(r, g)) {
                      pairs.push([`r${String(r)}`, `${prefix}${String(g)}`]);
                    }
                  }
                }
              }
              const shape = { always, limit, matches, repository };
              const label = JSON.stringify(shape);
              const baseline = await select({ ...shape, pairs: [] });
              const result = await select({ ...shape, pairs });
              const ids = result.rules.map((item) => item.id);
              const returned = new Set(ids);
              const local = ids.filter((id) => id.startsWith("r"));
              expect(local, label).toEqual(
                baseline.rules
                  .map((item) => item.id)
                  .filter((id) => id.startsWith("r")),
              );
              expect(
                pairs.filter(([r, g]) => returned.has(r) && returned.has(g)),
                label,
              ).toEqual([]);
              const suppressed = new Set(
                pairs.filter(([r]) => returned.has(r)).map(([, g]) => g),
              );
              expect(result.suppressed_global_count ?? 0, label).toBe(
                suppressed.size,
              );
              expect(ids.length, label).toBeLessThanOrEqual(limit);
              // The next compatible candidates move up into the slots.
              const compatible = (prefix: string, count: number) =>
                Array.from(
                  { length: count },
                  (_, index) => `${prefix}${String(index)}`,
                ).filter((id) => !suppressed.has(id));
              const expectedAlways = compatible("ga", always).slice(
                0,
                Math.min(always, 3, limit),
              );
              expect(ids.slice(local.length), label).toEqual([
                ...expectedAlways,
                ...compatible("gm", matches).slice(
                  0,
                  Math.min(5, limit - local.length - expectedAlways.length),
                ),
              ]);
              expect(result.matched_count, label).toBe(baseline.matched_count);
              expect(result.truncated, label).toBe(baseline.truncated);
              expect(result.global_matched_count, label).toBe(
                baseline.global_matched_count,
              );
            }
          }
        }
      }
    },
  );
});

describe("M4-AC-040: over MCP", () => {
  it("records a contradiction through the conversation tools and then leaves the global rule out of get_rules", async () => {
    const repository = await harness.writeRule("R_app");
    await harness.plan(GLOBAL_DRAFTS);
    await writeFile(
      join(root, "conversation-distillation.json"),
      JSON.stringify(CONVERSATION_CONFIG),
      { mode: 0o600 },
    );
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await runDefaultRepoKnowledgeCli({
      argv: ["serve", "--allow-conversation-distillation"],
      ghRunner: {
        run: async () => ({
          stderr: "",
          stdout: JSON.stringify({
            data: {
              repository: {
                id: APP.repo_id,
                nameWithOwner: APP.name_with_owner,
              },
            },
          }),
        }),
      },
      io: {
        stdinIsTTY: false,
        stdoutIsTTY: false,
        writeStderr: () => undefined,
        writeStdout: () => undefined,
      },
      storageRoot: root,
      transport: serverTransport,
    });
    const client = await connectClient(clientTransport, "legacy");
    try {
      const call = async (name: string, args: Record<string, unknown>) => {
        const reply = await callTool(client, name, args);
        expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
        return reply;
      };
      const prepared = toolStructuredContent(
        await call("prepare_conversation_distillation", { store: "global" }),
      ) as { jobs: ConversationExtractJob[] };
      const job = prepared.jobs[0]!;
      const lease = {
        job_id: job.job_id,
        lease_generation: job.lease_generation,
        lease_token: job.lease_token,
      };
      resetLockSpy();
      const extracted = toolStructuredContent(
        await call("submit_conversation_distillation", {
          ...lease,
          output: distillationOutput(job),
          phase: "extract",
          submission_id: "extract-1",
        }),
      ) as HostAssistedMaterial;
      const finalized = toolStructuredContent(
        await call("submit_conversation_distillation", {
          ...lease,
          candidate_set_sha256: extracted.candidate_set_sha256,
          decisions: extracted.candidates.map(({ candidate_id }) => ({
            candidate_id,
            relation: "contradicts",
            target_id: repository,
          })),
          finalize_handle: extracted.finalize_handle,
          match_set_digest: extracted.match_set_digest,
          phase: "finalize",
          submission_id: "finalize-1",
        }),
      ) as { created_proposed: string[]; cross_store_conflicts: string[] };
      expect(finalized.cross_store_conflicts).toHaveLength(1);
      expect(
        locks.taken.filter((path) =>
          path.startsWith(harness.storeRoot("R_app")),
        ),
      ).toEqual([]);
      const rules = async () =>
        call("get_rules", { file_paths: ["src/a.ts"], repo: "octo/app" });
      expect(toolStructuredContent(await rules())).not.toHaveProperty(
        "suppressed_global_count",
      );
      await setStatus(GLOBAL, finalized.created_proposed[0]!, "active");
      const reply = await rules();
      expect(toolStructuredContent(reply)).toMatchObject({
        global_matched_count: 1,
        rules: [{ id: repository }],
        suppressed_global_count: 1,
      });
      expect(toolText(reply)).toContain("Left out **1** global rule(s)");
      // Once the repository rule is deprecated, the global one is returned.
      await setStatus("R_app", repository, "deprecated");
      expect(toolStructuredContent(await rules())).toMatchObject({
        rules: [{ id: finalized.created_proposed[0] }],
      });
    } finally {
      await client.close();
    }
  });
});
