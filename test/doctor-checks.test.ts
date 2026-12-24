import { describe, expect, it } from "vitest";

import { parseRepoKnowledgeConfig } from "../src/config.js";
import {
  findDerivedMismatches,
  findForeignRepoIds,
  findOrphanEvidence,
} from "../src/doctor/checks-canonical.js";
import { resolveLocalBinding } from "../src/doctor/checks-github.js";
import { transmissionConsent } from "../src/doctor/checks-runtime.js";
import {
  buildDomainProjectionSnapshot,
  type DomainProjectionSnapshot,
  type ProjectedKnowledge,
} from "../src/domain-projection.js";
import type { KnowledgeEvidence } from "../src/domain-schemas.js";
import type { KnowledgeDocument } from "../src/knowledge-document.js";

const REPO_ID = "R_repo";
const NOW = "2026-08-06T12:00:00.000Z";
const KNOWLEDGE_ID = "kn_01ARZ3NDEKTSV4RRFFQ69G5FAV";

describe("resolveLocalBinding", () => {
  const entry = { aliases: ["old/name"], currentName: "new/name", path: "p" };
  const entries = new Map([[REPO_ID, entry]]);
  const identity = { currentName: "new/name", repoId: REPO_ID };

  it.each([
    ["the current name", "new/name", null],
    ["an alias", "old/name", null],
    ["the GitHub identity alone", null, identity],
  ])("binds by %s", (_, target, known) => {
    expect(resolveLocalBinding(entries, target, known)).toEqual({
      entry,
      kind: "bound",
      repoId: REPO_ID,
    });
  });

  it("reports a rename seen on GitHub", () => {
    expect(
      resolveLocalBinding(entries, "new/name", {
        currentName: "newer/name",
        repoId: REPO_ID,
      }),
    ).toMatchObject({ githubName: "newer/name", kind: "renamed" });
  });

  it("reports a name that GitHub gives to another repository", () => {
    expect(
      resolveLocalBinding(entries, "new/name", {
        ...identity,
        repoId: "R_other",
      }),
    ).toEqual({
      githubRepoId: "R_other",
      kind: "identity_conflict",
      registryRepoId: REPO_ID,
    });
  });

  it("does not choose between two entries that share a name", () => {
    expect(
      resolveLocalBinding(
        new Map([...entries, ["R_other", entry]]),
        "new/name",
        identity,
      ),
    ).toEqual({ kind: "ambiguous_name" });
  });

  it.each([
    ["an unknown name", "no/entry", null],
    ["nothing to look up", null, null],
    ["an unknown identity", null, { ...identity, repoId: "R_other" }],
  ])("is unregistered for %s", (_, target, known) => {
    expect(resolveLocalBinding(entries, target, known)).toEqual({
      kind: "unregistered",
    });
  });
});

describe("transmissionConsent", () => {
  const config = parseRepoKnowledgeConfig({
    llm: {
      allowCloudTransmission: true,
      mode: "anthropic",
      model: "claude",
    },
    mergeClassifier: { allowCloudTransmission: true, mode: "provider" },
    repoPolicies: { "owner/closed": { allowCloudTransmission: false } },
  });

  it("uses the global consent without a repository", () => {
    expect(transmissionConsent(config, null)).toEqual({
      mergeClassifier: {
        effective_consent: true,
        enabled: false,
        global_consent: true,
        repository_override: null,
      },
      provider: {
        effective_consent: true,
        enabled: true,
        global_consent: true,
        repository_override: null,
      },
    });
  });

  it("lets a repository opt out", () => {
    expect(transmissionConsent(config, "owner/closed").provider).toEqual({
      effective_consent: false,
      enabled: false,
      global_consent: true,
      repository_override: false,
    });
  });
});

describe("canonical content checks", () => {
  it("finds documents and records of another repository", () => {
    expect(
      findForeignRepoIds(
        {
          canonicalDigest: "digest",
          knowledge: [document({}), document({ repo_id: "R_other" })],
          records: [
            record("evt_same", { repo_id: REPO_ID }),
            record("evt_none", {}),
            record("evt_other", { repo_id: "R_other" }),
          ],
        },
        REPO_ID,
      ),
    ).toEqual([
      { actual: "R_other", expected: REPO_ID, path: "knowledge/a.md" },
      {
        actual: "R_other",
        expected: REPO_ID,
        path: "events/a.jsonl",
        record_id: "evt_other",
      },
    ]);
  });

  it("finds evidence whose knowledge is gone from this repository", () => {
    const orphan = evidence({ knowledge_id: "kn_missing" });

    expect(
      findOrphanEvidence(
        { canonicalDigest: "digest", knowledge: [], records: [] },
        {
          ...projectionWith(knowledge()),
          evidence: [
            evidence({}),
            orphan,
            evidence({ knowledge_id: "kn_missing", repo_id: "R_other" }),
          ],
        },
        REPO_ID,
      ),
    ).toMatchObject([
      { evidence_id: orphan.evidence_id, knowledge_id: "kn_missing" },
    ]);
  });

  it("compares only the derived fields a document states", () => {
    expect(
      findDerivedMismatches(
        [
          document({ applied_count: 5, evidence_count: 2 }),
          document({ id: "kn_unprojected", evidence_count: 9 }),
        ],
        projectionWith(knowledge()),
      ),
    ).toEqual([
      {
        actual: 5,
        expected: 1,
        field: "applied_count",
        path: "knowledge/a.md",
      },
    ]);
  });
});

function projectionWith(
  ...items: readonly ProjectedKnowledge[]
): DomainProjectionSnapshot {
  return { ...buildDomainProjectionSnapshot([], []), knowledge: items };
}

function knowledge(): ProjectedKnowledge {
  return {
    appliedCount: 1,
    category: "architecture",
    createdAt: NOW,
    detail: "Detail",
    etag: "etag",
    evidenceCount: 2,
    falsePositiveCount: 0,
    id: KNOWLEDGE_ID,
    notApplicableCount: 0,
    path: "knowledge/a.md",
    repoId: REPO_ID,
    revision: 1,
    rule: "Rule",
    scope: [],
    severity: "should",
    sources: [],
    status: "active",
    updatedAt: NOW,
    violationCount: 0,
  };
}

function document(
  frontmatter: Readonly<Record<string, unknown>>,
): KnowledgeDocument {
  return {
    body: "Detail",
    etag: "etag",
    frontmatter: {
      id: KNOWLEDGE_ID,
      repo_id: REPO_ID,
      revision: 1,
      rule: "Rule",
      schema_version: 1,
      ...frontmatter,
    },
    path: "knowledge/a.md",
    revision: 1,
  };
}

function record(recordId: string, payload: object) {
  return {
    lineSha256: "a".repeat(64),
    record: {
      payload,
      record_id: recordId,
      record_type: "Example",
      recorded_at: NOW,
      schema_version: 1 as const,
      transaction_id: "txn_1",
    },
    targetPath: "events/a.jsonl",
  };
}

function evidence(overrides: Partial<KnowledgeEvidence>): KnowledgeEvidence {
  return {
    comment_ids: ["comment-1"],
    content_fingerprint: `sha256:${"a".repeat(64)}`,
    eligible_for_count: true,
    evidence_id: "ev_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    knowledge_id: KNOWLEDGE_ID,
    observed_at: NOW,
    pr_number: 7,
    repo_id: REPO_ID,
    status: "active",
    thread_id: "thread-1",
    ...overrides,
  } as KnowledgeEvidence;
}
