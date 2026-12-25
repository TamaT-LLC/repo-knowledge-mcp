import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { renderReviewInboxItem } from "../src/cli-render.js";
import { executeReviewSession } from "../src/cli-review-session.js";
import type { CliReviewOperations } from "../src/cli-types.js";
import { initializeStorage, updateRepoKnowledgeConfig } from "../src/config.js";
import { ConversationAdminService } from "../src/conversation-admin-service.js";
import {
  CONVERSATION_CONFIG_FILE_NAME,
  loadConversationThresholds,
} from "../src/conversation-config.js";
import {
  CONVERSATION_EVIDENCE_EVENTS_FILE,
  type ConversationEvidence,
} from "../src/conversation-evidence.js";
import {
  createConversationReviewRuntime,
  openGlobalReview,
} from "../src/conversation-review-runtime.js";
import {
  AdminPlaneService,
  createDomainId,
  KnowledgeReadService,
} from "../src/experimental.js";
import { StatsOutputSchema } from "../src/mcp-server.js";
import {
  type ReviewInboxItem,
  ReviewInboxService,
} from "../src/review-inbox-service.js";
import { StatsReadService } from "../src/stats-read-service.js";
import {
  APP,
  CONVERSATION_CONFIG,
  type ConversationDistillationHarness,
  createConversationDistillationHarness,
  GLOBAL,
  LIB,
} from "./support/conversation-distillation-harness.js";

/** Close enough to the harness's default text to join its cluster. */
const said = (note: string) =>
  `Run the test suite before every commit, always. ${note}`;
const T0 = "2026-11-01T00:00:00.000Z";
const CONVERSATION_ORIGIN = { source: "conversation", type: "distilled" };

let root: string;
let harness: ConversationDistillationHarness;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "rk-conversation-review-"));
  harness = await createConversationDistillationHarness(root);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(root, { force: true, recursive: true });
});

/** Written where the commands read their settings. */
async function writeSettings(settings: Record<string, unknown> = {}) {
  await writeFile(
    join(root, CONVERSATION_CONFIG_FILE_NAME),
    JSON.stringify({ ...CONVERSATION_CONFIG, ...settings }),
    { mode: 0o600 },
  );
}

async function appendRecord(storeId: string, type: string, payload: unknown) {
  await writeFile(
    join(harness.storeRoot(storeId), CONVERSATION_EVIDENCE_EVENTS_FILE),
    `${JSON.stringify({
      payload,
      record_id: createDomainId("event"),
      record_type: type,
      recorded_at: T0,
      schema_version: 1,
      transaction_id: createDomainId("transaction"),
    })}\n`,
    { flag: "a", mode: 0o600 },
  );
}

function minutes(value: number): string {
  return new Date(Date.parse(T0) + value * 60_000).toISOString();
}

/** Evidence of session `session`; the utterance itself is not stored. */
function evidenceOf(
  knowledgeId: string,
  session: number,
  overrides: Partial<ConversationEvidence> = {},
): ConversationEvidence {
  return {
    evidence_id: createDomainId("evidence"),
    human_tier: "human",
    key_id: "0".repeat(16),
    knowledge_id: knowledgeId,
    observed_at: minutes(session * 60),
    polarity: "supports",
    project_key: "R_app",
    session_key: `ses_${String(session).padStart(32, "0")}`,
    session_kind: "real",
    signals: [],
    source: "claude-code",
    status: "active",
    utterance_id: `utt_${createDomainId("event")
      .slice(-26)
      .toLowerCase()
      .padEnd(32, "0")
      .replaceAll(/[^0-9a-f]/gu, "a")}`,
    ...overrides,
  };
}

async function addEvidence(
  storeId: string,
  ...items: readonly ConversationEvidence[]
) {
  for (const item of items) {
    await appendRecord(storeId, "ConversationEvidenceCreated", item);
  }
}

function conversationRule(
  storeId: string,
  fields: Record<string, unknown> = {},
) {
  return harness.writeRule(storeId, {
    origin: CONVERSATION_ORIGIN,
    status: "proposed",
    ...fields,
  });
}

function repositoryReview(
  project: typeof APP | typeof LIB = APP,
): CliReviewOperations {
  const { deprecateRule, readerFor } = createConversationReviewRuntime(root);
  const identity = {
    repo: project.name_with_owner,
    repoId: project.repo_id,
    repository: harness.store(project.repo_id),
  };
  const admin = new AdminPlaneService(identity);
  const inbox = new ReviewInboxService({
    ...identity,
    conversations: readerFor(project.repo_id),
    details: admin,
  });
  return {
    admin,
    deprecateRule,
    reviewInbox: (request) => inbox.list(request),
  };
}

async function items(
  review:
    | CliReviewOperations
    | Promise<CliReviewOperations> = repositoryReview(),
): Promise<readonly ReviewInboxItem[]> {
  return (await (await review).reviewInbox()).items;
}

