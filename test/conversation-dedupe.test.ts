import { describe, expect, it } from "vitest";

import {
  deduplicateUtterances,
  type DedupeCandidate,
} from "../src/conversation-dedupe.js";

const MINUTE = 60_000;
const NO_STORE = { cutoff: null, messageKeys: new Set<string>(), records: [] };

describe("deduplicateUtterances", () => {
  it("keeps the first of two copies re-sent within ten minutes", () => {
    const first = candidate({ time: 0 });
    const resent = candidate({ time: 9 * MINUTE });
    const later = candidate({ time: 20 * MINUTE });

    const result = deduplicateUtterances({
      ...NO_STORE,
      candidates: [later, resent, first],
    });

    expect(result.kept.map((kept) => kept.candidate)).toEqual([first, later]);
    expect(result.duplicates).toEqual([resent]);
  });

  it("prefers the transcript copy over a history copy of one turn", () => {
    const history = candidate({ origin: "history", time: 0 });
    const transcript = candidate({ time: MINUTE });

    const result = deduplicateUtterances({
      ...NO_STORE,
      candidates: [history, transcript],
    });

    expect(result.kept).toEqual([{ candidate: transcript, supersedes: [] }]);
    expect(result.duplicates).toEqual([history]);
  });

  it("drops a message stored by an earlier run", () => {
    const stored = candidate({ message_key: "message-1" });

    const result = deduplicateUtterances({
      ...NO_STORE,
      candidates: [stored],
      messageKeys: new Set(["message-1"]),
    });

    expect(result).toEqual({ duplicates: [stored], kept: [], repairs: [] });
  });

  it("passes an expired copy on without letting it displace a kept one", () => {
    const expired = candidate({ time: 0 });
    const live = candidate({ time: MINUTE });

    const result = deduplicateUtterances({
      ...NO_STORE,
      candidates: [live, expired],
      cutoff: MINUTE,
    });

    expect(result.kept.map((kept) => kept.candidate)).toEqual([expired, live]);
    expect(result.duplicates).toEqual([]);
  });

  it("leaves its inputs unchanged", () => {
    const candidates = Object.freeze([
      candidate({ time: MINUTE }),
      candidate({ time: 0 }),
    ]);
    const messageKeys = new Set<string>();

    deduplicateUtterances({ ...NO_STORE, candidates, messageKeys });

    expect(candidates.map((entry) => entry.time)).toEqual([MINUTE, 0]);
    expect(messageKeys.size).toBe(0);
  });
});

function candidate(overrides: Partial<DedupeCandidate>): DedupeCandidate {
  return Object.freeze({
    digest: "digest",
    message_key: null,
    origin: "transcript",
    project: "project",
    session_id: "session",
    source: "claude-code",
    source_session: true,
    time: 0,
    ...overrides,
  });
}
