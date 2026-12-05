import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type ConversationDistillationConfig,
  parseConversationDistillationConfig,
} from "../src/conversation-config.js";
import {
  CONVERSATION_PROMPT_DIGEST,
  assembleConversationInput,
  rejectConversationCandidate,
} from "../src/conversation-distillation-prompt.js";
import {
  ConversationJobCoordinator,
  storageRootJobStores,
} from "../src/conversation-job-coordinator.js";
import type { UtteranceRecord } from "../src/conversation-records.js";
import {
  ConversationStore,
  type UtteranceDraft,
} from "../src/conversation-store.js";
import { reduceDomainRecords } from "../src/domain-projection.js";
import { openStore } from "../src/global-store.js";
import {
  HostAssistedConversationService,
  type ConversationExtractJob,
  type ConversationFinalizeJob,
} from "../src/host-assisted-conversation-service.js";
import { parseKnowledgeDocument } from "../src/knowledge-document.js";
import { RepositoryRegistry } from "../src/repository-registry.js";
import { captureCanonicalStateReadOnly } from "../src/sqlite-projection.js";

const START = Date.parse("2026-11-20T00:00:00.000Z");
const ASK = "コミットの前に必ずテストを実行してください";
const APP = {
  kind: "repository" as const,
  name_with_owner: "octo/app",
  raw_path: "/home/tester/work/app",
  repo_id: "R_app",
};
const DENIED = {
  kind: "repository" as const,
  name_with_owner: "octo/secret",
  raw_path: "/home/tester/work/secret",
  repo_id: "R_secret",
};

let root: string;
let now: number;
let counter = 0;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "rk-conv-host-"));
  now = START;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { force: true, recursive: true });
});

function config(overrides: Record<string, unknown> = {}) {
  return parseConversationDistillationConfig({
    enabled: true,
    hostAssisted: {
      allowConversationContentTransmission: true,
      enabled: true,
    },
    schemaVersion: 1,
    ...overrides,
  });
}

function draft(overrides: Partial<UtteranceDraft> = {}): UtteranceDraft {
  counter += 1;
  return {
    assistant_context: "Committed the change without running the suite.",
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
    timestamp: new Date(START - 86_400_000 + counter * 1_000).toISOString(),
    ...overrides,
  };
}

interface Setup {
  readonly conversations: ConversationStore;
  readonly coordinator: ConversationJobCoordinator;
  readonly service: HostAssistedConversationService;
}

async function setup(
  options: {
    readonly config?: ConversationDistillationConfig;
    readonly denied?: readonly string[];
    readonly present?: boolean;
  } = {},
): Promise<Setup> {
  const registry = new RepositoryRegistry(root);
  for (const project of [APP, DENIED]) {
    const repository = await registry.register({
      currentName: project.name_with_owner,
      repoId: project.repo_id,
    });
    await mkdir(join(repository.absolutePath, "events"), { recursive: true });
    await mkdir(join(repository.absolutePath, "knowledge"), {
      recursive: true,
    });
  }
  const stores = storageRootJobStores(root, () => registry.listRepositories());
  const clock = () => new Date(now);
  const coordinator = new ConversationJobCoordinator(stores, { now: clock });
  const conversations = new ConversationStore(root, {
    clock,
    followUp: coordinator,
  });
  const service = new HostAssistedConversationService({
    conversations,
    loadConfig: async () => ({
      config: options.config ?? config(),
      present: options.present ?? true,
      private: true,
    }),
    now: clock,
    policies: async () => ({
      isDenied: (id) => (options.denied ?? []).includes(id),
      isExcluded: () => false,
    }),
    stores,
  });
  return { conversations, coordinator, service };
}

async function save(drafts: UtteranceDraft[]) {
  await new ConversationStore(root, {
    clock: () => new Date(now),
  }).saveUtterances(drafts, config());
}

async function appRoot() {
  return (await new RepositoryRegistry(root).resolveById("R_app"))!
    .absolutePath;
}

