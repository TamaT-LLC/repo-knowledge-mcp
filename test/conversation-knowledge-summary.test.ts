import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  ConversationSummarySchema,
  conversationSummary,
  isConversationKnowledge,
} from "../src/conversation-knowledge-summary.js";
import {
  buildDomainProjectionSnapshot,
  createDomainId,
  DomainProjectionError,
  parseKnowledgeDocument,
  serializeKnowledgeDocument,
  type CanonicalJsonlRecord,
  type CanonicalProjectionSnapshot,
  type KnowledgeDocument,
  type KnowledgeStatus,
  type ProjectedCanonicalRecord,
} from "../src/experimental.js";

const NOW = "2026-08-06T00:00:00.000Z";
const REPO_ID = "R_repo_1";
const EVIDENCE_PATH = "events/conversation_evidence.jsonl";
const CONVERSATION_ORIGIN = { type: "distilled", source: "conversation" };

describe("isConversationKnowledge", () => {
  it("accepts frontmatter whose origin source is conversation", () => {
    expect(
      isConversationKnowledge(
        knowledgeDocument({ origin: CONVERSATION_ORIGIN }).frontmatter,
      ),
    ).toBe(true);
  });

  it("rejects missing, non-object, and non-conversation origins", () => {
    expect(isConversationKnowledge(knowledgeDocument().frontmatter)).toBe(
      false,
    );
    expect(
      isConversationKnowledge(
        knowledgeDocument({ origin: "conversation" }).frontmatter,
      ),
    ).toBe(false);
    expect(
      isConversationKnowledge(
        knowledgeDocument({ origin: { type: "distilled", source: "github" } })
          .frontmatter,
      ),
    ).toBe(false);
  });
});