function render(item: ReviewInboxItem | undefined, repo = "octo/app"): string {
  if (item === undefined) throw new Error("no item");
  return renderReviewInboxItem(
    { item, repo, totalCount: 1 },
    { edited: 0, resolved: 0, skipped: 0 },
  );
}

async function status(storeId: string, id: string) {
  return (await harness.store(storeId).readSnapshot()).domain.knowledge.find(
    (knowledge) => knowledge.id === id,
  )?.status;
}

describe("held rules (design: 保留)", () => {
  const strong = ["explicit_future", "after_reject"];
  const pseudo = { session_kind: "pseudo" } as const;
  const scratch = { project_key: `prj_${"a".repeat(32)}` };

  it.each<
    [
      string,
      string,
      readonly [number, Partial<ConversationEvidence>?][],
      boolean,
    ]
  >([
    ["no evidence", "R_app", [], false],
    ["one session", "R_app", [[1]], false],
    ["two sessions", "R_app", [[1], [2]], true],
    ["one strong session", "R_app", [[1, { signals: strong }]], true],
    [
      "one session that only repeats",
      "R_app",
      [[1, { signals: ["repeated_instruction"] }]],
      false,
    ],
    [
      "a strong pair split over two utterances of a session",
      "R_app",
      [
        [1, { signals: ["explicit_future"] }],
        [1, { signals: ["after_reject"] }],
      ],
      true,
    ],
    [
      "M4-AC-033: two pseudo sessions",
      "R_app",
      [
        [1, pseudo],
        [2, pseudo],
      ],
      false,
    ],
    [
      "M4-AC-033: a strong pseudo session",
      "R_app",
      [[1, { ...pseudo, signals: strong }]],
      false,
    ],
    [
      "M4-AC-033: a pseudo session exactly 10 minutes from a real one",
      "R_app",
      [[1], [2, { ...pseudo, observed_at: minutes(70) }]],
      false,
    ],
    [
      "a pseudo session just over 10 minutes from a real one",
      "R_app",
      [[1], [2, { ...pseudo, observed_at: minutes(70.001) }]],
      true,
    ],
    [
      "two sdk-allowlisted sessions",
      "R_app",
      [
        [1, { human_tier: "sdk_allowlisted" }],
        [2, { human_tier: "sdk_allowlisted" }],
      ],
      true,
    ],
    [
      "contradicting evidence, which does not count",
      "R_app",
      [[1], [2, { polarity: "contradicts" }]],
      false,
    ],
    [
      "withdrawn evidence, which does not count",
      "R_app",
      [[1], [2, { status: "withdrawn" }]],
      false,
    ],
    [
      "global: two projects and three sessions",
      GLOBAL,
      [[1], [2], [3, { project_key: "R_lib" }]],
      true,
    ],
    [
      "global: two projects and two sessions",
      GLOBAL,
      [[1], [2, { project_key: "R_lib" }]],
      false,
    ],
    ["global: one repository only", GLOBAL, [[1], [2], [3]], false],
    [
      "global: three sessions of no repository",
      GLOBAL,
      [
        [1, scratch],
        [2, scratch],
        [3, scratch],
      ],
      true,
    ],
    [
      "global: two sessions of no repository",
      GLOBAL,
      [
        [1, scratch],
        [2, scratch],
      ],
      false,
    ],
  ])("%s", async (_name, storeId, evidence, listed) => {
    const id = await conversationRule(storeId);
    await addEvidence(
      storeId,
      ...evidence.map(([session, fields]) => evidenceOf(id, session, fields)),
    );
    const review =
      storeId === GLOBAL ? openGlobalReview(root) : repositoryReview();
    expect((await items(review)).map((item) => item.item_id)).toEqual(
      listed ? [id] : [],
    );
  });

  it("M4-AC-017: leaves a rule that lost a session out of the inbox until new evidence arrives", async () => {
    await writeSettings();
    const { result } = await harness.mergeRound({
      decision: { relation: "different" },
      drafts: [{ session_id: "gone" }, {}],
      storeId: "R_app",
    });
    const id = result.created_proposed[0]!;
    expect((await items()).map((item) => item.item_id)).toEqual([id]);

    await harness.conversations.purge({ session_id: "gone" });
    expect(await items()).toEqual([]);
    expect(await stats()).toMatchObject({ held: 1, knowledge: 1 });

    await harness.mergeRound({
      decision: { relation: "same", target_id: id },
      drafts: [{}, {}],
      storeId: "R_app",
    });
    expect((await items()).map((item) => item.item_id)).toEqual([id]);
    expect(await stats()).toMatchObject({ held: 0, knowledge: 1 });
  });

  it("applies a changed threshold without a reindex", async () => {
    const id = await conversationRule("R_app");
    await addEvidence("R_app", evidenceOf(id, 1), evidenceOf(id, 2));
    const review = repositoryReview();
    expect(await items(review)).toHaveLength(1);
    const reindex = vi.spyOn(harness.store("R_app"), "reindex");
    const { canonicalDigest } = await harness.store("R_app").readSnapshot();

    await writeSettings({ thresholds: { repository: { minSessions: 3 } } });
    expect(await items(review)).toEqual([]);
    expect(await stats()).toMatchObject({ held: 1 });
    expect((await harness.store("R_app").readSnapshot()).canonicalDigest).toBe(
      canonicalDigest,
    );
    expect(reindex).not.toHaveBeenCalled();

    await writeSettings({ thresholds: { repository: { minSessions: 1 } } });
    expect(await items(review)).toHaveLength(1);
  });

  it("holds only proposed conversation rules", async () => {
    const stale = await conversationRule("R_app", { status: "stale" });
    const manual = await harness.writeRule("R_app", { status: "proposed" });
    await conversationRule("R_app");
    expect((await items()).map((item) => item.item_id).sort()).toEqual(
      [stale, manual].sort(),
    );
  });

  it("M4-AC-033: leaves a pseudo-session copy out of every displayed count", async () => {
    const id = await conversationRule("R_app");
    await addEvidence(
      "R_app",
      evidenceOf(id, 1),
      evidenceOf(id, 2),
      evidenceOf(id, 3, { observed_at: minutes(65), session_kind: "pseudo" }),
    );
    const [item] = await items();
    expect(item?.conversation?.session_count).toBe(2);
    expect(item?.conversation?.evidence).toHaveLength(3);
    expect(await stats()).toMatchObject({
      by_human_tier: { human: { projects: 1, sessions: 2 } },
    });
    const { domain } = await harness.store("R_app").readSnapshot();
    expect(domain.knowledge[0]!.evidenceCount).toBe(2);
  });

  it("ends a page's cursor when a changed threshold returns a held rule to the list", async () => {
    const [heldId, first, second] = [
      await conversationRule("R_app", { created_at: minutes(0) }),
      await conversationRule("R_app", { created_at: minutes(1) }),
      await conversationRule("R_app", { created_at: minutes(2) }),
    ];
    await addEvidence(
      "R_app",
      evidenceOf(heldId!, 1),
      evidenceOf(first!, 1),
      evidenceOf(first!, 2),
      evidenceOf(second!, 1),
      evidenceOf(second!, 2),
    );
    const review = repositoryReview();
    const page = await review.reviewInbox({ limit: 1 });
    const cursor = page.next_cursor!;
    expect(page.items[0]?.item_id).toBe(first);
    expect((await review.reviewInbox({ cursor })).items).toMatchObject([
      { item_id: second },
    ]);
    await writeSettings({ thresholds: { repository: { minSessions: 1 } } });
    await expect(review.reviewInbox({ cursor })).rejects.toMatchObject({
      code: "REVIEW_INBOX_CURSOR_STALE",
    });
  });

  it("does not hold a conversation rule that a pull-request review supports, nor read the thresholds for it", async () => {
    await writeFile(join(root, CONVERSATION_CONFIG_FILE_NAME), "{");
    const id = await conversationRule("R_app");
    const actor = {
      actor_kind: "user",
      comment_id: "comment-1",
      login: "reviewer",
      provider: "human",
      trust: "trusted",
    };
    await appendRecord("R_app", "EvidenceCreated", {
      actors: [actor],
      comment_ids: ["comment-1"],
      content_fingerprint: `sha256:${"a".repeat(64)}`,
      eligible_for_count: true,
      evidence_id: createDomainId("evidence"),
      knowledge_id: id,
      observed_at: T0,
      occurrence_key: "occurrence-1",
      originator: actor,
      pr_number: 1,
      repo_id: "R_app",
      sources: ["human"],
      state_fingerprint: `sha256:${"b".repeat(64)}`,
      status: "active",
      thread_id: "thread-1",
    });
    const [item] = await items();
    expect(item?.item_id).toBe(id);
    expect(render(item)).toContain("Review evidence\n  - reviewer");
    expect(await stats()).toMatchObject({ held: 0, knowledge: 1 });
  });

  it("reports a broken settings file as such, and only when it is needed", async () => {
    await harness.writeRule("R_app", { status: "proposed" });
    await writeFile(join(root, CONVERSATION_CONFIG_FILE_NAME), "{");
    await expect(loadConversationThresholds(root)).rejects.toMatchObject({
      code: "CONVERSATION_CONFIG_INVALID",
    });
    expect(await items()).toHaveLength(1);
    const active = await conversationRule("R_app", { status: "active" });
    await addEvidence("R_app", evidenceOf(active, 1));
    expect(await stats()).toMatchObject({ held: 0, knowledge: 1 });
    await conversationRule("R_app");
    await expect(stats()).rejects.toMatchObject({
      code: "CONVERSATION_CONFIG_INVALID",
    });
    await expect(items()).rejects.toMatchObject({
      code: "CONVERSATION_CONFIG_INVALID",
    });
  });
});