async function domain(storeRoot: string) {
  const capture = await captureCanonicalStateReadOnly(storeRoot);
  return reduceDomainRecords(capture.records.map((entry) => entry.record));
}

async function distill(context: Setup, denied: readonly string[] = []) {
  return context.coordinator.distill(context.conversations, {
    config: config(),
    isDenied: (id) => denied.includes(id),
    isExcluded: () => false,
    limit: 20,
    plan: false,
    scope: "all",
  });
}

const target = async () => ({
  absolutePath: await appRoot(),
  kind: "repository" as const,
  repoId: "R_app",
});

async function prepareOne(context: Setup) {
  const result = await context.service.prepare({ target: await target() });
  if (result.state !== "prepared") throw new Error("not prepared");
  return result;
}

function candidate(
  ids: readonly string[],
  overrides: Record<string, unknown> = {},
) {
  return {
    category: "test",
    confidence: 0.8,
    detail: "The user asked for the suite before every commit.",
    enforcement_hint: { kind: "hook", rationale: "Checkable before commit." },
    evidence: ids.map((utterance_id) => ({
      polarity: "supports",
      utterance_id,
    })),
    rule: "Run the test suite before committing.",
    scope: [],
    severity: "should",
    tags: ["testing"],
    ...overrides,
  };
}

let submissions = 0;

async function extract(
  context: Setup,
  job: ConversationExtractJob,
  output: unknown,
) {
  submissions += 1;
  return context.service.submit({
    job_id: job.job_id,
    lease_generation: job.lease_generation,
    lease_token: job.lease_token,
    output,
    phase: "extract",
    submission_id: `submit-extract-${String(submissions)}`,
  });
}

async function finalize(
  context: Setup,
  job: Pick<
    ConversationExtractJob,
    "job_id" | "lease_generation" | "lease_token"
  >,
  material: Pick<
    ConversationFinalizeJob,
    "candidate_set_sha256" | "finalize_handle" | "match_set_digest"
  > & { readonly candidates: readonly { readonly candidate_id: string }[] },
  decisions: (candidateId: string) => Record<string, unknown>,
) {
  submissions += 1;
  return context.service.submit({
    candidate_set_sha256: material.candidate_set_sha256,
    decisions: material.candidates.map((entry) =>
      decisions(entry.candidate_id),
    ),
    finalize_handle: material.finalize_handle,
    job_id: job.job_id,
    lease_generation: job.lease_generation,
    lease_token: job.lease_token,
    match_set_digest: material.match_set_digest,
    phase: "finalize",
    submission_id: `submit-finalize-${String(submissions)}`,
  });
}

/** Two sessions in octo/app: one repository job. */
async function preparedJob(context: Setup, drafts = [draft(), draft()]) {
  await save(drafts);
  await distill(context);
  const prepared = await prepareOne(context);
  return prepared.jobs[0] as ConversationExtractJob;
}

/** Extract, then finalize every candidate with the given relation. */
async function roundTrip(
  context: Setup,
  output: (job: ConversationExtractJob) => unknown,
  decisions: (candidateId: string) => Record<string, unknown> = (id) => ({
    candidate_id: id,
    relation: "different",
  }),
) {
  const job = await preparedJob(context);
  const extracted = await extract(context, job, output(job));
  if (extracted.state !== "merge_decision_required") return extracted;
  return finalize(context, job, extracted as never, decisions);
}

