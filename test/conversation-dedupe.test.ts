import { describe, expect, it } from "vitest";

import {
  deduplicateUtterances,
  type DedupeCandidate,
} from "../src/conversation-dedupe.js";
import type {
  ConversationDataRecord,
  UtteranceRecord,
} from "../src/conversation-records.js";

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

  it("treats a copy exactly on the cutoff as live", () => {
    const onCutoff = candidate({ time: MINUTE });
    const resent = candidate({ time: 2 * MINUTE });

    const result = deduplicateUtterances({
      ...NO_STORE,
      candidates: [onCutoff, resent],
      cutoff: MINUTE,
    });

    expect(result.duplicates).toEqual([resent]);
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

  it("drops a message repeated in one run, but not a second message", () => {
    const first = candidate({ message_key: "message-1", time: 0 });
    const repeated = candidate({
      digest: "edited",
      message_key: "message-1",
      time: MINUTE,
    });
    const other = candidate({
      digest: "other",
      message_key: "message-2",
      time: 2 * MINUTE,
    });

    const result = deduplicateUtterances({
      ...NO_STORE,
      candidates: [first, repeated, other],
    });

    expect(result.kept.map((kept) => kept.candidate)).toEqual([first, other]);
    expect(result.duplicates).toEqual([repeated]);
  });

  it("counts a copy exactly ten minutes later as a re-send, and no later one", () => {
    const first = candidate({ time: 0 });
    const onTheLimit = candidate({ time: 10 * MINUTE });
    const pastTheLimit = candidate({ time: 10 * MINUTE + 1 });

    const result = deduplicateUtterances({
      ...NO_STORE,
      candidates: [first, onTheLimit, pastTheLimit],
    });

    expect(result.duplicates).toEqual([onTheLimit]);
    expect(result.kept.map((kept) => kept.candidate)).toEqual([
      first,
      pastTheLimit,
    ]);
  });

  it("measures a re-send from any copy kept so far", () => {
    const first = candidate({ time: 0 });
    const second = candidate({ time: 11 * MINUTE });
    const resent = candidate({ time: 12 * MINUTE });

    const result = deduplicateUtterances({
      ...NO_STORE,
      candidates: [first, second, resent],
    });

    expect(result.duplicates).toEqual([resent]);
  });

  it.each([
    ["another session", { session_id: "other" }],
    ["another text", { digest: "other" }],
    ["another source", { source: "codex" }],
  ] satisfies [string, Partial<DedupeCandidate>][])(
    "keeps a copy from %s",
    (_, difference) => {
      const first = candidate({ time: 0 });
      const other = candidate({ time: MINUTE, ...difference });

      const result = deduplicateUtterances({
        ...NO_STORE,
        candidates: [first, other],
      });

      expect(result.duplicates).toEqual([]);
      expect(result.kept).toHaveLength(2);
    },
  );

  it("considers the transcript copy first at one instant", () => {
    const history = candidate({ message_key: "message-1", origin: "history" });
    const transcript = candidate({ message_key: "message-1" });

    for (const candidates of [
      [history, transcript],
      [transcript, history],
    ]) {
      const result = deduplicateUtterances({ ...NO_STORE, candidates });

      expect(result.kept.map((kept) => kept.candidate)).toEqual([transcript]);
      expect(result.duplicates).toEqual([history]);
    }
  });

  it("orders expired copies by time ahead of the live ones", () => {
    const [first, second, live] = [0, MINUTE, 30 * MINUTE].map((time) =>
      candidate({ time }),
    ) as [DedupeCandidate, DedupeCandidate, DedupeCandidate];

    const result = deduplicateUtterances({
      ...NO_STORE,
      candidates: [live, second, first],
      cutoff: 30 * MINUTE,
    });

    expect(result.kept).toEqual(
      [first, second, live].map((kept) => ({
        candidate: kept,
        supersedes: [],
      })),
    );
  });

  it.each([
    ["the same project", { session_id: "other" }, true],
    ["the same real session", { project: "other" }, true],
    ["ten minutes apart", { time: 10 * MINUTE }, true],
    ["over ten minutes apart", { time: 10 * MINUTE + 1 }, false],
    ["neither in common", { project: "other", session_id: "other" }, false],
    ["another text", { digest: "other" }, false],
    ["another source", { source: "codex" }, false],
    [
      "a session ID that is only a file name",
      { project: "other", source_session: false },
      false,
    ],
  ] satisfies [string, Partial<DedupeCandidate>, boolean][])(
    "tells whether a history copy matches a transcript copy: %s",
    (_, difference, matches) => {
      const transcript = candidate({});
      const history = candidate({ origin: "history", ...difference });

      const result = deduplicateUtterances({
        ...NO_STORE,
        candidates: [transcript, history],
      });

      expect(result.duplicates).toEqual(matches ? [history] : []);
    },
  );

  it("does not match copies that both lack a project and a real session", () => {
    const unknown = { project: null, source_session: false };

    const result = deduplicateUtterances({
      ...NO_STORE,
      candidates: [
        candidate(unknown),
        candidate({ origin: "history", ...unknown }),
      ],
    });

    expect(result.duplicates).toEqual([]);
  });

  describe("against stored copies", () => {
    it("drops a re-send of a stored copy, up to ten minutes either way", () => {
      const near = candidate({ time: 20 * MINUTE });
      const far = candidate({ time: 41 * MINUTE });

      const result = deduplicateUtterances({
        ...NO_STORE,
        candidates: [near, far],
        records: [stored("a", { time: 0 }), stored("b", { time: 30 * MINUTE })],
      });

      expect(result.duplicates).toEqual([near]);
      expect(result.kept.map((kept) => kept.candidate)).toEqual([far]);
    });

    it("drops a history copy of a stored transcript copy", () => {
      const history = candidate({ origin: "history", session_id: "other" });

      const result = deduplicateUtterances({
        ...NO_STORE,
        candidates: [history],
        records: [stored("a", {})],
      });

      expect(result).toEqual({ duplicates: [history], kept: [], repairs: [] });
    });

    it("keeps a history copy beside another stored history copy", () => {
      const history = candidate({ origin: "history", session_id: "other" });

      const result = deduplicateUtterances({
        ...NO_STORE,
        candidates: [history],
        records: [stored("a", { source_origin: "history" })],
      });

      expect(result.duplicates).toEqual([]);
    });

    it("ignores a stored transcript copy that was itself replaced", () => {
      const history = candidate({ origin: "history", session_id: "other" });

      const result = deduplicateUtterances({
        ...NO_STORE,
        candidates: [history],
        records: [stored("a", {}), superseded("a", "b")],
      });

      expect(result.duplicates).toEqual([]);
    });

    it("lets a transcript copy replace the stored history copies it matches", () => {
      const transcript = candidate({ time: 5 * MINUTE });

      const result = deduplicateUtterances({
        ...NO_STORE,
        candidates: [transcript],
        records: [
          stored("same", { source_origin: "history" }),
          stored("replaced", { source_origin: "history" }),
          superseded("replaced", "elsewhere"),
          stored("late", { source_origin: "history", time: 16 * MINUTE }),
          stored("text", { source_origin: "history", text_digest: "other" }),
          stored("source", { source_origin: "history", source: "codex" }),
        ],
      });

      expect(result.kept).toEqual([
        { candidate: transcript, supersedes: ["same"] },
      ]);
    });

    it("never has a history copy replace another one", () => {
      const history = candidate({ origin: "history", session_id: "other" });

      const result = deduplicateUtterances({
        ...NO_STORE,
        candidates: [history],
        records: [stored("a", { source_origin: "history" })],
      });

      expect(result.kept).toEqual([{ candidate: history, supersedes: [] }]);
    });

    it("links copies an interrupted run left apart to the first match", () => {
      const transcript = candidate({ session_id: "third", time: 2 * MINUTE });

      const result = deduplicateUtterances({
        ...NO_STORE,
        candidates: [transcript],
        records: [
          stored("history", { source_origin: "history" }),
          stored("unrelated", {
            project: null,
            session_id: "other",
            source_origin: "history",
          }),
          stored("first", { time: MINUTE }),
          stored("second", { session_id: "other", time: 2 * MINUTE }),
        ],
      });

      expect(result.repairs).toEqual([
        { superseded_by: "first", utterance_id: "history" },
        { superseded_by: "second", utterance_id: "unrelated" },
      ]);
      // Repaired copies are already linked, so the new copy claims neither.
      expect(result.kept).toEqual([{ candidate: transcript, supersedes: [] }]);
    });

    it("matches a stored copy on the cutoff but none before it", () => {
      const resent = candidate({ time: 6 * MINUTE });
      const records = [stored("a", { time: 5 * MINUTE })];

      expect(
        deduplicateUtterances({
          ...NO_STORE,
          candidates: [resent],
          cutoff: 5 * MINUTE,
          records,
        }).duplicates,
      ).toEqual([resent]);
      expect(
        deduplicateUtterances({
          ...NO_STORE,
          candidates: [resent],
          cutoff: 5 * MINUTE + 1,
          records,
        }).duplicates,
      ).toEqual([]);
    });

    it.each([
      ["a pseudo session", { session_kind: "pseudo" }],
      ["a real session", { session_kind: "real" }],
    ] satisfies [string, StoredOverrides][])(
      "compares sessions only when both are real: %s",
      (_, overrides) => {
        const history = candidate({ origin: "history", project: null });

        const result = deduplicateUtterances({
          ...NO_STORE,
          candidates: [history],
          records: [stored("a", { project: null, ...overrides })],
        });

        expect(result.duplicates).toEqual(
          overrides.session_kind === "real" ? [history] : [],
        );
      },
    );

    it("does not pair stored copies that both lack a project", () => {
      const result = deduplicateUtterances({
        ...NO_STORE,
        candidates: [],
        records: [
          stored("history", {
            project: null,
            session_id: "other",
            source_origin: "history",
          }),
          stored("transcript", { project: null }),
        ],
      });

      expect(result.repairs).toEqual([]);
    });
  });
});

type StoredOverrides = Partial<
  Pick<
    UtteranceRecord,
    "session_id" | "session_kind" | "source" | "source_origin" | "text_digest"
  >
> & { readonly project?: null; readonly time?: number };

/** A stored copy of `candidate()`, in the project whose HMAC is `project`. */
function stored(
  id: string,
  { project, time = 0, ...overrides }: StoredOverrides,
): ConversationDataRecord {
  return {
    context: null,
    detector_version: "1",
    flags: [],
    human_confidence: "high",
    human_reasons: [],
    masking_version: "1",
    project: {
      kind: "unregistered",
      name_with_owner: null,
      path: null,
      path_prefix_hmacs: project === null ? [] : ["project"],
      repo_id: null,
    },
    redactions: [],
    session_id: "session",
    session_kind: "real",
    signals: [],
    source: "claude-code",
    source_origin: "transcript",
    text: "text" as UtteranceRecord["text"],
    text_digest: "digest",
    timestamp: new Date(time).toISOString(),
    type: "utterance",
    utterance_id: id,
    ...overrides,
  };
}

function superseded(id: string, by: string): ConversationDataRecord {
  return { superseded_by: by, type: "superseded", utterance_id: id };
}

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