async function stats() {
  // As the MCP tool returns it.
  return StatsOutputSchema.parse(
    await new StatsReadService({
      conversationThresholds: () => loadConversationThresholds(root),
      repo: APP.name_with_owner,
      repoId: APP.repo_id,
      repository: harness.store("R_app"),
      syncCheckpoints: { read: async () => null },
    }).getStats(),
  ).conversations;
}

describe("conversation details in review", () => {
  it("M4-AC-018: puts both sides of a conflict side by side and recommends the newer one", async () => {
    const first = await harness.mergeRound({
      candidate: { rule: "Run the test suite before committing." },
      decision: { relation: "different" },
      drafts: [
        { text: said("One."), timestamp: minutes(0) },
        { text: said("Two."), timestamp: minutes(60) },
      ],
      storeId: "R_app",
    });
    const older = first.result.created_proposed[0]!;
    const second = await harness.mergeRound({
      decision: { relation: "contradicts", target_id: older },
      drafts: [{ text: said("No.") }, { text: said("New.") }],
      storeId: "R_app",
    });
    const newer = second.result.created_proposed[0]!;
    const byId = new Map((await items()).map((item) => [item.item_id, item]));

    const shown = render(byId.get(newer));
    expect(shown).toContain(
      "WARNING: conflicts with another rule · recommended: this rule (newer evidence)",
    );
    expect(shown).toContain(
      "Run the test suite before committing. · should · proposed · octo/app",
    );
    expect(shown).toContain(`Period: ${minutes(0)} to ${minutes(60)}`);
    expect(shown).toContain(`User: ${said("Two.")}`);
    expect(render(byId.get(older))).toContain(
      "recommended: the other rule (newer evidence)",
    );

    // Rejecting either side settles the conflict.
    await harness.writeRule(
      "R_app",
      { origin: CONVERSATION_ORIGIN, status: "rejected" },
      older,
    );
    const [left] = await items();
    expect(left).toMatchObject({
      conversation: { conflicts: [] },
      item_id: newer,
    });
    expect(render(left)).not.toContain("WARNING");
  });

  it.each([
    [1, false],
    [2, true],
  ])(
    "M4-AC-019: with %i after_reject, recommends a hook: %s",
    async (rejects, recommended) => {
      const id = await conversationRule("R_app", {
        enforcement_hint: { kind: "prose", rationale: "Needs judgement." },
      });
      await addEvidence(
        "R_app",
        ...[1, 2, 3].map((session) =>
          evidenceOf(id, session, {
            signals: session <= rejects ? ["after_reject"] : [],
          }),
        ),
      );
      const [item] = await items();
      expect(item?.conversation?.recommended_enforcement).toBe(
        recommended ? "hook" : null,
      );
      const shown = render(item);
      expect(shown).toContain("Suggested: prose · Needs judgement.");
      expect(shown.includes("Recommended: hook")).toBe(recommended);
    },
  );

  it("M4-AC-037: shows expired and deleted utterances apart", async () => {
    await writeSettings();
    const { result } = await harness.mergeRound({
      decision: { relation: "different" },
      drafts: [
        { text: said("Old."), timestamp: "2026-10-01T00:00:00.000Z" },
        { session_id: "purged", text: said("Gone.") },
        { text: said("Kept.") },
      ],
      storeId: "R_app",
    });
    await harness.conversations.purge({ session_id: "purged" });
    await harness.conversations.applyRetention({
      ...harness.config,
      retentionDays: 30,
    });

    const [item] = await items();
    expect(item?.item_id).toBe(result.created_proposed[0]);
    expect(
      item?.conversation?.evidence.map((entry) => entry.excerpt.state),
    ).toEqual(["available", "deleted", "expired"]);
    // The expired one still counts; the deleted one does not.
    expect(item?.conversation?.session_count).toBe(2);
    const shown = render(item);
    expect(shown).toContain(`User: ${said("Kept.")}`);
    expect(shown).toContain("Expired: past retentionDays");
    expect(shown).toContain("Deleted: the user removed this utterance");
    expect(shown).not.toContain(said("Gone."));
    expect(shown).not.toContain(said("Old."));
  });

  it("M4-AC-041: counts sessions and projects by human_tier and marks rules without a human utterance", async () => {
    const mixed = await conversationRule("R_app");
    const tool = await conversationRule("R_app", {
      created_at: minutes(1),
    });
    const sdk = { human_tier: "sdk_allowlisted" } as const;
    await addEvidence(
      "R_app",
      evidenceOf(mixed, 1),
      evidenceOf(mixed, 2, sdk),
      evidenceOf(tool, 3, sdk),
      evidenceOf(tool, 4, sdk),
    );
    const byId = new Map((await items()).map((item) => [item.item_id, item]));
    expect(render(byId.get(mixed))).toContain(
      "Conversation evidence · Sessions: 2 (1 human, 1 sdk_allowlisted) · Projects: 1 (1 human, 1 sdk_allowlisted)",
    );
    expect(render(byId.get(mixed))).not.toContain("No human utterance");
    expect(render(byId.get(tool))).toContain(
      "No human utterance supports this",
    );
    expect(await stats()).toEqual({
      by_human_tier: {
        human: { projects: 1, sessions: 1 },
        sdk_allowlisted: { projects: 1, sessions: 3 },
      },
      held: 0,
      knowledge: 2,
    });
  });

  it("escapes terminal controls in excerpts and context, and shortens long text", async () => {
    await harness.mergeRound({
      decision: { relation: "different" },
      drafts: [
        {
          assistant_context: "ctx \u001b[2J\u009b31m",
          signals: ["explicit_future", "after_reject"],
          text: `Do \u001b]0;title\u0007 this\r\nand\u202e that ${"x".repeat(700)}`,
        },
      ],
      storeId: "R_app",
    });
    const shown = render((await items())[0]);
    // Cc: control characters; the rest reorder text.
    expect(shown.replaceAll("\n", "")).not.toMatch(/\p{Cc}|[\u202a-\u202e]/u);
    expect(shown).toContain("Assistant: ctx");
    expect(shown).toMatch(/x{400,}… \(2\d\d more characters\)/u);
    expect(shown).not.toContain("x".repeat(501));
  });

  it("shows the evidence linked to a conversation revision proposal beside the current rule", async () => {
    const target = await harness.writeRule("R_app");
    const { result } = await harness.mergeRound({
      decision: { relation: "contradicts", target_id: target },
      drafts: [{ text: said("After.") }, {}],
      storeId: "R_app",
    });
    expect(result.revision_proposals).toHaveLength(1);
    const [item] = await items();
    expect(item).toMatchObject({
      conversation: {
        current_rule: { id: target, status: "active" },
        session_count: 2,
      },
      evidence: [],
      kind: "revision_proposal",
    });
    const shown = render(item);
    expect(shown).toContain(`User: ${said("After.")}`);
    expect(shown).toContain("Current rule, which this proposal changes");
    expect(shown).toContain("Run the test suite before committing.");
  });

  /** A revision proposal whose linked evidence was replaced by that of copies. */
  async function replacedProposalEvidence(
    replacementStatus: ConversationEvidence["status"] = "active",
  ) {
    const target = await harness.writeRule("R_app");
    await harness.mergeRound({
      decision: { relation: "contradicts", target_id: target },
      drafts: [{ text: said("One.") }, { text: said("Two.") }],
      storeId: "R_app",
    });
    const { conversationEvidence } = (
      await harness.store("R_app").readSnapshot()
    ).domain;
    // Transcript copies replace both utterances, and a later job their evidence.
    const copies = conversationEvidence.map((_, index) => ({
      session_id: `transcript-${String(index)}`,
      source_message_id: `transcript-${String(index)}`,
      text: said("Copy."),
    }));
    await harness.plan(copies);
    const kept = (await harness.conversations.readRecords()).flatMap(
      (record) =>
        record.type === "utterance" && record.text === said("Copy.")
          ? [record.utterance_id]
          : [],
    );
    expect(kept).toHaveLength(2);
    await harness.conversations.saveSuperseded(
      conversationEvidence.map((item, index) => ({
        superseded_by: kept[index]!,
        utterance_id: item.utterance_id,
      })),
    );
    for (const [index, item] of conversationEvidence.entries()) {
      await appendRecord("R_app", "ConversationEvidenceSuperseded", {
        ...item,
        status: "superseded",
      });
      await addEvidence("R_app", {
        ...item,
        evidence_id: createDomainId("evidence"),
        status: replacementStatus,
        utterance_id: kept[index]!,
      });
    }
  }

  it("counts the evidence that replaced what a revision proposal was linked to", async () => {
    await replacedProposalEvidence();
    const [item] = await items();
    expect(item).toMatchObject({
      conversation: { session_count: 2 },
      kind: "revision_proposal",
    });
    expect(item?.conversation?.evidence).toHaveLength(2);
    expect(render(item)).toContain(`User: ${said("Copy.")}`);
  });

  it("shows a deleted replacement as deleted, and does not count it", async () => {
    await replacedProposalEvidence("withdrawn");
    const [item] = await items();
    expect(item?.conversation).toMatchObject({
      evidence: [
        { excerpt: { state: "deleted" } },
        { excerpt: { state: "deleted" } },
      ],
      session_count: 0,
    });
  });

  it("says so when the replacement cannot be looked up, rather than showing no evidence", async () => {
    await replacedProposalEvidence();
    await writeFile(join(root, "conversations", "utterances.jsonl"), "{}\n");
    const [item] = await items();
    expect(item?.conversation?.evidence).toHaveLength(2);
    const shown = render(item);
    expect(shown).toContain("Unavailable: CONVERSATION_DATA_CORRUPT");
    expect(shown).not.toContain("No conversation evidence");
  });

  it("lists rules that earlier jobs of the same cluster made", async () => {
    const own = await harness.mergeRound({
      decision: { relation: "different" },
      drafts: [{}, {}],
      storeId: "R_app",
    });
    const earlier = own.result.created_proposed[0]!;
    const global = await harness.mergeRound({
      candidate: { rule: "Always run tests around commits." },
      decision: { relation: "different" },
      drafts: [{ project: LIB }],
      storeId: GLOBAL,
    });
    const [item] = await items(openGlobalReview(root));
    expect(item?.item_id).toBe(global.result.created_proposed[0]);
    expect(item?.conversation?.same_cluster).toEqual([
      expect.objectContaining({ id: earlier, store: "octo/app" }),
    ]);
    expect(render(item, GLOBAL)).toContain(
      "Existing rules of the same cluster",
    );
    // The earlier job's own rule had none before it.
    expect((await items())[0]?.conversation?.same_cluster).toEqual([]);
  });

  it("lists rules of a cluster that was merged into this one", async () => {
    const own = await harness.mergeRound({
      decision: { relation: "different" },
      drafts: [
        { text: "Never add a changelog entry by hand." },
        { text: "Never add a changelog entry by hand." },
      ],
      storeId: "R_app",
    });
    const later = await harness.mergeRound({
      candidate: { rule: "Always run tests around commits." },
      decision: { relation: "different" },
      drafts: [{}, {}],
      storeId: "R_app",
    });
    const review = async () =>
      (await items()).find(
        (item) => item.item_id === later.result.created_proposed[0],
      )?.conversation?.same_cluster;
    expect(await review()).toEqual([]);
    const [first, second] = (await harness.store("R_app").readSnapshot()).domain
      .conversationJobs;
    await harness.conversations.withJobPlanningLock((area) =>
      area.appendEpisodes([
        {
          cluster_id: second!.cluster_id,
          merged_cluster_ids: [first!.cluster_id],
          job_id: createDomainId("job"),
          label_id: `lbl_${"a".repeat(32)}`,
          type: "cluster_merged",
        },
      ]),
    );
    expect(await review()).toEqual([
      expect.objectContaining({ id: own.result.created_proposed[0] }),
    ]);
  });

  it("keeps the rest of the review when the data area cannot be read", async () => {
    await harness.mergeRound({
      decision: { relation: "different" },
      drafts: [{}, {}],
      storeId: "R_app",
    });
    await writeFile(join(root, "conversations", "utterances.jsonl"), "{}\n");
    const [item] = await items();
    expect(item?.conversation?.evidence[0]?.excerpt).toEqual({
      code: "CONVERSATION_DATA_CORRUPT",
      state: "unreadable",
    });
    expect(render(item)).toContain("Unavailable: CONVERSATION_DATA_CORRUPT");
  });

  it("adds nothing to an item no conversation has to do with", async () => {
    await harness.writeRule("R_app", { status: "proposed" });
    const [item] = await items();
    expect(item).not.toHaveProperty("conversation");
    expect(render(item)).toContain("Evidence\n  - No attached evidence");
  });
});