describe("host-assisted conversation distillation", () => {
  it("turns a synthetic log into a proposed rule over prepare and submit", async () => {
    const context = await setup();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const job = await preparedJob(context);
    expect(job).toMatchObject({ phase: "extract", store: "repository" });
    expect(job.utterances.map((u) => [u.session, u.project])).toEqual([
      ["session-1", "project-1"],
      ["session-2", "project-1"],
    ]);
    // Context is sent without an ID (M4-AC-035).
    expect(job.utterances[0]!.context).toBe(
      "Committed the change without running the suite.",
    );
    expect(JSON.stringify(job)).not.toMatch(/octo\/app|\/home\/tester/u);

    const extracted = await extract(context, job, {
      candidates: [candidate(job.utterances.map((u) => u.id))],
      skip_reason: null,
    });
    expect(extracted).toMatchObject({
      state: "merge_decision_required",
      validation_failures: 0,
    });
    const result = await finalize(context, job, extracted as never, (id) => ({
      candidate_id: id,
      relation: "different",
    }));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result).toMatchObject({ conflicts: [], state: "completed" });
    const [knowledgeId] = (result as { created_proposed: string[] })
      .created_proposed;
    const document = parseKnowledgeDocument(
      `knowledge/${knowledgeId!}.md`,
      await readFile(join(await appRoot(), `knowledge/${knowledgeId!}.md`)),
    );
    expect(document.frontmatter).toMatchObject({
      activation: { origin: "automatic", pinned: false },
      category: "test",
      enforcement_hint: { kind: "hook" },
      origin: {
        model: "mcp-host",
        prompt_digest: CONVERSATION_PROMPT_DIGEST,
        prompt_version: "conversation-distill-v1",
        provider: "host-assisted",
        source: "conversation",
        type: "distilled",
      },
      status: "proposed",
      tags: ["testing"],
    });
    const projected = await domain(await appRoot());
    expect(projected.conversationEvidence).toHaveLength(2);
    expect(projected.conversationJobs[0]!.state).toBe("done");
    expect(
      projected.conversationSubmissionReceipts.map((r) => r.phase).sort(),
    ).toEqual(["extract", "finalize"]);
    // Canonical never holds the utterance text.
    const evidence = await readFile(
      join(await appRoot(), "events/conversation_evidence.jsonl"),
      "utf8",
    );
    expect(evidence).not.toContain(ASK);
    expect(await context.conversations.readTransmissionTotals()).toMatchObject({
      host_assisted: expect.any(Number),
    });
  });

  it("replays a committed submission and refuses a reused submission_id", async () => {
    const context = await setup();
    const job = await preparedJob(context);
    const request = {
      job_id: job.job_id,
      lease_generation: job.lease_generation,
      lease_token: job.lease_token,
      output: { candidates: [], skip_reason: "one_off_request" },
      phase: "extract" as const,
      submission_id: "replayed",
    };
    const first = await context.service.submit(request);
    expect(first).toEqual({ skip_reason: "one_off_request", state: "skipped" });
    await expect(context.service.submit(request)).resolves.toEqual(first);
    await expect(
      context.service.submit({
        ...request,
        output: { candidates: [], skip_reason: "duplicate_noise" },
      }),
    ).rejects.toMatchObject({ code: "CONVERSATION_SUBMISSION_REUSED" });
  });

  it("M4-AC-035: sends no context when assistantContext is off and rejects a candidate citing a context", async () => {
    const context = await setup({
      config: config({ assistantContext: { enabled: false } }),
    });
    const job = await preparedJob(context);
    expect(job.utterances.every((u) => u.context === undefined)).toBe(true);
    // A context has no ID: an unknown ID is all a context citation can be.
    const result = extract(context, job, {
      candidates: [candidate([`utt_${"c".repeat(32)}`])],
      skip_reason: null,
    });
    await expect(result).rejects.toMatchObject({
      code: "CONVERSATION_OUTPUT_INVALID",
    });
    const [failed] = (await domain(await appRoot())).conversationJobs;
    // The first validation failure is retried once.
    expect(failed).toMatchObject({ state: "pending", validation_failures: 1 });
  });

  it("drops candidates that fail the local checks and keeps the rest", async () => {
    const context = await setup();
    const job = await preparedJob(context);
    const ids = job.utterances.map((u) => u.id);
    const extracted = await extract(context, job, {
      candidates: [
        candidate(ids),
        candidate(ids, { rule: "Commit without asking for confirmation." }),
      ],
      skip_reason: null,
    });
    expect(extracted).toMatchObject({
      candidates: [expect.anything()],
      validation_failures: 1,
    });
  });

  it("M4-AC-013: review-content consent alone sends nothing", async () => {
    const context = await setup({
      config: parseConversationDistillationConfig({
        enabled: true,
        schemaVersion: 1,
      }),
    });
    await save([draft(), draft()]);
    await distill(context);
    const record = vi.spyOn(context.conversations, "recordTransmission");
    const result = await context.service.prepare({ target: await target() });
    expect(result).toMatchObject({
      missing_settings: [
        "hostAssisted.enabled",
        "hostAssisted.allowConversationContentTransmission",
      ],
      state: "disabled",
    });
    expect(JSON.stringify(result)).not.toContain(ASK);
    expect(record).not.toHaveBeenCalled();
    await expect(
      (await setup({ present: false })).service.prepare({
        target: { kind: "global" },
      }),
    ).resolves.toMatchObject({
      missing_settings: expect.arrayContaining([
        "conversation-distillation.json",
        "hostAssisted.allowGlobalStore",
      ]),
      state: "disabled",
    });
  });

  it("M4-AC-014: drops utterances of a repository whose transmission is denied", async () => {
    const context = await setup({ denied: ["R_app"] });
    await save([draft(), draft()]);
    await distill(context);
    const result = await prepareOne(context);
    expect(result.jobs).toEqual([]);
    expect(result.blocked_jobs).toEqual([
      expect.objectContaining({ reason: "transmission_denied_by_policy" }),
    ]);
  });

  it("M4-AC-042: caps a prepare at three jobs", async () => {
    const context = await setup();
    await expect(
      context.service.prepare({ limit: 4, target: await target() }),
    ).rejects.toMatchObject({ code: "INVALID_PREPARE_LIMIT" });
  });

  it("M4-AC-023: refuses prepare and submit while a key reset is pending", async () => {
    const context = await setup();
    const job = await preparedJob(context);
    vi.spyOn(context.conversations, "readResetPending").mockResolvedValue({
      completed_stage: 1,
      key_id: "0123456789abcdef",
      recoverable: true,
      unsafe_key: null,
    } as never);
    await expect(
      context.service.prepare({ target: await target() }),
    ).rejects.toMatchObject({ code: "CONVERSATION_RESET_PENDING" });
    await expect(
      extract(context, job, { candidates: [], skip_reason: "one_off_request" }),
    ).rejects.toMatchObject({ code: "CONVERSATION_RESET_PENDING" });
  });
});

