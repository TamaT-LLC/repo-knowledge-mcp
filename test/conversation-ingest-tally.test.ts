import { describe, expect, it } from "vitest";

import {
  IngestTally,
  planProjectUpdates,
  supersededPairs,
  type PendingCwd,
} from "../src/conversation-ingest-service.js";
import type { NormalizedUtterance } from "../src/conversation-normalizer.js";

const NOON = "2026-12-24T12:00:00.000Z";
const ACCEPTED: Extract<NormalizedUtterance, { readonly kind: "accepted" }> = {
  agentFormat: false,
  context: null,
  flags: [],
  human_confidence: "medium",
  human_reasons: ["H-FAST-LONG"],
  kind: "accepted",
  signals: ["explicit_future"],
  text: "text",
};

describe("IngestTally", () => {
  it("counts each turn by what became of it", () => {
    const tally = new IngestTally();
    tally.countFile("codex", 12);
    tally.countTurn("codex", { kind: "excluded", reason: "X-META" });
    tally.countTurn("codex", { accepted: ACCEPTED, kind: "no_signal" });
    tally.countTurn("codex", { accepted: ACCEPTED, kind: "before_since" });
    tally.countTurn("codex", { accepted: ACCEPTED, kind: "candidate" });
    tally.countStored("codex", ["explicit_future", "after_reject"]);

    expect(tally.counts()).toEqual({
      by_source: { "claude-code": 0, codex: 1 },
      excluded_by_reason: { "X-META": 1, before_since: 1 },
      files_read: 1,
      lines_read: 12,
      stored: 1,
    });
    expect(
      tally.addedTo(new IngestTally().addedTo(zeroTotals())).codex,
    ).toEqual({
      by_confidence: { medium: 3 },
      by_signal: { after_reject: 1, explicit_future: 1 },
      excluded_by_reason: { "X-META": 1, before_since: 1 },
      files_read: 1,
      lines_read: 12,
      no_signal: 1,
      stored: 1,
      utterances: 4,
    });
  });

  it("adds a run to earlier totals without changing them", () => {
    const tally = new IngestTally();
    tally.countExcluded("claude-code", "purged");
    const first = tally.addedTo(zeroTotals());
    const second = tally.addedTo(first);

    expect(first["claude-code"].excluded_by_reason).toEqual({ purged: 1 });
    expect(second["claude-code"].excluded_by_reason).toEqual({ purged: 2 });
  });
});

describe("counts", () => {
  it("lists reasons by name, whichever came first", () => {
    const tally = new IngestTally();
    tally.countExcluded("codex", "purged");
    tally.countExcluded("claude-code", "X-DUP");

    expect(Object.keys(tally.counts().excluded_by_reason)).toEqual([
      "X-DUP",
      "purged",
    ]);
  });
});

describe("planProjectUpdates", () => {
  const pending = { kind: "unresolved", name_with_owner: null } as const;
  const repository = { kind: "repository", name_with_owner: "o/r" } as const;

  it("moves a key once every cwd behind it resolves alike", () => {
    const plan = planProjectUpdates([
      attempt("/a", repository),
      attempt("/a/sub", repository),
    ]);

    expect(plan.held).toEqual([]);
    expect([...plan.updates]).toEqual([
      ["key", expect.objectContaining({ ...repository, from: pending })],
    ]);
  });

  it.each([
    ["disagree", { kind: "repository", name_with_owner: "o/other" } as const],
    ["ran out of time", null],
  ])("holds every cwd of a key when they %s", (_, second) => {
    const plan = planProjectUpdates([
      attempt("/a", repository),
      attempt("/a/sub", second),
    ]);

    expect(plan.held).toEqual(["/a", "/a/sub"]);
    expect(plan.updates.size).toBe(0);
  });

  it("drops a cwd that resolved to what it already was", () => {
    const plan = planProjectUpdates([attempt("/a", pending)]);

    expect(plan.held).toEqual([]);
    expect(plan.updates.size).toBe(0);
  });

  function attempt(
    cwd: string,
    resolved: Pick<
      NonNullable<PendingCwd["resolved"]>,
      "kind" | "name_with_owner"
    > | null,
  ): PendingCwd {
    return {
      cwd,
      previous: { ...pending, resolved_at: NOON },
      projectKey: "key",
      resolved: resolved === null ? null : { ...resolved, repo_id: null },
    };
  }
});

describe("supersededPairs", () => {
  it("links stored utterances only", () => {
    expect(
      supersededPairs(
        [{ supersedes: ["old-1", "old-2"] }, { supersedes: ["old-3"] }],
        [{ saved: "new-1" }, { skipped: "purged" }],
      ),
    ).toEqual([
      { superseded_by: "new-1", utterance_id: "old-1" },
      { superseded_by: "new-1", utterance_id: "old-2" },
    ]);
  });
});

function zeroTotals(): Parameters<IngestTally["addedTo"]>[0] {
  const zero = () => ({
    by_confidence: {},
    by_signal: {},
    excluded_by_reason: {},
    files_read: 0,
    lines_read: 0,
    no_signal: 0,
    stored: 0,
    utterances: 0,
  });
  return { "claude-code": zero(), codex: zero() };
}