describe("conversationSummary", () => {
  it("returns an empty summary when there are no canonical records", () => {
    const document = knowledgeDocument({ origin: CONVERSATION_ORIGIN });

    const summary = conversationSummary(
      snapshot([], [document]),
      document.frontmatter,
    );

    expect(summary).toEqual({
      session_count: 0,
      project_count: 0,
      period: null,
      enforcement_hint: null,
      has_conflict: false,
    });
    expect(ConversationSummarySchema.parse(summary)).toEqual(summary);
  });

  it("counts distinct sessions and projects and spans the observed period", () => {
    const document = knowledgeDocument({ origin: CONVERSATION_ORIGIN });
    const id = document.frontmatter.id;

    const summary = conversationSummary(
      snapshot(
        [
          created({
            knowledge_id: id,
            session_key: sessionKey("s1"),
            project_key: "p1",
            observed_at: "2026-03-01T00:00:00.000Z",
          }),
          created({
            knowledge_id: id,
            session_key: sessionKey("s2"),
            project_key: "p1",
            observed_at: "2026-01-15T00:00:00.000Z",
          }),
          created({
            knowledge_id: id,
            session_key: sessionKey("s1"),
            project_key: "p2",
            observed_at: "2026-02-01T00:00:00.000Z",
          }),
        ],
        [document],
      ),
      document.frontmatter,
    );

    expect(summary).toEqual({
      session_count: 2,
      project_count: 2,
      period: {
        from: "2026-01-15T00:00:00.000Z",
        to: "2026-03-01T00:00:00.000Z",
      },
      enforcement_hint: null,
      has_conflict: false,
    });
    expect(ConversationSummarySchema.parse(summary)).toEqual(summary);
  });

  it("M4-AC-033: counts a pseudo session beside a real one of the same project once", () => {
    const document = knowledgeDocument({ origin: CONVERSATION_ORIGIN });
    const id = document.frontmatter.id;
    const real = {
      knowledge_id: id,
      observed_at: "2026-01-01T00:00:00.000Z",
      project_key: "p1",
      session_key: sessionKey("real"),
    };
    const pseudo = {
      ...real,
      human_tier: "sdk_allowlisted",
      observed_at: "2026-01-01T00:10:00.000Z",
      session_key: sessionKey("pseudo"),
      session_kind: "pseudo",
    };
    const countsOf = (records: readonly ProjectedCanonicalRecord[]) => {
      const { conversationCounts, knowledge } = snapshot(records, [
        document,
      ]).domain;
      const [counts] = conversationCounts;
      return {
        evidence_count: knowledge[0]!.evidenceCount,
        sdk_sessions: counts!.by_human_tier.sdk_allowlisted.sessions,
        session_count: counts!.session_count,
      };
    };

    expect(countsOf([created(real), created(pseudo)])).toEqual({
      evidence_count: 1,
      sdk_sessions: 0,
      session_count: 1,
    });
    const counted = { evidence_count: 2, sdk_sessions: 1, session_count: 2 };
    // Another project, or more than ten minutes apart.
    expect(
      countsOf([created(real), created({ ...pseudo, project_key: "p2" })]),
    ).toEqual(counted);
    expect(
      countsOf([
        created(real),
        created({ ...pseudo, observed_at: "2026-01-01T00:10:00.001Z" }),
      ]),
    ).toEqual(counted);
    // Only active support of the same rule makes the pseudo session a copy.
    const withdrawn = created(real);
    expect(
      countsOf([
        withdrawn,
        lifecycle("ConversationEvidenceWithdrawn", withdrawn),
        created(pseudo),
      ]),
    ).toEqual({ evidence_count: 1, sdk_sessions: 1, session_count: 1 });
  });

  it("orders the period by instant rather than by string when offsets differ", () => {
    const document = knowledgeDocument({ origin: CONVERSATION_ORIGIN });
    const id = document.frontmatter.id;

    const summary = conversationSummary(
      snapshot(
        [
          // Lexically first, but 2026-01-01T15:00Z as an instant.
          created({
            knowledge_id: id,
            observed_at: "2026-01-02T00:00:00+09:00",
          }),
          created({ knowledge_id: id, observed_at: "2026-01-01T12:00:00Z" }),
          created({ knowledge_id: id, observed_at: "2026-01-01T18:00:00Z" }),
        ],
        [document],
      ),
      document.frontmatter,
    );

    expect(summary.period).toEqual({
      from: "2026-01-01T12:00:00Z",
      to: "2026-01-01T18:00:00Z",
    });
  });

  it("reports a single observation as a zero-length period", () => {
    const document = knowledgeDocument({ origin: CONVERSATION_ORIGIN });

    const summary = conversationSummary(
      snapshot(
        [created({ knowledge_id: document.frontmatter.id, observed_at: NOW })],
        [document],
      ),
      document.frontmatter,
    );

    expect(summary).toMatchObject({
      session_count: 1,
      project_count: 1,
      period: { from: NOW, to: NOW },
    });
  });

  it("drops evidence that a later Superseded or Withdrawn event names", () => {
    const document = knowledgeDocument({ origin: CONVERSATION_ORIGIN });
    const id = document.frontmatter.id;
    const kept = created({
      knowledge_id: id,
      session_key: sessionKey("kept"),
      project_key: "kept",
      observed_at: "2026-02-01T00:00:00.000Z",
    });
    const superseded = created({
      knowledge_id: id,
      session_key: sessionKey("superseded"),
      project_key: "superseded",
      observed_at: "2026-01-01T00:00:00.000Z",
    });
    const withdrawn = created({
      knowledge_id: id,
      session_key: sessionKey("withdrawn"),
      project_key: "withdrawn",
      observed_at: "2026-03-01T00:00:00.000Z",
    });

    const summary = conversationSummary(
      snapshot(
        [
          kept,
          superseded,
          withdrawn,
          lifecycle("ConversationEvidenceSuperseded", superseded),
          lifecycle("ConversationEvidenceWithdrawn", withdrawn),
        ],
        [document],
      ),
      document.frontmatter,
    );

    expect(summary).toMatchObject({
      session_count: 1,
      project_count: 1,
      period: {
        from: "2026-02-01T00:00:00.000Z",
        to: "2026-02-01T00:00:00.000Z",
      },
    });
  });

  it("returns an empty summary when all supporting evidence was superseded or withdrawn", () => {
    const document = knowledgeDocument({ origin: CONVERSATION_ORIGIN });
    const id = document.frontmatter.id;
    const first = created({ knowledge_id: id, session_key: sessionKey("s1") });
    const second = created({ knowledge_id: id, session_key: sessionKey("s2") });

    const summary = conversationSummary(
      snapshot(
        [
          first,
          second,
          lifecycle("ConversationEvidenceSuperseded", first),
          lifecycle("ConversationEvidenceWithdrawn", second),
        ],
        [document],
      ),
      document.frontmatter,
    );

    expect(summary).toMatchObject({
      session_count: 0,
      project_count: 0,
      period: null,
    });
  });

  it("keeps withdrawn evidence withdrawn when its creation is repeated", () => {
    const document = knowledgeDocument({ origin: CONVERSATION_ORIGIN });
    const evidence = created({ knowledge_id: document.frontmatter.id });

    const summary = conversationSummary(
      snapshot(
        [
          evidence,
          lifecycle("ConversationEvidenceWithdrawn", evidence),
          evidence,
          lifecycle("ConversationEvidenceWithdrawn", evidence),
        ],
        [document],
      ),
      document.frontmatter,
    );

    expect(summary.session_count).toBe(0);
  });

  it("only counts active supporting evidence for this knowledge", () => {
    const document = knowledgeDocument({ origin: CONVERSATION_ORIGIN });
    const other = knowledgeDocument({ origin: CONVERSATION_ORIGIN });
    const id = document.frontmatter.id;

    const summary = conversationSummary(
      snapshot(
        [
          created({ knowledge_id: other.frontmatter.id }),
          created({ knowledge_id: id, polarity: "contradicts" }),
          // Unknown record types on the evidence log are ignored.
          record("ConversationEvidenceRecorded", {
            knowledge_id: id,
            evidence_id: createDomainId("evidence"),
          }),
        ],
        [document, other],
      ),
      document.frontmatter,
    );

    expect(summary).toMatchObject({
      session_count: 0,
      project_count: 0,
      period: null,
    });
  });

  it.each([
    ["a malformed session key", { session_key: "session-1" }],
    ["a missing evidence id", { evidence_id: undefined }],
    ["an extra field", { excerpt: "not stored in canonical" }],
    ["an invalid observed_at", { observed_at: "2026-01-01" }],
  ])("rejects conversation evidence with %s", (_label, overrides) => {
    const document = knowledgeDocument({ origin: CONVERSATION_ORIGIN });

    expect(() =>
      snapshot(
        [created({ knowledge_id: document.frontmatter.id, ...overrides })],
        [document],
      ),
    ).toThrow(DomainProjectionError);
  });

  describe("has_conflict", () => {
    it("is true when a conflict names this knowledge and both sides are live", () => {
      const document = knowledgeDocument({ origin: CONVERSATION_ORIGIN });
      const proposed = knowledgeDocument({ status: "proposed" });

      const summary = conversationSummary(
        snapshot(
          [conflict([document.frontmatter.id, proposed.frontmatter.id])],
          [document, proposed],
        ),
        document.frontmatter,
      );

      expect(summary.has_conflict).toBe(true);
      expect(summary).toMatchObject({ session_count: 0, period: null });
    });

    it("is false when the conflict does not name this knowledge", () => {
      const document = knowledgeDocument({ origin: CONVERSATION_ORIGIN });
      const left = knowledgeDocument();
      const right = knowledgeDocument();

      const summary = conversationSummary(
        snapshot(
          [conflict([left.frontmatter.id, right.frontmatter.id])],
          [document, left, right],
        ),
        document.frontmatter,
      );

      expect(summary.has_conflict).toBe(false);
    });

    it.each(["deprecated", "rejected"] as const)(
      "is false when a named counterpart is %s",
      (status) => {
        const document = knowledgeDocument({ origin: CONVERSATION_ORIGIN });
        const counterpart = knowledgeDocument({ status });

        const summary = conversationSummary(
          snapshot(
            [conflict([document.frontmatter.id, counterpart.frontmatter.id])],
            [document, counterpart],
          ),
          document.frontmatter,
        );

        expect(summary.has_conflict).toBe(false);
      },
    );

    it("is false when this knowledge itself is deprecated", () => {
      const document = knowledgeDocument({
        origin: CONVERSATION_ORIGIN,
        status: "deprecated",
      });
      const counterpart = knowledgeDocument();

      const summary = conversationSummary(
        snapshot(
          [conflict([document.frontmatter.id, counterpart.frontmatter.id])],
          [document, counterpart],
        ),
        document.frontmatter,
      );

      expect(summary.has_conflict).toBe(false);
    });

    it("is false when a named counterpart is not in the projection", () => {
      const document = knowledgeDocument({ origin: CONVERSATION_ORIGIN });

      const summary = conversationSummary(
        snapshot(
          [conflict([document.frontmatter.id, createDomainId("knowledge")])],
          [document],
        ),
        document.frontmatter,
      );

      expect(summary.has_conflict).toBe(false);
    });

    it("is true when any one of several conflicts qualifies", () => {
      const document = knowledgeDocument({ origin: CONVERSATION_ORIGIN });
      const deprecated = knowledgeDocument({ status: "deprecated" });
      const active = knowledgeDocument();

      const summary = conversationSummary(
        snapshot(
          [
            conflict([document.frontmatter.id, deprecated.frontmatter.id]),
            conflict([document.frontmatter.id, active.frontmatter.id]),
          ],
          [document, deprecated, active],
        ),
        document.frontmatter,
      );

      expect(summary.has_conflict).toBe(true);
    });
  });

  describe("enforcement_hint", () => {
    it.each(["hook", "skill", "permission", "prose"] as const)(
      "returns a valid %s hint without extra keys",
      (kind) => {
        const document = knowledgeDocument({
          origin: CONVERSATION_ORIGIN,
          enforcement_hint: {
            kind,
            rationale: "Repeated in every session.",
            internal: "dropped",
          },
        });

        const summary = conversationSummary(
          snapshot([], [document]),
          document.frontmatter,
        );

        expect(summary.enforcement_hint).toEqual({
          kind,
          rationale: "Repeated in every session.",
        });
        expect(ConversationSummarySchema.parse(summary)).toEqual(summary);
      },
    );

    it.each([
      ["an unknown kind", { kind: "lint", rationale: "x" }],
      ["a missing rationale", { kind: "hook" }],
      ["a non-object value", "hook"],
    ])("returns null for %s", (_label, enforcement_hint) => {
      const document = knowledgeDocument({
        origin: CONVERSATION_ORIGIN,
        enforcement_hint,
      });

      const summary = conversationSummary(
        snapshot([], [document]),
        document.frontmatter,
      );

      expect(summary.enforcement_hint).toBeNull();
    });
  });

  it("never exposes evidence or event identifiers in its output", () => {
    const document = knowledgeDocument({ origin: CONVERSATION_ORIGIN });
    const evidence = created({ knowledge_id: document.frontmatter.id });
    const payload = evidence.record.payload as {
      evidence_id: string;
      utterance_id: string;
    };

    const summary = conversationSummary(
      snapshot([evidence], [document]),
      document.frontmatter,
    );

    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain(payload.evidence_id);
    expect(serialized).not.toContain(payload.utterance_id);
    expect(serialized).not.toContain(evidence.record.record_id);
    expect(Object.keys(summary).sort()).toEqual([
      "enforcement_hint",
      "has_conflict",
      "period",
      "project_count",
      "session_count",
    ]);
  });
});

