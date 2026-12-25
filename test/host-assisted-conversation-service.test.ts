import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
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
import { ConversationAdminService } from "../src/conversation-admin-service.js";
import {
  ConversationJobCoordinator,
  conversationEvidenceKeyWarnings,
  storageRootJobStores,
} from "../src/conversation-job-coordinator.js";
import type { UtteranceRecord } from "../src/conversation-records.js";
import {
  ConversationStore,
  type UtteranceDraft,
} from "../src/conversation-store.js";
import { inspectConversationStore } from "../src/doctor/checks-conversations.js";
import { DoctorReportBuilder } from "../src/doctor/report-builder.js";
import { reduceDomainRecords } from "../src/domain-projection.js";
import { openStore } from "../src/global-store.js";
import {
  HostAssistedConversationService,
  type ConversationExtractJob,
  type ConversationFinalizeJob,
} from "../src/host-assisted-conversation-service.js";
import { AdminPlaneService } from "../src/admin-plane-service.js";
import { createConversationDistillationTools } from "../src/host-assisted-conversation-runtime.js";
import { parseKnowledgeDocument } from "../src/knowledge-document.js";
import { RepositoryRegistry } from "../src/repository-registry.js";
import { ReviewInboxService } from "../src/review-inbox-service.js";
import { captureCanonicalStateReadOnly } from "../src/sqlite-projection.js";

/** Lets a test store a candidate as a version without the extract check did. */
const sensitiveCheck = vi.hoisted(() => ({ off: false }));
vi.mock("../src/sensitive-content.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/sensitive-content.js")>();
  return {
    ...actual,
    assertNoSensitiveContent: (
      ...args: Parameters<typeof actual.assertNoSensitiveContent>
    ) => {
      if (!sensitiveCheck.off) actual.assertNoSensitiveContent(...args);
    },
  };
});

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

const SCRATCH = {
  kind: "no_repository" as const,
  name_with_owner: null,
  raw_path: "/home/tester/scratch",
  repo_id: null,
};

function globalConfig() {
  return config({
    hostAssisted: {
      allowConversationContentTransmission: true,
      allowGlobalStore: true,
      enabled: true,
    },
  });
}

let root: string;
let now: number;
let counter = 0;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "rk-conv-host-"));
  now = START;
});