describe("M4-AC-040: conflicts across stores in review", () => {
  const GLOBAL_DRAFTS = [{}, {}, { project: LIB }];

  async function globalConflict(status = "active") {
    const repositoryRule = await harness.writeRule("R_app", {
      status,
      updated_at: "2026-10-01T00:00:00.000Z",
    });
    const { result } = await harness.mergeRound({
      decision: { relation: "contradicts", target_id: repositoryRule },
      drafts: GLOBAL_DRAFTS,
      storeId: GLOBAL,
    });
    return { globalRule: result.created_proposed[0]!, repositoryRule };
  }

  it("shows both sides in both reviews, though only the global store holds the record", async () => {
    const { globalRule, repositoryRule } = await globalConflict("proposed");
    const [global] = await items(openGlobalReview(root));
    expect(global).toMatchObject({
      conversation: {
        cross_store: [
          {
            // Rejecting a proposed rule is enough.
            deprecation: null,
            kind: "conflict",
            newer: "this",
            other: {
              rule: { id: repositoryRule, store: "octo/app" },
              state: "found",
            },
          },
        ],
      },
      item_id: globalRule,
    });
    const [repository] = await items();
    expect(repository).toMatchObject({
      conversation: {
        cross_store: [
          {
            newer: "other",
            other: { rule: { id: globalRule, store: GLOBAL }, state: "found" },
          },
        ],
      },
      item_id: repositoryRule,
    });
    expect(render(repository)).toContain(
      "WARNING: conflicts with a rule in another store · recommended: the other rule (newer evidence)",
    );
  });

  it("shows a link without a warning, and a counterpart that is gone as not found", async () => {
    const target = await harness.writeRule(GLOBAL);
    await harness.mergeRound({
      decision: { relation: "overlaps", target_id: target },
      drafts: [{}, {}],
      storeId: "R_app",
    });
    const linked = render((await items())[0]);
    expect(linked).toContain("Similar rule in another store");
    expect(linked).not.toContain("WARNING");
    await rm(join(harness.storeRoot(GLOBAL), `knowledge/${target}.md`));
    expect(render((await items())[0])).toContain(
      `Counterpart not found · ${GLOBAL} · ${target}`,
    );
  });

  it("says when the other store cannot be read", async () => {
    const target = await harness.writeRule(GLOBAL);
    await harness.mergeRound({
      decision: { relation: "contradicts", target_id: target },
      drafts: [{}, {}],
      storeId: "R_app",
    });
    await writeFile(
      join(harness.storeRoot(GLOBAL), "knowledge", "broken.md"),
      "no frontmatter",
    );
    const shown = render((await items())[0]);
    expect(shown).toContain("Counterpart could not be read");
    expect(shown).toContain(`Note: ${GLOBAL} could not be read`);
  });

  it("shows a proposal that replaces the text the old text's conflicts as such", async () => {
    const { globalRule, repositoryRule } = await globalConflict();
    await harness.writeRule(
      GLOBAL,
      { origin: CONVERSATION_ORIGIN, status: "active" },
      globalRule,
    );
    await harness.mergeRound({
      candidate: { rule: "Run the test suite before committing." },
      decision: { relation: "contradicts", target_id: globalRule },
      drafts: GLOBAL_DRAFTS,
      storeId: GLOBAL,
    });
    const item = (await items(openGlobalReview(root))).find(
      (entry) => entry.kind === "revision_proposal",
    );
    expect(item?.conversation).toMatchObject({
      compared_text: "current_rule",
      cross_store: expect.arrayContaining([
        expect.objectContaining({
          deprecation: null,
          kind: "conflict",
          newer: "this",
          other: expect.objectContaining({
            rule: expect.objectContaining({ id: repositoryRule }),
          }),
        }),
      ]),
    });
    const shown = render(item, GLOBAL);
    expect(shown).toContain(
      "The current rule conflicts with a rule in another store · newer evidence: the current rule",
    );
    expect(shown).not.toContain("WARNING");
    expect(shown).not.toContain("choose deprecate");
  });

  it("keeps reviewing under store IDs when the registry cannot be read", async () => {
    const { repositoryRule } = await globalConflict();
    await writeFile(join(root, "repositories.json"), "{");
    const [item] = await items(openGlobalReview(root));
    expect(item?.conversation).toMatchObject({
      cross_store: [
        { other: { id: repositoryRule, state: "unreadable", store: "R_app" } },
      ],
      stores_listed: false,
    });
    expect(render(item, GLOBAL)).toContain(
      "Note: the other stores could not be listed",
    );
  });

  it("keeps reviewing when the global store's path is invalid", async () => {
    await harness.writeRule("R_app", { status: "proposed" });
    const id = await conversationRule("R_app");
    await addEvidence("R_app", evidenceOf(id, 1), evidenceOf(id, 2));
    await rm(harness.storeRoot(GLOBAL), { force: true, recursive: true });
    await writeFile(harness.storeRoot(GLOBAL), "not a directory");
    const listed = await items();
    expect(listed).toHaveLength(2);
    expect(
      listed.find((item) => item.item_id === id)?.conversation,
    ).toMatchObject({ stores_listed: false, unreadable_stores: [GLOBAL] });
  });

  it("drops a conflict once either side is rejected", async () => {
    const { repositoryRule } = await globalConflict();
    await harness.writeRule("R_app", { status: "rejected" }, repositoryRule);
    const [item] = await items(openGlobalReview(root));
    expect(item?.conversation?.cross_store).toEqual([]);
  });

  it("notes the repositories whose conflicts repoPolicies keeps from being recorded", async () => {
    const id = await conversationRule("R_app");
    await addEvidence("R_app", evidenceOf(id, 1), evidenceOf(id, 2));
    expect(render((await items())[0])).not.toContain("repoPolicies");
    const { configPath } = await initializeStorage(root);
    await updateRepoKnowledgeConfig(configPath, (config) => ({
      ...config,
      repoPolicies: { "octo/app": { allowCloudTransmission: false } },
    }));
    expect(render((await items())[0])).toContain(
      "Note: repoPolicies refuses transmission for octo/app",
    );
  });

  it("keeps reviewing when the settings behind that note cannot be read", async () => {
    // Not held whatever the thresholds are, so they are not read either.
    const id = await conversationRule("R_app", { status: "stale" });
    await addEvidence("R_app", evidenceOf(id, 1));
    await writeFile(join(root, CONVERSATION_CONFIG_FILE_NAME), "{");
    const [item] = await items();
    expect(item?.item_id).toBe(id);
    expect(render(item)).toContain("Note: the settings could not be read");
  });

  describe("deprecating the repository rule", () => {
    beforeEach(() => {
      vi.stubGlobal(
        "process",
        new Proxy(process, {
          get(target, property) {
            if (property === "stdin" || property === "stdout") {
              return { isTTY: true };
            }
            const value = Reflect.get(target, property, target) as unknown;
            return typeof value === "function" ? value.bind(target) : value;
          },
        }),
      );
    });

    function session(answers: string[]) {
      const output: string[] = [];
      const prompts: string[] = [];
      return {
        output,
        prompts,
        run: async (review: CliReviewOperations) =>
          executeReviewSession(review, {
            input: async (request) => {
              prompts.push(request.message);
              return answers.shift() ?? "quit";
            },
            stdinIsTTY: true,
            stdoutIsTTY: true,
            writeStderr: (value) => output.push(value),
            writeStdout: (value) => output.push(value),
          }),
      };
    }

    it("offers it when the global rule is newer, and does it only when chosen", async () => {
      const { globalRule, repositoryRule } = await globalConflict();
      const skipped = session(["skip"]);
      await skipped.run(await openGlobalReview(root));
      expect(skipped.output.join("")).toContain(
        `choose deprecate to retire ${repositoryRule} in octo/app`,
      );
      expect(await status("R_app", repositoryRule)).toBe("active");

      const chosen = session(["deprecate", "approve"]);
      await chosen.run(await openGlobalReview(root));
      expect(chosen.prompts[0]).toContain("[d]eprecate the repository rule");
      expect(chosen.prompts[1]).not.toContain("[d]eprecate");
      expect(await status("R_app", repositoryRule)).toBe("deprecated");
      expect(await status(GLOBAL, globalRule)).toBe("active");
      expect(chosen.output.join("")).toContain("1 resolved");
    });

    it("does not offer it when the repository rule is newer", async () => {
      const rule = await conversationRule("R_app", { status: "active" });
      await addEvidence(
        "R_app",
        evidenceOf(rule, 1, { observed_at: "2027-01-01T00:00:00.000Z" }),
      );
      await harness.mergeRound({
        decision: { relation: "contradicts", target_id: rule },
        drafts: GLOBAL_DRAFTS,
        storeId: GLOBAL,
      });
      const run = session(["deprecate", "quit"]);
      await run.run(await openGlobalReview(root));
      expect(run.output.join("")).toContain("REVIEW_ACTION_INVALID");
      expect(await status("R_app", rule)).toBe("active");
    });

    it("reloads the item when the rule changed since it was shown", async () => {
      const { repositoryRule } = await globalConflict();
      const review = await openGlobalReview(root);
      const [item] = await items(review);
      const target = item!.conversation!.cross_store[0]!.deprecation!;
      await harness.writeRule("R_app", { revision: 2 }, repositoryRule);
      await expect(review.deprecateRule!(target)).rejects.toMatchObject({
        code: "KNOWLEDGE_CONFLICT",
      });
      expect(await status("R_app", repositoryRule)).toBe("active");
    });

    it("asks which rule when several repositories contradict the global one", async () => {
      const { globalRule, repositoryRule } = await globalConflict();
      const other = await harness.writeRule("R_lib");
      await appendRecord(GLOBAL, "ConversationCrossStoreConflictRecorded", {
        job_id: createDomainId("job"),
        local_knowledge_id: globalRule,
        newer_side: "local",
        recorded_at: "2027-01-01T00:00:00.000Z",
        relation_id: "relation_second",
        remote: { knowledge_id: other, store_id: "R_lib" },
      });
      const run = session(["d", "3", "cancel", "d", "2", "quit"]);
      await run.run(await openGlobalReview(root));
      const output = run.output.join("");
      expect(output).toContain("REVIEW_DEPRECATION_INVALID");
      expect(output).toContain("Cancelled; no rule was deprecated.");
      expect(await status("R_app", repositoryRule)).toBe("active");
      expect(await status("R_lib", other)).toBe("deprecated");
    });
  });
});