function sessionKey(name: string): string {
  return `ses_${createHash("sha256").update(name).digest("hex").slice(0, 32)}`;
}

function knowledgeDocument(
  overrides: Readonly<Record<string, unknown>> & {
    readonly status?: KnowledgeStatus;
  } = {},
): KnowledgeDocument {
  const id = createDomainId("knowledge");
  const path = `knowledge/${id}.md`;
  return parseKnowledgeDocument(
    path,
    serializeKnowledgeDocument(
      path,
      {
        category: "test",
        created_at: NOW,
        id,
        repo_id: REPO_ID,
        revision: 1,
        rule: "Prefer pnpm",
        schema_version: 1,
        scope: ["src/**"],
        severity: "should",
        status: "active",
        updated_at: NOW,
        ...overrides,
      },
      "Conversation knowledge detail.\n",
    ),
  );
}

function snapshot(
  records: readonly ProjectedCanonicalRecord[],
  knowledge: readonly KnowledgeDocument[],
): CanonicalProjectionSnapshot {
  return {
    canonicalDigest: `sha256:${"a".repeat(64)}`,
    checkpointTransactionId: null,
    domain: buildDomainProjectionSnapshot(
      records.map((item) => item.record),
      knowledge,
    ),
    knowledge,
    records,
  };
}