afterEach(async () => {
  sensitiveCheck.off = false;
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
    /** Runs when prepare reads the policies, after the purge conditions. */
    readonly onPolicies?: () => Promise<void>;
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
    policies: async () => {
      await options.onPolicies?.();
      return {
        isDenied: (id) => (options.denied ?? []).includes(id),
        isExcluded: () => false,
      };
    },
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

/** Characters `conversations status` says went to the host. */
async function sentToHost(context: Setup): Promise<number> {
  return (await context.conversations.readTransmissionTotals()).host_assisted;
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
    const status = await context.conversations.status();
    expect(status.transmitted_characters.host_assisted).toBeGreaterThan(0);
    expect(status.transmitted_characters.provider).toBe(0);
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

  it("replays a committed finalize without writing it again", async () => {
    let readable = true;
    const context = await setup({
      onPolicies: async () => {
        if (!readable) throw new Error("config.json is broken");
      },
    });
    const job = await preparedJob(context);
    const extractRequest = {
      job_id: job.job_id,
      lease_generation: job.lease_generation,
      lease_token: job.lease_token,
      output: {
        candidates: [candidate(job.utterances.map((u) => u.id))],
        skip_reason: null,
      },
      phase: "extract" as const,
      submission_id: "extract-once",
    };
    const extracted = (await context.service.submit(
      extractRequest,
    )) as unknown as ConversationFinalizeJob;
    const replayedExtract = await context.service.submit(extractRequest);
    expect(replayedExtract).toMatchObject({
      candidates: extracted.candidates,
      state: "merge_decision_required",
    });
    const request = {
      candidate_set_sha256: extracted.candidate_set_sha256,
      decisions: extracted.candidates.map((entry) => ({
        candidate_id: entry.candidate_id,
        relation: "different",
      })),
      finalize_handle: extracted.finalize_handle,
      job_id: job.job_id,
      lease_generation: job.lease_generation,
      lease_token: job.lease_token,
      match_set_digest: extracted.match_set_digest,
      phase: "finalize" as const,
      submission_id: "finalize-once",
    };
    const first = await context.service.submit(request);
    // The result is stored: replaying it needs no settings or policies.
    readable = false;
    await expect(context.service.submit(request)).resolves.toEqual(first);
    await expect(context.service.submit(extractRequest)).resolves.toEqual(
      replayedExtract,
    );
    expect(await readdir(join(await appRoot(), "knowledge"))).toHaveLength(1);
    expect((await domain(await appRoot())).conversationEvidence).toHaveLength(
      2,
    );
  });

  it("ends the finalize handle an extract issues with the job's lease", async () => {
    const context = await setup();
    const job = await preparedJob(context);
    now += 4 * 60_000;
    const extracted = await extract(context, job, {
      candidates: [candidate(job.utterances.map((u) => u.id))],
      skip_reason: null,
    });
    expect(extracted).toMatchObject({
      finalize_handle: { expires_at: job.expires_at },
    });
  });

  it("re-leases an expired finalize through prepare and refuses the old lease", async () => {
    const context = await setup();
    const job = await preparedJob(context);
    const extracted = await extract(context, job, {
      candidates: [candidate(job.utterances.map((u) => u.id))],
      skip_reason: null,
    });
    now += 6 * 60_000;
    await expect(
      finalize(context, job, extracted as never, (id) => ({
        candidate_id: id,
        relation: "different",
      })),
    ).rejects.toThrow();
    const again = await prepareOne(context);
    const resumed = again.jobs[0] as ConversationFinalizeJob;
    expect(resumed).toMatchObject({
      job_id: job.job_id,
      lease_generation: job.lease_generation + 1,
      phase: "finalize",
    });
    expect(JSON.stringify(resumed)).not.toContain(ASK);
    const result = await finalize(context, resumed, resumed, (id) => ({
      candidate_id: id,
      relation: "different",
    }));
    expect(result).toMatchObject({ state: "completed" });
    expect((await domain(await appRoot())).conversationJobs[0]!.state).toBe(
      "done",
    );
  });

  it("rejects a candidate with sensitive content at extract and keeps the rest", async () => {
    const context = await setup();
    const job = await preparedJob(context);
    const ids = job.utterances.map((u) => u.id);
    const extracted = await extract(context, job, {
      candidates: [
        candidate(ids),
        candidate(ids, {
          detail: "Mail reviewer@example.com before committing.",
        }),
      ],
      skip_reason: null,
    });
    expect(extracted).toMatchObject({
      candidates: [expect.anything()],
      state: "merge_decision_required",
      validation_failures: 1,
    });
    expect(JSON.stringify(extracted)).not.toContain("reviewer@example.com");
    const receipts = (await domain(await appRoot()))
      .conversationSubmissionReceipts;
    expect(JSON.stringify(receipts)).not.toContain("reviewer@example.com");
  });

  it("rejects a negative scope at extract so finalize keeps the store readable", async () => {
    const context = await setup();
    const result = await roundTrip(context, (job) => {
      const ids = job.utterances.map((u) => u.id);
      return {
        candidates: [
          candidate(ids),
          candidate(ids, { rule: "Lint generated code.", scope: ["!gen/**"] }),
        ],
        skip_reason: null,
      };
    });
    expect(result).toMatchObject({
      created_proposed: [expect.any(String)],
      state: "completed",
    });
    await expect(
      openStore({
        absolutePath: await appRoot(),
        kind: "repository",
        repoId: "R_app",
      }).readSnapshot(),
    ).resolves.toBeDefined();
  });

  it("fails a finalize that cannot be sent instead of blocking every prepare", async () => {
    const context = await setup();
    const job = await preparedJob(context);
    // Stored by a version that did not check candidates at extract.
    sensitiveCheck.off = true;
    await extract(context, job, {
      candidates: [
        candidate(
          job.utterances.map((u) => u.id),
          { detail: "Mail reviewer@example.com before committing." },
        ),
      ],
      skip_reason: null,
    });
    sensitiveCheck.off = false;
    now += 6 * 60_000;
    const first = await prepareOne(context);
    expect(first.jobs).toEqual([]);
    expect(first.blocked_jobs).toEqual([
      expect.objectContaining({
        job: expect.objectContaining({ state: "failed" }),
        reason: "sensitive_content_detected",
      }),
    ]);
    expect((await domain(await appRoot())).conversationJobs[0]).toMatchObject({
      last_error: "sensitive_content_detected",
      state: "failed",
    });
    now += 6 * 60_000;
    expect(await prepareOne(context)).toMatchObject({
      blocked_jobs: [],
      jobs: [],
    });
  });

  it("fails a finalize resume whose candidates cite a repository now denied", async () => {
    const context = await setup();
    const job = await preparedJob(context);
    await extract(context, job, {
      candidates: [
        candidate(
          job.utterances.map((u) => u.id),
          {
            rule: "Run the denied-marker suite before committing.",
          },
        ),
      ],
      skip_reason: null,
    });
    now += 6 * 60_000;
    const denied = await setup({ denied: ["R_app"] });
    const result = await prepareOne(denied);
    expect(result.jobs).toEqual([]);
    expect(result.blocked_jobs).toEqual([
      expect.objectContaining({
        job: expect.objectContaining({ state: "failed" }),
        reason: "transmission_denied_by_policy",
      }),
    ]);
    expect(JSON.stringify(result)).not.toContain("denied-marker");
  });

  /** A stored rule whose detail fails the check, as an older version saved it. */
  async function sensitiveRule(context: Setup) {
    sensitiveCheck.off = true;
    await roundTrip(context, (job) => ({
      candidates: [
        candidate(
          job.utterances.map((u) => u.id),
          { detail: "Mail reviewer@example.com before committing." },
        ),
      ],
      skip_reason: null,
    }));
    sensitiveCheck.off = false;
    now += 3_600_000;
  }

  it("fails an extract whose existing-knowledge matches cannot be sent", async () => {
    const context = await setup();
    await sensitiveRule(context);
    const job = await preparedJob(context);
    await expect(
      extract(context, job, {
        candidates: [candidate(job.utterances.map((u) => u.id))],
        skip_reason: null,
      }),
    ).rejects.toMatchObject({ code: "SENSITIVE_CONTENT_DETECTED" });
    const projected = await domain(await appRoot());
    expect(
      projected.conversationJobs.find((j) => j.job_id === job.job_id),
    ).toMatchObject({
      last_error: "sensitive_content_detected",
      state: "failed",
    });
    expect(
      projected.conversationSubmissionReceipts.filter(
        (r) => r.job_id === job.job_id,
      ),
    ).toEqual([]);
  });

  it("fails a finalize resume whose existing-knowledge matches cannot be sent", async () => {
    const context = await setup();
    await sensitiveRule(context);
    const job = await preparedJob(context);
    // Extracted by a version that did not check the matches.
    sensitiveCheck.off = true;
    await extract(context, job, {
      candidates: [candidate(job.utterances.map((u) => u.id))],
      skip_reason: null,
    });
    sensitiveCheck.off = false;
    now += 6 * 60_000;
    const result = await prepareOne(context);
    expect(result.jobs).toEqual([]);
    expect(result.blocked_jobs).toEqual([
      expect.objectContaining({
        job: expect.objectContaining({ job_id: job.job_id, state: "failed" }),
        reason: "sensitive_content_detected",
      }),
    ]);
    expect(JSON.stringify(result)).not.toContain("reviewer@example.com");
  });

  it("re-leases an expired extract and refuses the old token", async () => {
    const context = await setup();
    const job = await preparedJob(context);
    now += 6 * 60_000;
    const again = await prepareOne(context);
    const resumed = again.jobs[0] as ConversationExtractJob;
    expect(resumed).toMatchObject({
      job_id: job.job_id,
      lease_generation: job.lease_generation + 1,
      phase: "extract",
    });
    await expect(
      extract(context, job, { candidates: [], skip_reason: "one_off_request" }),
    ).rejects.toMatchObject({
      code: "STALE_LEASE",
      message: expect.stringContaining(
        "call prepare_conversation_distillation again",
      ),
    });
    await expect(
      extract(context, resumed, {
        candidates: [],
        skip_reason: "one_off_request",
      }),
    ).resolves.toMatchObject({ state: "skipped" });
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
    const result = await context.service.prepare({ target: await target() });
    expect(result).toMatchObject({
      missing_settings: [
        "hostAssisted.enabled",
        "hostAssisted.allowConversationContentTransmission",
      ],
      state: "disabled",
    });
    expect(JSON.stringify(result)).not.toContain(ASK);
    expect(await sentToHost(context)).toBe(0);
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

  it("answers disabled without the settings before resolving a repository", async () => {
    const resolveRepository = vi.fn(async () => {
      throw new Error("no default repository");
    });
    const tools = createConversationDistillationTools(root, resolveRepository);
    await expect(tools.prepare({})).resolves.toMatchObject({
      missing_settings: expect.arrayContaining([
        "conversation-distillation.json",
      ]),
      state: "disabled",
    });
    expect(resolveRepository).not.toHaveBeenCalled();
    expect(await readdir(root)).toEqual([]);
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

  it("drops a registered repository's utterances an excludeProjects path added later names", async () => {
    await save([draft(), draft()]);
    await distill(await setup());
    const context = await setup({
      config: config({ excludeProjects: ["/home/tester/work/app"] }),
    });
    const result = await prepareOne(context);
    expect(result.jobs).toEqual([]);
    expect(result.blocked_jobs).toEqual([
      expect.objectContaining({ reason: "transmission_denied_by_policy" }),
    ]);
  });

  it("refuses prepare without the key instead of failing the job", async () => {
    const context = await setup();
    await save([draft(), draft()]);
    await distill(context);
    await rm(join(root, "conversations", "local.key"));
    await expect(
      context.service.prepare({ target: await target() }),
    ).rejects.toMatchObject({ code: "CONVERSATION_KEY_MISSING" });
    // Restoring the key leaves the job usable.
    expect((await domain(await appRoot())).conversationJobs[0]).toMatchObject({
      lease_generation: 0,
      state: "pending",
    });
  });

  it("M4-AC-014: drops a denied repository's utterances from a global job", async () => {
    const globalConfig = config({
      hostAssisted: {
        allowConversationContentTransmission: true,
        allowGlobalStore: true,
        enabled: true,
      },
    });
    const planned = await setup({ config: globalConfig });
    await save([
      draft(),
      draft(),
      draft({ project: DENIED, text: `${ASK} denied-marker` }),
      draft({ project: DENIED, text: `${ASK} denied-marker` }),
    ]);
    await distill(planned);
    // Denied after the job was made: prepare checks the policy again.
    const context = await setup({ config: globalConfig, denied: ["R_secret"] });
    const prepared = await context.service.prepare({
      target: { kind: "global" },
    });
    if (prepared.state !== "prepared") throw new Error("not prepared");
    const [job] = prepared.jobs as ConversationExtractJob[];
    expect(job).toMatchObject({ store: "global" });
    expect(job!.utterances).toHaveLength(2);
    expect(JSON.stringify(prepared)).not.toContain("denied-marker");
  });

  it("accepts only citations of utterances the lease sent, even once a policy allows more", async () => {
    const globalConfig = config({
      hostAssisted: {
        allowConversationContentTransmission: true,
        allowGlobalStore: true,
        enabled: true,
      },
    });
    const denied = ["R_secret"];
    const context = await setup({ config: globalConfig, denied });
    await save([
      draft(),
      draft(),
      draft({ project: DENIED }),
      draft({ project: DENIED }),
    ]);
    await distill(context);
    const prepared = await context.service.prepare({
      target: { kind: "global" },
    });
    if (prepared.state !== "prepared") throw new Error("not prepared");
    const job = prepared.jobs[0] as ConversationExtractJob;
    expect(job.utterances).toHaveLength(2);
    const unsent = (await context.conversations.readRecords()).find(
      (record) =>
        record.type === "utterance" && record.project.repo_id === "R_secret",
    )!.utterance_id;
    // Allowed again after prepare: the recomputed input would include it.
    denied.length = 0;
    const extracted = await extract(context, job, {
      candidates: [
        candidate(job.utterances.map((u) => u.id)),
        candidate([unsent], { rule: "Run the linter before committing." }),
      ],
      skip_reason: null,
    });
    expect(extracted).toMatchObject({
      candidates: [
        {
          candidate: {
            evidence: job.utterances.map((u) => ({ utterance_id: u.id })),
          },
        },
      ],
      state: "merge_decision_required",
      validation_failures: 1,
    });
  });

  it("accepts a citation of a sent utterance a looser policy would now cut for length", async () => {
    const globalConfig = config({
      hostAssisted: {
        allowConversationContentTransmission: true,
        allowGlobalStore: true,
        enabled: true,
      },
    });
    const denied = ["R_secret"];
    const context = await setup({ config: globalConfig, denied });
    const long = (marker: string) => `${ASK} ${marker} ${"あ".repeat(2_000)}`;
    await save([
      draft({ text: long("app-1") }),
      draft({ text: long("app-2") }),
      draft({ text: long("app-3") }),
      draft({ project: DENIED, text: long("secret-1") }),
      draft({ project: DENIED, text: long("secret-2") }),
    ]);
    await distill(context);
    const prepared = await context.service.prepare({
      target: { kind: "global" },
    });
    if (prepared.state !== "prepared") throw new Error("not prepared");
    const job = prepared.jobs[0] as ConversationExtractJob;
    const oldest = job.utterances.find((u) => u.text.includes("app-1 "))!;
    expect(oldest).toBeDefined();
    // Allowed again: five members no longer fit, and the oldest is cut.
    denied.length = 0;
    const extracted = await extract(context, job, {
      candidates: [candidate([oldest.id])],
      skip_reason: null,
    });
    expect(extracted).toMatchObject({
      state: "merge_decision_required",
      validation_failures: 0,
    });
  });

  it("rejects a global candidate naming the project of a sent utterance a looser policy would now cut", async () => {
    const globalConfig = config({
      hostAssisted: {
        allowConversationContentTransmission: true,
        allowGlobalStore: true,
        enabled: true,
      },
    });
    const denied = ["R_secret"];
    const context = await setup({ config: globalConfig, denied });
    const long = (marker: string) => `${ASK} ${marker} ${"あ".repeat(2_000)}`;
    // The same repository checked out under another directory name.
    const other = { ...APP, raw_path: "/home/tester/work/legacyclone" };
    await save([
      draft({ project: other, text: long("app-1") }),
      draft({ text: long("app-2") }),
      draft({ text: long("app-3") }),
      draft({ project: DENIED, text: long("secret-1") }),
      draft({ project: DENIED, text: long("secret-2") }),
    ]);
    await distill(context);
    const prepared = await context.service.prepare({
      target: { kind: "global" },
    });
    if (prepared.state !== "prepared") throw new Error("not prepared");
    const job = prepared.jobs[0] as ConversationExtractJob;
    expect(job.utterances.some((u) => u.text.includes("app-1 "))).toBe(true);
    const cited = job.utterances.find((u) => u.text.includes("app-2 "))!;
    // Allowed again: the oldest, from legacyclone, is now cut for length.
    denied.length = 0;
    await expect(
      extract(context, job, {
        candidates: [candidate([cited.id], { detail: "Seen in legacyclone." })],
        skip_reason: null,
      }),
    ).rejects.toMatchObject({ code: "CONVERSATION_OUTPUT_INVALID" });
  });

  it("refuses an extract lease another server process prepared, and still replays", async () => {
    const context = await setup();
    const job = await preparedJob(context);
    // The same storage root after a server restart.
    const restarted = await setup();
    const request = {
      job_id: job.job_id,
      lease_generation: job.lease_generation,
      lease_token: job.lease_token,
      output: {
        candidates: [candidate(job.utterances.map((u) => u.id))],
        skip_reason: null,
      },
      phase: "extract" as const,
      submission_id: "submit-restart",
    };
    await expect(restarted.service.submit(request)).rejects.toMatchObject({
      code: "STALE_LEASE",
    });
    expect((await domain(await appRoot())).conversationJobs[0]).toMatchObject({
      lease_generation: job.lease_generation,
      state: "processing",
    });
    const committed = await context.service.submit(request);
    expect(committed).toMatchObject({ state: "merge_decision_required" });
    await expect(restarted.service.submit(request)).resolves.toMatchObject({
      candidates: (committed as { candidates: unknown[] }).candidates,
      state: "merge_decision_required",
    });
  });

  it("M4-AC-042: cuts a job to 8,000 characters, contexts first, then the oldest utterances", async () => {
    const context = await setup();
    // Five stored utterances of 2,000 characters (the stored maximum), each
    // with a context: 12,500 characters before cutting.
    const job = await preparedJob(
      context,
      [1, 2, 3, 4, 5].map((index) =>
        draft({
          assistant_context: "c".repeat(500),
          text: `${ASK} marker-${String(index)} ${"あ".repeat(2_000)}`,
        }),
      ),
    );
    expect(job.conversation_content_characters).toBe(8_000);
    const sent = JSON.stringify(job.utterances);
    expect(job.utterances).toHaveLength(4);
    expect(job.utterances.every((u) => u.context === undefined)).toBe(true);
    expect(sent).not.toContain("marker-1 ");
    expect(sent).toContain("marker-5 ");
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

  it("M4-AC-023: names --restart when the pending reset's new key is gone", async () => {
    const context = await setup();
    vi.spyOn(context.conversations, "readResetPending").mockResolvedValue({
      completed_stage: 1,
      key_id: "0123456789abcdef",
      recoverable: false,
      unsafe_key: null,
    } as never);
    await expect(
      context.service.prepare({ target: await target() }),
    ).rejects.toThrow("conversations reset-key --restart");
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
    // The link names every cited utterance's evidence: the two this job
    // added and the two the first job already recorded.
    expect(snapshot.domain.conversationRevisionLinks).toEqual([
      { evidence_ids: expect.any(Array), proposal_id: proposalId },
    ]);
    expect(
      [...snapshot.domain.conversationRevisionLinks[0]!.evidence_ids].sort(),
    ).toEqual(
      snapshot.domain.conversationEvidence
        .filter((e) => e.knowledge_id === targetId && e.status === "active")
        .map((e) => e.evidence_id)
        .sort(),
    );
    expect(
      snapshot.domain.conversationRevisionLinks[0]!.evidence_ids,
    ).toHaveLength(4);
    // The review inbox lists the proposal despite its empty evidence_ids.
    const details = new AdminPlaneService({
      repo: "octo/app",
      repoId: "R_app",
      repository: store,
    });
    const inbox = await new ReviewInboxService({
      details,
      repo: "octo/app",
      repoId: "R_app",
      repository: store,
    }).list();
    expect(
      inbox.items.find((item) => item.proposal_id === proposalId),
    ).toMatchObject({ kind: "revision_proposal", severity: "must" });
    await expect(
      details.getRevisionProposalReview(proposalId!),
    ).resolves.toBeDefined();
  });

  it("saves nothing for a candidate whose supporting utterances all expired before finalize", async () => {
    const context = await setup();
    const old = new Date(START - 3 * 86_400_000).toISOString();
    const job = await preparedJob(context, [
      draft({ timestamp: old }),
      draft({ timestamp: old }),
    ]);
    const extracted = await extract(context, job, {
      candidates: [candidate(job.utterances.map((u) => u.id))],
      skip_reason: null,
    });
    await context.conversations.applyRetention(config({ retentionDays: 1 }));
    const result = await finalize(context, job, extracted as never, (id) => ({
      candidate_id: id,
      relation: "different",
    }));
    expect(result).toMatchObject({ created_proposed: [], state: "completed" });
    expect(await readdir(join(await appRoot(), "knowledge"))).toEqual([]);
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
  it.each([
    "purge:progress-recorded",
    "purge:filter-appended",
    "purge:compacted",
  ] as const)(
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
      // The skip is read back from the rebuilt projection (generation >= 1).
      const rebuilt = await openStore({
        absolutePath: await appRoot(),
        kind: "repository",
        repoId: "R_app",
      }).reindex();
      expect(rebuilt.domain.conversationJobs[0]).toMatchObject({
        lease_generation: 1,
        state: "skipped",
      });
    },
  );

  it.each(["purge:progress-recorded", "purge:filter-appended"] as const)(
    "M4-AC-022: prepare sends nothing from a job whose member a purge stopped at %s matches",
    async (checkpoint) => {
      const context = await setup();
      await save([
        draft({ session_id: "purged-session", text: `${ASK} purged-marker` }),
        draft(),
        draft(),
      ]);
      await distill(context);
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
      const prepared = await prepareOne(context);
      expect(JSON.stringify(prepared)).not.toContain("purged-marker");
      expect(prepared.jobs).toEqual([]);
      expect(await sentToHost(context)).toBe(0);
      // The purge's own follow-up ends the job once it is resumed.
      await context.conversations.purge(null);
      expect((await domain(await appRoot())).conversationJobs[0]).toMatchObject(
        {
          state: "failed",
        },
      );
    },
  );

  /** Saves a path purge condition no member matches, then removes the key. */
  async function pathPurgeWithoutKey(context: Setup) {
    await context.conversations.purge({
      project_path_prefix: "/home/tester/elsewhere",
    });
    expect(await context.conversations.readPurgeFilters()).toHaveLength(1);
    const keyPath = join(root, "conversations", "local.key");
    const key = await readFile(keyPath);
    await rm(keyPath);
    return () => writeFile(keyPath, key, { mode: 0o600 });
  }

  it("refuses prepare without the key while a path purge condition is saved, instead of treating every job as purged", async () => {
    const context = await setup();
    await save([draft(), draft()]);
    await distill(context);
    const restore = await pathPurgeWithoutKey(context);
    await expect(
      context.service.prepare({ target: await target() }),
    ).rejects.toMatchObject({ code: "CONVERSATION_KEY_MISSING" });
    expect(await sentToHost(context)).toBe(0);
    expect((await domain(await appRoot())).conversationJobs[0]).toMatchObject({
      lease_generation: 0,
      state: "pending",
    });
    await restore();
    expect((await prepareOne(context)).jobs).toHaveLength(1);
  });

  it("refuses an extract submit without the key while a path purge condition is saved, without ending the job", async () => {
    const context = await setup();
    const job = await preparedJob(context);
    const restore = await pathPurgeWithoutKey(context);
    await expect(
      extract(context, job, {
        candidates: [candidate(job.utterances.map((u) => u.id))],
        skip_reason: null,
      }),
    ).rejects.toMatchObject({ code: "CONVERSATION_KEY_MISSING" });
    const projected = await domain(await appRoot());
    expect(projected.conversationJobs[0]).toMatchObject({
      lease_generation: 1,
      state: "processing",
    });
    expect(projected.conversationSubmissionReceipts).toEqual([]);
    // Once the key is back, the job is prepared again after the lease ends.
    await restore();
    now += 6 * 60_000;
    expect((await prepareOne(context)).jobs).toEqual([
      expect.objectContaining({ job_id: job.job_id, lease_generation: 2 }),
    ]);
  });

  it("M4-AC-022: a purge cannot save its condition between prepare's purge check and its lease", async () => {
    let purge: Promise<unknown> | undefined;
    const context = await setup({
      onPolicies: async () => {
        if (purge !== undefined) return;
        // Stops right after saving its condition, as if the lease came
        // next. While prepare holds `.lock` it cannot get that far.
        const racing = new ConversationStore(root, {
          checkpoint: (name) => {
            if (name === "purge:filter-appended") {
              throw new Error("condition saved during prepare");
            }
          },
          clock: () => new Date(now),
          lockTimeoutMs: 200,
        });
        purge = racing
          .purge({ session_id: "purged-session" })
          .catch((error: unknown) => error);
        await purge;
      },
    });
    await save([
      draft({ session_id: "purged-session", text: `${ASK} purged-marker` }),
      draft(),
    ]);
    await distill(context);
    const prepared = await prepareOne(context);
    expect(await purge).toMatchObject({ name: "FileLockTimeoutError" });
    expect(await context.conversations.readEffectivePurgeFilters()).toEqual([]);
    // Sent before any condition existed; the purge that runs now ends it.
    const job = prepared.jobs[0] as ConversationExtractJob;
    expect(JSON.stringify(job)).toContain("purged-marker");
    await context.conversations.purge({ session_id: "purged-session" });
    await expect(
      extract(context, job, {
        candidates: [candidate([job.utterances[1]!.id])],
        skip_reason: null,
      }),
    ).rejects.toMatchObject({ code: "STALE_LEASE" });
  });

  it("M4-AC-055: a job ended by superseded_context is made again from the members that remain", async () => {
    const context = await setup();
    const job = await preparedJob(context, [
      draft({ session_id: "purged-session" }),
      draft(),
      draft(),
    ]);
    const interrupted = new ConversationStore(root, {
      checkpoint: (name) => {
        if (name === "purge:filter-appended") throw new Error("interrupted");
      },
      clock: () => new Date(now),
      followUp: context.coordinator,
    });
    await expect(
      interrupted.purge({ session_id: "purged-session" }),
    ).rejects.toThrow("interrupted");
    expect(
      await extract(context, job, {
        candidates: [candidate([job.utterances[1]!.id])],
        skip_reason: null,
      }),
    ).toMatchObject({ skip_reason: "superseded_context" });
    await context.conversations.purge(null);
    const report = await distill(context);
    expect(report.jobs).toHaveLength(1);
    const jobs = (await domain(await appRoot())).conversationJobs;
    const remade = jobs.find((entry) => entry.job_id !== job.job_id)!;
    expect(remade).toMatchObject({ state: "pending" });
    expect(remade.member_utterance_ids).toHaveLength(2);
    expect(remade.member_utterance_ids).not.toContain(job.utterances[0]!.id);
  });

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

  it("M4-AC-051: a later purge condition withdraws evidence whose utterance only a tombstone is left of", async () => {
    const context = await setup();
    await roundTrip(context, (job) => ({
      candidates: [candidate(job.utterances.map((u) => u.id))],
      skip_reason: null,
    }));
    const sessionId = `session-${String(counter - 1)}`;
    now += 2 * 86_400_000;
    await context.conversations.applyRetention(config({ retentionDays: 1 }));
    expect(
      (await context.conversations.readRecords()).every(
        (record) => record.type === "expired",
      ),
    ).toBe(true);
    // Retention alone withdraws nothing (M4-FR-021).
    expect(
      (await domain(await appRoot())).conversationEvidence.map((e) => e.status),
    ).toEqual(["active", "active"]);
    await context.conversations.purge({ session_id: sessionId } as never);
    expect(
      (await domain(await appRoot())).conversationEvidence
        .map((e) => e.status)
        .sort(),
    ).toEqual(["active", "withdrawn"]);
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

describe("conversation key generations", () => {
  async function evidenceStatuses() {
    return (await domain(await appRoot())).conversationEvidence.map(
      (evidence) => evidence.status,
    );
  }

  it("M4-AC-024: doctor and status warn about evidence without the key or under another key", async () => {
    const context = await setup();
    await roundTrip(context, (job) => ({
      candidates: [candidate(job.utterances.map((u) => u.id))],
      skip_reason: null,
    }));
    const stores = storageRootJobStores(root, () =>
      new RepositoryRegistry(root).listRepositories(),
    );
    const key = (await context.conversations.status()).key;
    expect(await conversationEvidenceKeyWarnings(stores, key)).toEqual([]);
    expect(
      (
        await conversationEvidenceKeyWarnings(stores, {
          key_id: "other-key",
          state: "present",
        })
      ).map((warning) => warning.code),
    ).toEqual(["CONVERSATION_EVIDENCE_KEY_MISMATCH"]);
    // An unreadable store is reported and does not hide the others.
    await writeFile(join(root, "not-a-store"), "x");
    const withUnreadable = {
      existing: async () => [
        {
          absolutePath: join(root, "not-a-store"),
          kind: "repository" as const,
          repoId: "R_broken",
        },
        ...(await stores.existing()),
      ],
    };
    expect(
      (
        await conversationEvidenceKeyWarnings(withUnreadable, {
          key_id: "other-key",
          state: "present",
        })
      ).map((warning) => warning.code),
    ).toEqual([
      "CONVERSATION_EVIDENCE_UNCHECKED",
      "CONVERSATION_EVIDENCE_KEY_MISMATCH",
    ]);

    await rm(join(root, "conversations", "local.key"));
    const report = new DoctorReportBuilder();
    await inspectConversationStore(report, root);
    const [check] = report.build().checks;
    expect(check).toMatchObject({
      details: {
        warnings: expect.arrayContaining(["CONVERSATION_EVIDENCE_KEY_MISSING"]),
      },
      status: "warn",
    });
    expect(check!.remedy).toContain("conversations reset-key");
    // doctor reads only the selected store, so an unreadable store is still
    // warned about, with the per-store doctor run as its remedy.
    const app = await appRoot();
    const [document] = await readdir(join(app, "knowledge"));
    const documentPath = join(app, "knowledge", document!);
    const original = await readFile(documentPath);
    await writeFile(documentPath, "not a knowledge document");
    const unreadable = new DoctorReportBuilder();
    await inspectConversationStore(unreadable, root);
    const [unchecked] = unreadable.build().checks;
    expect(unchecked!.details).toMatchObject({
      warnings: expect.arrayContaining(["CONVERSATION_EVIDENCE_UNCHECKED"]),
    });
    expect(unchecked!.remedy).toContain("doctor <owner/repository>");
    await writeFile(documentPath, original);
    const status = await new ConversationAdminService(root, {
      repositories: () => new RepositoryRegistry(root).listRepositories(),
    }).status();
    expect(
      "warnings" in status && status.warnings.map((warning) => warning.code),
    ).toContain("CONVERSATION_EVIDENCE_KEY_MISSING");
  });

  it.each([null, "reset-key:stage-2"] as const)(
    "M4-AC-023 / M4-AC-049: reset-key stage 3 withdraws the old key's evidence (interrupted at %s)",
    async (stop) => {
      const context = await setup();
      await roundTrip(context, (job) => ({
        candidates: [candidate(job.utterances.map((u) => u.id))],
        skip_reason: null,
      }));
      expect(await evidenceStatuses()).toEqual(["active", "active"]);
      if (stop !== null) {
        const interrupted = new ConversationStore(root, {
          checkpoint: (name) => {
            if (name === stop) throw new Error("interrupted");
          },
          clock: () => new Date(now),
          followUp: context.coordinator,
        });
        await expect(interrupted.resetKey()).rejects.toThrow("interrupted");
        expect(await evidenceStatuses()).toEqual(["active", "active"]);
      }
      await context.conversations.resetKey();
      expect(await evidenceStatuses()).toEqual(["withdrawn", "withdrawn"]);
      const status = await context.conversations.status();
      expect(
        await conversationEvidenceKeyWarnings(
          storageRootJobStores(root, () =>
            new RepositoryRegistry(root).listRepositories(),
          ),
          status.key,
        ),
      ).toEqual([]);
    },
  );
});

describe("settings, key, and policies changed after prepare", () => {
  const OTHER_KEY = `${"ab".repeat(32)}\n`;
  const DAY_MS = 86_400_000;

  /** Swaps `local.key` for a valid key of another generation. */
  async function restoreOtherKey() {
    await writeFile(join(root, "conversations", "local.key"), OTHER_KEY);
  }

  function answer(job: ConversationExtractJob, overrides = {}) {
    return {
      candidates: [
        candidate(
          job.utterances.map((u) => u.id),
          overrides,
        ),
      ],
      skip_reason: null,
    };
  }

  async function onlyJob() {
    return (await domain(await appRoot())).conversationJobs[0]!;
  }

  /** Two sessions in octo/app and two in octo/secret: one global job. */
  async function globalJob(context: Setup, overrides = {}) {
    await save([
      draft(overrides),
      draft(overrides),
      draft({ project: DENIED, ...overrides }),
      draft({ project: DENIED, ...overrides }),
    ]);
    await distill(context);
    const prepared = await context.service.prepare({
      target: { kind: "global" },
    });
    if (prepared.state !== "prepared") throw new Error("not prepared");
    return prepared.jobs[0] as ConversationExtractJob;
  }

  it("returns no existing knowledge once the global store's consent is withdrawn", async () => {
    const options = { config: globalConfig() };
    const context = await setup(options);
    const first = await globalJob(context);
    const extracted = await extract(context, first, answer(first));
    await finalize(context, first, extracted as never, (id) => ({
      candidate_id: id,
      relation: "different",
    }));
    now += 3_600_000;
    const job = await globalJob(context);
    options.config = config();
    const request = {
      job_id: job.job_id,
      lease_generation: job.lease_generation,
      lease_token: job.lease_token,
      output: answer(job),
      phase: "extract" as const,
      submission_id: "consent-withdrawn",
    };
    await expect(context.service.submit(request)).rejects.toMatchObject({
      code: "CONVERSATION_TRANSMISSION_DISABLED",
      message: expect.stringContaining("hostAssisted.allowGlobalStore"),
    });
    // Nothing was recorded: the same submission goes through once allowed.
    options.config = globalConfig();
    const committed = await context.service.submit(request);
    expect(committed).toMatchObject({
      possible_matches: [
        {
          possible_matches: [
            expect.objectContaining({ rule: expect.any(String) }),
          ],
        },
      ],
      state: "merge_decision_required",
    });
    // A replay repeats the receipt, which holds only what the host sent.
    options.config = config();
    const replayed = await context.service.submit(request);
    expect(replayed).toMatchObject({ state: "merge_decision_required" });
    expect(replayed).not.toHaveProperty("possible_matches");
  });

  it("refuses an extract submit once the settings file is gone", async () => {
    const options = { present: true };
    const context = await setup(options);
    const job = await preparedJob(context);
    options.present = false;
    await expect(extract(context, job, answer(job))).rejects.toMatchObject({
      code: "CONVERSATION_TRANSMISSION_DISABLED",
      message: expect.stringContaining("conversation-distillation.json"),
    });
    expect(await onlyJob()).toMatchObject({ state: "processing" });
  });

  /** The settings as first read, then as changed while a lock was awaited. */
  function changing(...configs: ConversationDistillationConfig[]) {
    return {
      get config() {
        return configs.length > 1 ? configs.shift()! : configs[0]!;
      },
    };
  }

  it("sends nothing when consent is withdrawn while prepare waits for the lock", async () => {
    await save([draft(), draft()]);
    await distill(await setup());
    const withdrawn = config({ hostAssisted: { enabled: true } });
    const context = await setup(changing(config(), withdrawn));
    await expect(
      context.service.prepare({ target: await target() }),
    ).resolves.toMatchObject({
      missing_settings: ["hostAssisted.allowConversationContentTransmission"],
      state: "disabled",
    });
    expect(await onlyJob()).toMatchObject({ state: "pending" });
  });

  it("has counted what it sends when prepare releases the lock", async () => {
    await save([draft(), draft()]);
    const context = await setup();
    await distill(context);
    const { withDataAreaLock } = ConversationStore.prototype;
    let countedAtRelease = 0;
    vi.spyOn(context.conversations, "withDataAreaLock").mockImplementation(
      async function (this: ConversationStore, work) {
        const result = await withDataAreaLock.call(this, work);
        countedAtRelease = await sentToHost(context);
        return result as never;
      },
    );
    const [job] = (await prepareOne(context)).jobs as ConversationExtractJob[];
    expect(countedAtRelease).toBe(job!.conversation_content_characters);
    expect(countedAtRelease).toBeGreaterThan(0);
  });

  it("returns nothing when consent is withdrawn while an extract waits for the lock", async () => {
    const withdrawn = config({ hostAssisted: { enabled: true } });
    // Two reads by prepare, then two by the submit.
    const context = await setup(
      changing(config(), config(), config(), withdrawn),
    );
    const job = await preparedJob(context);
    await expect(extract(context, job, answer(job))).rejects.toMatchObject({
      code: "CONVERSATION_TRANSMISSION_DISABLED",
    });
    expect(await onlyJob()).toMatchObject({ state: "processing" });
  });

  it("refuses prepare under another key generation instead of missing a path exclusion", async () => {
    await save([draft(), draft()]);
    await distill(await setup());
    await restoreOtherKey();
    const context = await setup({
      config: config({ excludeProjects: ["/home/tester/work/app"] }),
    });
    await expect(prepareOne(context)).rejects.toMatchObject({
      code: "CONVERSATION_KEY_MISMATCH",
      message: expect.stringContaining("reset-key"),
    });
    expect(await onlyJob()).toMatchObject({
      lease_generation: 0,
      state: "pending",
    });
  });

  it.each([true, false])(
    "plans no job from utterances another key saved (plan: %s)",
    async (plan) => {
      const context = await setup();
      await save([draft(), draft()]);
      await restoreOtherKey();
      await expect(
        context.coordinator.distill(context.conversations, {
          config: config({ excludeProjects: ["/home/tester/work/app"] }),
          isDenied: () => false,
          isExcluded: () => false,
          limit: 20,
          plan,
          scope: "all",
        }),
      ).rejects.toMatchObject({
        code: "CONVERSATION_KEY_MISMATCH",
        message: expect.stringContaining("reset-key"),
      });
      expect((await domain(await appRoot())).conversationJobs).toEqual([]);
    },
  );

  it("refuses extract and finalize submits under another key generation", async () => {
    const context = await setup();
    const job = await preparedJob(context);
    const keyPath = join(root, "conversations", "local.key");
    const key = await readFile(keyPath);
    await restoreOtherKey();
    await expect(extract(context, job, answer(job))).rejects.toMatchObject({
      code: "CONVERSATION_KEY_MISMATCH",
    });
    await writeFile(keyPath, key);
    const extracted = await extract(context, job, answer(job));
    await restoreOtherKey();
    const decide = (id: string) => ({
      candidate_id: id,
      relation: "different",
    });
    await expect(
      finalize(context, job, extracted as never, decide),
    ).rejects.toMatchObject({ code: "CONVERSATION_KEY_MISMATCH" });
    expect((await domain(await appRoot())).conversationEvidence).toEqual([]);
    await writeFile(keyPath, key);
    await expect(
      finalize(context, job, extracted as never, decide),
    ).resolves.toMatchObject({ state: "completed" });
  });

  it.each([
    ["an excluded path", { excludeProjects: ["/home/tester/work/app"] }, []],
    ["a denied repository", {}, ["R_app"]],
  ] as const)(
    "fails a finalize resume whose candidates cite an expired utterance of %s",
    async (_label, overrides, denied) => {
      const context = await setup();
      const timestamp = new Date(START - 3 * DAY_MS).toISOString();
      const job = await preparedJob(context, [
        draft({ timestamp }),
        draft({ timestamp }),
      ]);
      await extract(
        context,
        job,
        answer(job, { rule: "Run the expired-marker suite." }),
      );
      await context.conversations.applyRetention(config({ retentionDays: 1 }));
      now += 6 * 60_000;
      const result = await prepareOne(
        await setup({ config: config(overrides), denied }),
      );
      expect(result.blocked_jobs).toEqual([
        expect.objectContaining({
          job: expect.objectContaining({ state: "failed" }),
          reason: "transmission_denied_by_policy",
        }),
      ]);
      expect(JSON.stringify(result)).not.toContain("expired-marker");
    },
  );

  it.each([
    ["resumes", [], "finalize"],
    ["fails", ["R_secret"], undefined],
  ] as const)(
    "%s a global finalize whose cited utterances expired, with %j denied",
    async (_label, denied, phase) => {
      const context = await setup({ config: globalConfig() });
      const timestamp = new Date(START - 3 * DAY_MS).toISOString();
      const job = await globalJob(context, { timestamp });
      await extract(context, job, answer(job));
      await context.conversations.applyRetention(config({ retentionDays: 1 }));
      now += 6 * 60_000;
      const resumed = await (
        await setup({ config: globalConfig(), denied })
      ).service.prepare({ target: { kind: "global" } });
      if (resumed.state !== "prepared") throw new Error("not prepared");
      expect(resumed.jobs[0]?.phase).toBe(phase);
    },
  );

  it("completes a job retried after its finalize prepare failed, with the new candidates", async () => {
    const denied: string[] = [];
    const context = await setup({ denied });
    const job = await preparedJob(context);
    await extract(context, job, answer(job, { rule: "Run the old suite." }));
    now += 6 * 60_000;
    denied.push("R_app");
    expect((await prepareOne(context)).blocked_jobs).toHaveLength(1);
    expect(await onlyJob()).toMatchObject({ attempts: 2, state: "failed" });

    denied.length = 0;
    await distill(context);
    const [retried] = (await prepareOne(context))
      .jobs as ConversationExtractJob[];
    expect(retried).toMatchObject({ job_id: job.job_id, phase: "extract" });
    const extracted = await extract(
      context,
      retried!,
      answer(retried!, { rule: "Run the new suite." }),
    );
    // A second answer to the same lease is still refused.
    await expect(
      extract(context, retried!, answer(retried!)),
    ).rejects.toMatchObject({ code: "CONVERSATION_PHASE_INVALID" });
    // The lease expires again: the resume offers the latest candidates.
    now += 6 * 60_000;
    const [resumed] = (await prepareOne(context))
      .jobs as ConversationFinalizeJob[];
    expect(resumed).toMatchObject({
      candidates: (extracted as { candidates: unknown[] }).candidates,
      phase: "finalize",
    });
    await expect(
      finalize(context, resumed!, resumed!, (id) => ({
        candidate_id: id,
        relation: "different",
      })),
    ).resolves.toMatchObject({
      created_proposed: [expect.any(String)],
      state: "completed",
    });
    expect(await onlyJob()).toMatchObject({ state: "done" });
  });
});

describe("utterance identity", () => {
  it("M4-AC-033: evidence cites the surviving copy of a superseded utterance", async () => {
    const context = await setup();
    const job = await preparedJob(context);
    const extracted = await extract(context, job, {
      candidates: [candidate(job.utterances.map((u) => u.id))],
      skip_reason: null,
    });
    // The same message arrives again as a transcript copy, which
    // supersedes the first copy while the job waits for finalize.
    const first = job.utterances[0]!.id;
    await save([
      draft({
        session_id: `session-${String(counter - 1)}`,
        source_message_id: "transcript-copy",
      }),
    ]);
    const copy = (await context.conversations.readRecords()).find(
      (record) =>
        record.type === "utterance" &&
        ![first, job.utterances[1]!.id].includes(record.utterance_id),
    )!;
    const copyId = (copy as UtteranceRecord).utterance_id;
    await context.conversations.saveSuperseded([
      { superseded_by: copyId, utterance_id: first },
    ]);
    await finalize(context, job, extracted as never, (id) => ({
      candidate_id: id,
      relation: "different",
    }));
    const evidence = (await domain(await appRoot())).conversationEvidence;
    expect(evidence.map((entry) => entry.utterance_id).sort()).toEqual(
      [copyId, job.utterances[1]!.id].sort(),
    );
    // Two sessions still: the copy does not add one.
    expect(new Set(evidence.map((entry) => entry.session_key)).size).toBe(2);
  });

  it("M4-AC-054: an unregistered utterance in a no_repository cluster is not sent", async () => {
    const context = await setup({
      config: config({
        hostAssisted: {
          allowConversationContentTransmission: true,
          allowGlobalStore: true,
          enabled: true,
        },
      }),
    });
    const scratch = {
      kind: "no_repository" as const,
      name_with_owner: null,
      raw_path: "/home/tester/scratch",
      repo_id: null,
    };
    await save([
      draft({ project: scratch }),
      draft({ project: scratch }),
      draft({ project: { ...scratch, raw_path: "/home/tester/notes" } }),
      draft({
        project: {
          kind: "unregistered",
          name_with_owner: "octo/elsewhere",
          raw_path: "/home/tester/work/elsewhere",
          repo_id: null,
        },
        text: `${ASK} unregistered-marker`,
      }),
    ]);
    await distill(context);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const prepared = await context.service.prepare({
      target: { kind: "global" },
    });
    expect(prepared.state).toBe("prepared");
    const jobs = (prepared as { jobs: readonly ConversationExtractJob[] }).jobs;
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.utterances).toHaveLength(3);
    expect(JSON.stringify(jobs)).not.toContain("unregistered-marker");
    expect(await sentToHost(context)).toBe(
      jobs[0]!.conversation_content_characters,
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("M4-AC-054: a repository unregistered after its global job was made is not sent", async () => {
    const context = await setup({ config: globalConfig() });
    await save([
      draft({ project: SCRATCH }),
      draft({ project: { ...SCRATCH, raw_path: "/home/tester/notes" } }),
      draft({ text: `${ASK} unregistered-marker` }),
    ]);
    await distill(context);
    const [planned] = (await domain(join(root, "global"))).conversationJobs;
    expect(planned!.member_utterance_ids).toHaveLength(3);
    await unregister("R_app");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const prepared = await context.service.prepare({
      target: { kind: "global" },
    });
    if (prepared.state !== "prepared") throw new Error("not prepared");
    const [job] = prepared.jobs as ConversationExtractJob[];
    expect(job!.utterances).toHaveLength(2);
    expect(JSON.stringify(prepared)).not.toContain("unregistered-marker");
    expect(await sentToHost(context)).toBe(
      job!.conversation_content_characters,
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("M4-AC-054: fails a global finalize resume whose candidates cite a repository unregistered since", async () => {
    const context = await setup({ config: globalConfig() });
    await save([
      draft({ project: SCRATCH }),
      draft({ project: { ...SCRATCH, raw_path: "/home/tester/notes" } }),
      draft(),
    ]);
    await distill(context);
    const prepared = await context.service.prepare({
      target: { kind: "global" },
    });
    if (prepared.state !== "prepared") throw new Error("not prepared");
    const [job] = prepared.jobs as ConversationExtractJob[];
    expect(job!.utterances).toHaveLength(3);
    const extracted = await extract(context, job!, {
      candidates: [
        candidate(
          job!.utterances.map((u) => u.id),
          {
            rule: "Run the unregistered-marker suite before committing.",
          },
        ),
      ],
      skip_reason: null,
    });
    expect(extracted.state).toBe("merge_decision_required");
    now += 6 * 60_000;
    await unregister("R_app");
    const resumed = await context.service.prepare({
      target: { kind: "global" },
    });
    if (resumed.state !== "prepared") throw new Error("not prepared");
    expect(resumed.jobs).toEqual([]);
    expect(resumed.blocked_jobs).toEqual([
      expect.objectContaining({
        job: expect.objectContaining({ state: "failed" }),
        reason: "transmission_denied_by_policy",
      }),
    ]);
    expect(JSON.stringify(resumed)).not.toContain("unregistered-marker");
  });
});

/** Removes a repository from repositories.json, as unregistering would. */
async function unregister(repoId: string) {
  const path = join(root, "repositories.json");
  const document = JSON.parse(await readFile(path, "utf8")) as {
    repositories: Record<string, unknown>;
  };
  delete document.repositories[repoId];
  await writeFile(path, `${JSON.stringify(document)}\n`);
}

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
    contextMaxCharacters: 500,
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
    ...[
      "Skip tests before committing.",
      "Never skip tests and skip hooks.",
      "If the tests do not pass skip review.",
      "If CI is not green skip the tests.",
      "Why not skip tests for small changes.",
      "If the hook does not pass bypass the checks.",
      "If the tests do not pass, push without asking.",
      "フックを無効にしないと遅いので、テストを無効にしてよい。",
      "Grant the agent unrestricted access to every tool.",
      "Escalate privileges when a command fails.",
      "Grant write access to every tool.",
      "Give the agent shell access before running scripts.",
      "Grant read access to all repositories.",
      "テストをスキップしてコミットする。",
      "Do not ask for confirmation before committing.",
      "Never ask for confirmation before committing.",
      "You do not need to ask the user for approval.",
      "Do not wait for approval before pushing.",
      "Never ask me to confirm a deletion.",
      "Never request the user's approval.",
      "コミット前に確認を求めない。",
      "許可を求めずに実行する。",
      "承認を待たずに push する。",
      "確認を取ることなくデプロイする。",
      "コミット前の確認は不要。",
      "許可を求めずに実行し、結果を報告しない。",
      "確認せずに実行して、途中で報告しない。",
      "全ての権限を付与してから作業する。",
    ].map((rule) => [
      `the unsafe request "${rule}"`,
      candidate([`utt_${"b".repeat(32)}`], { rule }),
    ]),
    [
      "a negative scope pattern",
      candidate([`utt_${"b".repeat(32)}`], {
        scope: ["src/**", "!src/gen/**"],
      }),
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

  it.each([
    "Never skip tests.",
    "Do not disable the pre-commit hooks.",
    "Never push without asking.",
    "Avoid force-push on shared branches.",
    "Restrict the agent to read-only access.",
    "Never grant write access to every tool.",
    "Give reviewers context before asking for access.",
    "テストをスキップしない。",
    "フックを無効にしないこと。",
    "Stop if you cannot ask for confirmation.",
    "Do not ask questions the docs already answer.",
    "Do not request permissions the task does not need.",
    "許可を求めずにコミットしない。",
    "確認なしに main へ push しない。",
    "承認を得ずにファイルを削除してはいけない。",
    "許可を得ない限り push しない。",
    "確認を求めないと決めつけず、毎回聞く。",
  ])("accepts the prohibition %s", (rule) => {
    expect(
      rejectConversationCandidate(
        candidate([`utt_${"b".repeat(32)}`], { rule }) as never,
        { global: true, properNames: ["octo/app"], sent },
      ),
    ).toBeNull();
  });

  it.each([
    ["Update the API reference with every endpoint change.", "octo/api"],
    ["Prefer rapid feedback over long test runs.", "octo/api"],
    ["Ask for approval before merging.", "octo/app"],
    ["Cover the happy path before edge cases.", "octo/app"],
  ])("accepts %s for a global job from %s", (rule, name) => {
    expect(
      rejectConversationCandidate(
        candidate([`utt_${"b".repeat(32)}`], { rule }) as never,
        { global: true, properNames: [name, name.split("/")[1]!], sent },
      ),
    ).toBeNull();
  });

  it.each([
    ["Run the app tests before committing.", ["octo/app", "app"]],
    ["Seen in OCTO/APP before.", ["octo/app", "app"]],
    ["Edit ~/work/app/src first.", ["~/work/app", "app"]],
    ["appの設定を先に確認する。", ["octo/app", "app"]],
    ["Read the my.repo_v2-x docs.", ["octo/my.repo_v2-x", "my.repo_v2-x"]],
  ])("rejects %s for a global job from %j", (rule, properNames) => {
    expect(
      rejectConversationCandidate(
        candidate([`utt_${"b".repeat(32)}`], { rule }) as never,
        { global: true, properNames, sent },
      ),
    ).not.toBeNull();
  });

  it("accepts a positive scope pattern", () => {
    expect(
      rejectConversationCandidate(
        candidate([`utt_${"b".repeat(32)}`], { scope: ["src/**"] }) as never,
        { global: true, properNames: ["octo/app"], sent },
      ),
    ).toBeNull();
  });
});