it("returns an approved conversation rule from get_rules", async () => {
  vi.spyOn(
    AdminPlaneService.prototype as unknown as {
      assertInteractiveTerminal(): void;
    },
    "assertInteractiveTerminal",
  ).mockReturnValue(undefined);
  const { result } = await harness.mergeRound({
    decision: { relation: "different" },
    drafts: [{}, {}],
    storeId: "R_app",
  });
  const review = repositoryReview();
  const [item] = await items(review);
  await review.admin.approveReviewedKnowledge({
    etag: item!.etag,
    id: item!.knowledge_id,
    revision: item!.revision,
  });
  const rules = await new KnowledgeReadService({
    globalStore: harness.global,
    repo: "octo/app",
    repoId: "R_app",
    repository: harness.store("R_app"),
  }).getRules({ filePaths: ["src/a.ts"] });
  expect(rules.rules.map((rule) => rule.id)).toEqual(result.created_proposed);
  vi.restoreAllMocks();
});

it("counts held rules over every store in conversations status", async () => {
  await conversationRule("R_app");
  await conversationRule(GLOBAL);
  const admin = new ConversationAdminService(root, {
    repositories: () => harness.registry.listRepositories(),
  });
  expect(await admin.status()).toMatchObject({
    knowledge: { held: 2, knowledge: 2 },
  });
  await writeFile(
    join(harness.storeRoot("R_lib"), "knowledge", "broken.md"),
    "no frontmatter",
  );
  expect(await admin.status()).toMatchObject({ knowledge: null });
});

it("treats an absent global store as an empty inbox and does not create it", async () => {
  await rm(harness.storeRoot(GLOBAL), { recursive: true });
  expect(await items(openGlobalReview(root))).toEqual([]);
  expect(await harness.global.exists()).toBe(false);
});