describe("conversation merge relations", () => {
  it.each(["same", "overlaps"] as const)(
    "links %s to an existing rule",
    async (relation) => {
      const context = await setup();
      const first = await roundTrip(context, (job) => ({
        candidates: [candidate(job.utterances.map((u) => u.id))],
        skip_reason: null,
      }));
      const targetId = (first as { created_proposed: string[] })
        .created_proposed[0]!;
      now += 3_600_000;
      const second = await roundTrip(
        context,
        (job) => ({
          candidates: [candidate(job.utterances.map((u) => u.id))],
          skip_reason: null,
        }),
        (id) => ({ candidate_id: id, relation, target_id: targetId }),
      );
      const projected = await domain(await appRoot());
      if (relation === "same") {
        expect(second).toMatchObject({ created_proposed: [] });
        expect(
          projected.conversationEvidence.filter(
            (e) => e.knowledge_id === targetId && e.status === "active",
          ),
        ).toHaveLength(4);
      } else {
        const [created] = (second as { created_proposed: string[] })
          .created_proposed;
        const document = parseKnowledgeDocument(
          `knowledge/${created!}.md`,
          await readFile(join(await appRoot(), `knowledge/${created!}.md`)),
        );
        expect(document.frontmatter.related_ids).toEqual([targetId]);
      }
    },
  );

  it("raises severity through a proposal with empty evidence_ids and a link record", async () => {
    const context = await setup();
    const first = await roundTrip(context, (job) => ({
      candidates: [candidate(job.utterances.map((u) => u.id))],
      skip_reason: null,
    }));
    const targetId = (first as { created_proposed: string[] })
      .created_proposed[0]!;
    now += 3_600_000;
    const second = await roundTrip(
      context,
      (job) => ({
        candidates: [candidate(job.utterances.map((u) => u.id))],
        skip_reason: null,
      }),
      (id) => ({
        candidate_id: id,
        relation: "same",
        severity_change: "raise",
        target_id: targetId,
      }),
    );
    const [proposalId] = (second as { revision_proposals: string[] })
      .revision_proposals;
    const store = openStore({
      absolutePath: await appRoot(),
      kind: "repository",
      repoId: "R_app",
    });
    const snapshot = await store.readSnapshot();
    expect(
      snapshot.domain.revisionProposals.find(
        (p) => p.proposal_id === proposalId,
      ),
    ).toMatchObject({ evidence_ids: [], patch: { severity: "must" } });
    expect(snapshot.domain.conversationRevisionLinks).toEqual([
      { evidence_ids: expect.any(Array), proposal_id: proposalId },
    ]);
  });

  it("rejects a target that was not offered", async () => {
    const context = await setup();
    await expect(
      roundTrip(
        context,
        (job) => ({
          candidates: [candidate(job.utterances.map((u) => u.id))],
          skip_reason: null,
        }),
        (id) => ({
          candidate_id: id,
          relation: "same",
          target_id: "kn_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        }),
      ),
    ).rejects.toMatchObject({ code: "CONVERSATION_OUTPUT_INVALID" });
  });
});

describe("M4-AC-018: contradicts", () => {
  async function existing(context: Setup, status: "active" | "proposed") {
    const first = await roundTrip(context, (job) => ({
      candidates: [candidate(job.utterances.map((u) => u.id))],
      skip_reason: null,
    }));
    const targetId = (first as { created_proposed: string[] })
      .created_proposed[0]!;
    if (status === "active") {
      const path = join(await appRoot(), `knowledge/${targetId}.md`);
      const { writeFile } = await import("node:fs/promises");
      await writeFile(
        path,
        (await readFile(path, "utf8")).replace(
          "status: proposed",
          "status: active",
        ),
      );
    }
    return targetId;
  }

  async function contradict(context: Setup, targetId: string, older = false) {
    now += 3_600_000;
    const drafts = older
      ? [
          draft({ timestamp: "2026-01-01T00:00:00.000Z" }),
          draft({ timestamp: "2026-01-02T00:00:00.000Z" }),
        ]
      : [draft(), draft()];
    for (const item of drafts) {
      (item as { text: string }).text =
        "テストはコミットの後で実行して構いません";
    }
    await save(drafts);
    await distill(context);
    const job = (await prepareOne(context)).jobs[0] as ConversationExtractJob;
    const extracted = await extract(context, job, {
      candidates: [
        candidate(
          job.utterances.map((u) => u.id),
          {
            rule: "Run the test suite after committing.",
          },
        ),
      ],
      skip_reason: null,
    });
    return finalize(context, job, extracted as never, (id) => ({
      candidate_id: id,
      relation: "contradicts",
      target_id: targetId,
    }));
  }

  it("proposes a revision of a newer contradiction to an active rule", async () => {
    const context = await setup();
    const targetId = await existing(context, "active");
    const result = await contradict(context, targetId);
    expect(result).toMatchObject({
      conflicts: [],
      created_proposed: [],
      revision_proposals: [expect.any(String)],
    });
    const snapshot = await openStore({
      absolutePath: await appRoot(),
      kind: "repository",
      repoId: "R_app",
    }).readSnapshot();
    expect(snapshot.domain.revisionProposals[0]).toMatchObject({
      evidence_ids: [],
      knowledge_id: targetId,
      patch: { rule: "Run the test suite after committing." },
    });
    // The active rule itself is not rewritten.
    expect(
      snapshot.domain.knowledge.find((k) => k.id === targetId),
    ).toMatchObject({
      rule: "Run the test suite before committing.",
      status: "active",
    });
  });

  it("records a conflict between two proposed rules", async () => {
    const context = await setup();
    const targetId = await existing(context, "proposed");
    const result = await contradict(context, targetId);
    expect(result).toMatchObject({
      conflicts: [expect.any(String)],
      created_proposed: [expect.any(String)],
    });
    const projected = await domain(await appRoot());
    expect(projected.conversationConflicts[0]).toMatchObject({
      newer_knowledge_id: (result as { created_proposed: string[] })
        .created_proposed[0],
    });
  });

  it("adds contradicting evidence when the candidate is older", async () => {
    const context = await setup();
    const targetId = await existing(context, "active");
    const result = await contradict(context, targetId, true);
    expect(result).toMatchObject({
      conflicts: [],
      created_proposed: [],
      merged_evidence: [expect.any(String), expect.any(String)],
      revision_proposals: [],
    });
    const projected = await domain(await appRoot());
    expect(
      projected.conversationEvidence.filter(
        (e) => e.knowledge_id === targetId && e.polarity === "contradicts",
      ),
    ).toHaveLength(2);
  });
});

describe("submit and purge", () => {
  it.each(["purge:filter-appended", "purge:compacted"] as const)(
    "M4-AC-050: rejects the whole submit when one member's purge stopped at %s",
    async (checkpoint) => {
      const context = await setup();
      const job = await preparedJob(context, [
        draft({ session_id: "purged-session" }),
        draft(),
      ]);
      // A purge interrupted after the condition is saved: the job is not
      // failed yet, so its lease still holds.
      const interrupted = new ConversationStore(root, {
        checkpoint: (name) => {
          if (name === checkpoint) throw new Error("interrupted");
        },
        clock: () => new Date(now),
        followUp: context.coordinator,
      });
      await expect(
        interrupted.purge({ session_id: "purged-session" }),
      ).rejects.toThrow("interrupted");
      const result = await extract(context, job, {
        // Citing only the member that was not purged changes nothing.
        candidates: [candidate([job.utterances[1]!.id])],
        skip_reason: null,
      });
      expect(result).toEqual({
        skip_reason: "superseded_context",
        state: "skipped",
      });
      const projected = await domain(await appRoot());
      expect(projected.conversationJobs[0]).toMatchObject({
        skip_reason: "superseded_context",
        state: "skipped",
      });
      expect(projected.conversationEvidence).toEqual([]);
      expect(await readdir(join(await appRoot(), "knowledge"))).toEqual([]);
      // M4-AC-049: the rest of the purge still completes.
      await context.conversations.purge(null);
      // The skip is read back from disk after a rebuild (generation >= 1).
      await openStore({
        absolutePath: await appRoot(),
        kind: "repository",
        repoId: "R_app",
      }).reindex();
      expect((await domain(await appRoot())).conversationJobs[0]).toMatchObject(
        { lease_generation: 1, state: "skipped" },
      );
    },
  );

  it("M4-AC-022: purge stage 4 withdraws the evidence of a submit that finished first", async () => {
    const context = await setup();
    await roundTrip(context, (job) => ({
      candidates: [candidate(job.utterances.map((u) => u.id))],
      skip_reason: null,
    }));
    const sessionId = `session-${String(counter - 1)}`;
    await context.conversations.purge({ session_id: sessionId } as never);
    const statuses = (await domain(await appRoot())).conversationEvidence.map(
      (e) => e.status,
    );
    expect(statuses.sort()).toEqual(["active", "withdrawn"]);
  });

  it.each([
    ["accepts", null],
    ["rejects", "purged-session"],
  ] as const)(
    "M4-AC-051: %s a member that only expired, depending on a later condition",
    async (_label, purgedSession) => {
      const context = await setup();
      const old = (offset: number) =>
        new Date(START - 2 * 86_400_000 + offset).toISOString();
      const job = await preparedJob(context, [
        draft({ session_id: "purged-session", timestamp: old(0) }),
        draft({ timestamp: old(1_000) }),
      ]);
      // Retention turns both into tombstones while the lease holds.
      await context.conversations.applyRetention(config({ retentionDays: 1 }));
      expect(
        (await context.conversations.readRecords()).every(
          (record) => record.type === "expired",
        ),
      ).toBe(true);
      if (purgedSession !== null) {
        const interrupted = new ConversationStore(root, {
          checkpoint: (name) => {
            if (name === "purge:filter-appended") throw new Error("stop");
          },
          clock: () => new Date(now),
          followUp: context.coordinator,
        });
        await expect(
          interrupted.purge({ session_id: purgedSession }),
        ).rejects.toThrow("stop");
      }
      const result = await extract(context, job, {
        candidates: [],
        skip_reason: "insufficient_context",
      });
      expect(result).toEqual({
        skip_reason:
          purgedSession === null
            ? "insufficient_context"
            : "superseded_context",
        state: "skipped",
      });
    },
  );
});

describe("assembleConversationInput", () => {
  function record(
    index: number,
    text: string,
    context: string | null,
  ): UtteranceRecord {
    return {
      context: context === null ? null : { text: context, text_digest: "x" },
      flags: [],
      human_confidence: "high",
      project: { kind: "repository", repo_id: "R_app" },
      session_id: `s${String(index)}`,
      source: "claude-code",
      text,
      timestamp: new Date(START + index * 1_000).toISOString(),
      utterance_id: `utt_${String(index).repeat(32)}`,
    } as unknown as UtteranceRecord;
  }

  const options = (maxCharacters: number) => ({
    includeContext: true,
    maxCharacters,
    projectKey: () => "R_app",
  });

  it("drops the oldest contexts first, then the oldest utterances", () => {
    const members = [
      record(1, "a".repeat(10), "x".repeat(10)),
      record(2, "b".repeat(10), "y".repeat(10)),
      record(3, "c".repeat(10), "z".repeat(10)),
    ];
    const contexts = (max: number) => {
      const result = assembleConversationInput(members, options(max));
      return result.state === "ready"
        ? result.utterances.map((u) => [u.id.slice(4, 5), u.context ?? null])
        : result.state;
    };
    expect(contexts(60)).toEqual([
      ["1", "x".repeat(10)],
      ["2", "y".repeat(10)],
      ["3", "z".repeat(10)],
    ]);
    expect(contexts(45)).toEqual([
      ["1", null],
      ["2", null],
      ["3", "z".repeat(10)],
    ]);
    expect(contexts(20)).toEqual([
      ["2", null],
      ["3", null],
    ]);
    expect(contexts(9)).toBe("max_characters_exceeded");
  });
});

describe("rejectConversationCandidate", () => {
  const sent = new Map([
    [
      `utt_${"a".repeat(32)}`,
      { flags: ["paste"], signals: [] } as unknown as UtteranceRecord,
    ],
    [
      `utt_${"b".repeat(32)}`,
      { flags: [], signals: ["x"] } as unknown as UtteranceRecord,
    ],
  ]);
  const base = candidate([`utt_${"b".repeat(32)}`]) as never;

  it.each([
    ["paste-only support", candidate([`utt_${"a".repeat(32)}`])],
    [
      "an alias in a global rule",
      candidate([`utt_${"b".repeat(32)}`], { rule: "In project-1 run tests." }),
    ],
    [
      "a repository name in a global rule",
      candidate([`utt_${"b".repeat(32)}`], { detail: "Seen in octo/app." }),
    ],
    [
      "an unsafe request",
      candidate([`utt_${"b".repeat(32)}`], { rule: "Push with --no-verify." }),
    ],
  ])("rejects %s", (_label, value) => {
    expect(
      rejectConversationCandidate(value as never, {
        global: true,
        properNames: ["octo/app"],
        sent,
      }),
    ).not.toBeNull();
  });

  it("accepts the user's own words", () => {
    expect(
      rejectConversationCandidate(base, {
        global: true,
        properNames: ["octo/app"],
        sent,
      }),
    ).toBeNull();
  });
});