function record(
  recordType: string,
  payload: unknown,
  targetPath = EVIDENCE_PATH,
): ProjectedCanonicalRecord {
  const canonical: CanonicalJsonlRecord = {
    schema_version: 1,
    record_type: recordType,
    recorded_at: NOW,
    record_id: createDomainId("event"),
    transaction_id: createDomainId("transaction"),
    payload,
  };
  return { lineSha256: "0".repeat(64), record: canonical, targetPath };
}

function created(
  overrides: Readonly<Record<string, unknown>> & {
    readonly knowledge_id: string;
  },
): ProjectedCanonicalRecord {
  return record("ConversationEvidenceCreated", {
    evidence_id: createDomainId("evidence"),
    utterance_id: `utt_${"a".repeat(32)}`,
    source: "claude-code",
    session_key: sessionKey("session-1"),
    session_kind: "real",
    key_id: "0123456789abcdef",
    project_key: "project-1",
    observed_at: NOW,
    polarity: "supports",
    signals: [],
    human_tier: "human",
    status: "active",
    ...overrides,
  });
}

function lifecycle(
  recordType:
    | "ConversationEvidenceSuperseded"
    | "ConversationEvidenceWithdrawn",
  evidence: ProjectedCanonicalRecord,
): ProjectedCanonicalRecord {
  return record(recordType, {
    ...(evidence.record.payload as Record<string, unknown>),
    status:
      recordType === "ConversationEvidenceWithdrawn"
        ? "withdrawn"
        : "superseded",
  });
}

function conflict(knowledgeIds: readonly string[]): ProjectedCanonicalRecord {
  return record("ConversationConflictRecorded", {
    conflict_id: `conflict_${createDomainId("event").slice(4)}`,
    knowledge_ids: [...knowledgeIds].sort(),
    newer_knowledge_id: knowledgeIds[0],
    job_id: createDomainId("job"),
    recorded_at: NOW,
  });
}
