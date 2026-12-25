import { describe, expect, it } from "vitest";

import {
  admitDraft,
  countSkips,
  sumCompactions,
  withLinkedCopies,
  type DraftRules,
  type UtteranceDraft,
} from "../src/conversation-store.js";

const OPEN: DraftRules = {
  cutoff: null,
  excludeProjects: [],
  purgeFilters: [],
  purgedCopies: new Set(),
};

describe("admitDraft", () => {
  it("passes a well-formed draft on", () => {
    expect(admitDraft(draft(), OPEN)).toEqual({ draft: draft() });
  });

  it.each([
    ["a lone surrogate", draft({ text: "\uD800" }), OPEN, "invalid"],
    ["a bad timestamp", draft({ timestamp: "today" }), OPEN, "invalid"],
    ["a relative path", draft({}, "relative/path"), OPEN, "invalid"],
    [
      "an excluded project",
      draft(),
      { ...OPEN, excludeProjects: ["/work"] },
      "excluded_project",
    ],
    [
      "a purged session",
      draft(),
      { ...OPEN, purgeFilters: [purge({ session_id: "session-1" })] },
      "purged",
    ],
    [
      "a turn before the retention cutoff",
      draft(),
      { ...OPEN, cutoff: Date.parse("2026-12-25T00:00:00.000Z") },
      "expired",
    ],
  ])("skips %s", (_, input, rules, skipped) => {
    expect(admitDraft(input, rules)).toEqual({ skipped });
  });

  it("keeps a turn made exactly at the retention cutoff", () => {
    const cutoff = Date.parse(draft().timestamp);

    expect(admitDraft(draft(), { ...OPEN, cutoff })).toEqual({
      draft: draft(),
    });
  });

  it("checks exclusion before purge and expiry", () => {
    expect(
      admitDraft(draft(), {
        cutoff: Number.POSITIVE_INFINITY,
        excludeProjects: ["/work"],
        purgeFilters: [purge({ session_id: "session-1" })],
        purgedCopies: new Set(),
      }),
    ).toEqual({ skipped: "excluded_project" });
  });
});

describe("countSkips", () => {
  it("counts each reason and ignores saved utterances", () => {
    expect(
      countSkips([
        { saved: "utterance-1" },
        { skipped: "duplicate" },
        { skipped: "purged" },
        { skipped: "duplicate" },
      ]),
    ).toEqual({
      duplicate: 2,
      excluded_project: 0,
      expired: 0,
      invalid: 0,
      purged: 1,
    });
  });
});

describe("sumCompactions", () => {
  it("adds every count", () => {
    const one = {
      expired: 1,
      removed_episodes: 2,
      removed_tombstones: 3,
      removed_utterances: 4,
    };

    expect(sumCompactions(one, one)).toEqual({
      expired: 2,
      removed_episodes: 4,
      removed_tombstones: 6,
      removed_utterances: 8,
    });
  });
});

describe("withLinkedCopies", () => {
  it("follows links both ways, through any number of copies", () => {
    expect(
      withLinkedCopies(
        ["b"],
        [
          { duplicate: "c", kept: "d" },
          { duplicate: "b", kept: "c" },
          { duplicate: "a", kept: "b" },
          { duplicate: "x", kept: "y" },
        ],
      ),
    ).toEqual(new Set(["a", "b", "c", "d"]));
  });

  it("matches nothing from nothing", () => {
    expect(withLinkedCopies([], [{ duplicate: "a", kept: "b" }]).size).toBe(0);
  });
});

function purge(criteria: { readonly session_id: string }) {
  return { added_at: "2026-12-24T00:00:00.000Z", ...criteria };
}

function draft(
  overrides: Partial<UtteranceDraft> = {},
  rawPath = "/work/repo",
): UtteranceDraft {
  return {
    assistant_context: null,
    detector_version: "v1",
    flags: [],
    human_confidence: "high",
    human_reasons: [],
    project: {
      kind: "repository",
      name_with_owner: "owner/repo",
      raw_path: rawPath,
      repo_id: null,
    },
    session_id: "session-1",
    session_kind: "real",
    signals: ["explicit_future"],
    source: "codex",
    source_message_id: null,
    source_origin: "transcript",
    text: "Always do this.",
    timestamp: "2026-12-24T12:00:00.000Z",
    ...overrides,
  };
}
