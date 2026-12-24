import { describe, expect, it } from "vitest";

import {
  emptyCarry,
  type FileCarry,
} from "../src/conversation-checkpoint-store.js";
import type { NormalizedUtterance } from "../src/conversation-normalizer.js";
import {
  carryAfterEvent,
  carryAfterTurn,
  carryIntoTurn,
  pseudoSessionWith,
  turnOutcome,
  type UserTurnEvent,
} from "../src/conversation-turn.js";
import { deepFreezeJson } from "../src/deep-freeze.js";

const NOON = "2026-12-24T12:00:00.000Z";
const EXCLUDED: NormalizedUtterance = { kind: "excluded", rule: "X-META" };

describe("carryAfterEvent", () => {
  it("takes the session facts that a meta event states", () => {
    const before = carry({ cwd: "/old", entrypoint: "cli" });

    expect(
      carryAfterEvent(
        before,
        { cwd: "/new", session_id: "s1", type: "meta" },
        true,
      ),
    ).toEqual({ ...before, cwd: "/new", session_id: "s1" });
  });

  it("keeps assistant text only when context is wanted", () => {
    const event = {
      text: "Done.",
      timestamp: NOON,
      type: "assistant",
    } as const;
    const before = carry();

    expect(carryAfterEvent(before, event, true)).toEqual({
      ...before,
      context: "Done.",
      last_assistant_at: NOON,
    });
    expect(carryAfterEvent(before, event, false)).toEqual({
      ...before,
      last_assistant_at: NOON,
    });
  });

  it("keeps earlier text when an assistant event has none", () => {
    const before = carry({ context: "Earlier.", last_assistant_at: NOON });

    expect(
      carryAfterEvent(
        before,
        { text: null, timestamp: null, type: "assistant" },
        true,
      ),
    ).toEqual(before);
  });

  it("queues each signal once, in the order the events came", () => {
    const rejected = { rejected: true, type: "tool_result" } as const;
    const interrupt = { type: "interrupt" } as const;

    const after = [rejected, interrupt, rejected].reduce<FileCarry>(
      (state, event) => carryAfterEvent(state, event, true),
      carry(),
    );

    expect(after.pending).toEqual(["after_reject", "after_interrupt"]);
  });

  it("ignores a tool result the user did not reject", () => {
    const before = carry();

    expect(
      carryAfterEvent(before, { rejected: false, type: "tool_result" }, true),
    ).toBe(before);
  });
});

describe("carryIntoTurn", () => {
  it("takes the session of a transcript turn but not of a history turn", () => {
    const before = carry({ cwd: "/repo", session_id: "s1" });
    const event = userEvent({ cwd: null, session_id: "s2" });

    expect(carryIntoTurn(before, event, "transcript")).toEqual({
      ...before,
      session_id: "s2",
    });
    expect(carryIntoTurn(before, event, "history")).toEqual(before);
  });
});

describe("carryAfterTurn", () => {
  const before = carry({
    context: "Done.",
    pending: ["after_reject"],
    utterances: 2,
  });

  it("only counts an excluded turn, so its signals reach the next one", () => {
    expect(carryAfterTurn(before, EXCLUDED)).toEqual({
      ...before,
      utterances: 3,
    });
  });

  it("spends the context and signals on an accepted turn", () => {
    expect(carryAfterTurn(before, accepted({ agentFormat: true }))).toEqual({
      ...before,
      agent_start: true,
      context: null,
      pending: [],
      utterances: 3,
    });
  });

  it("remembers how the session started, not how it went on", () => {
    expect(
      carryAfterTurn(
        carry({ agent_start: false }),
        accepted({ agentFormat: true }),
      ).agent_start,
    ).toBe(false);
  });
});

describe("turnOutcome", () => {
  const signalled = accepted({ signals: ["explicit_future"] });

  it.each([
    ["excluded by a rule", EXCLUDED, null, "excluded"],
    ["accepted without a signal", accepted(), 200, "no_signal"],
    ["older than --since", signalled, 101, "before_since"],
    ["exactly at --since", signalled, 100, "candidate"],
    ["signalled with no --since", signalled, null, "candidate"],
  ] as const)("judges a turn %s", (_, normalized, since, kind) => {
    expect(turnOutcome(normalized, 100, since).kind).toBe(kind);
  });

  it("names the rule that excluded the turn", () => {
    expect(turnOutcome(EXCLUDED, 100, null)).toEqual({
      kind: "excluded",
      reason: "X-META",
    });
  });
});

describe("pseudoSessionWith", () => {
  const session = pseudoSessionWith(undefined, "project", NOON);

  it("names a new session after its project and first turn", () => {
    expect(session).toEqual({
      last_timestamp: NOON,
      session_id: `pseudo:project:${NOON}`,
    });
  });

  it("extends the session within two hours and starts another after", () => {
    const within = "2026-12-24T13:59:59.999Z";
    const after = "2026-12-24T14:00:00.000Z";

    expect(pseudoSessionWith(session, "project", within)).toEqual({
      ...session,
      last_timestamp: within,
    });
    expect(pseudoSessionWith(session, "project", after).session_id).toBe(
      `pseudo:project:${after}`,
    );
  });

  it("does not move the last turn back for an earlier one", () => {
    expect(
      pseudoSessionWith(session, "project", "2026-12-24T11:00:00.000Z"),
    ).toEqual(session);
  });
});

/** Frozen, so a transition that wrote to its input would throw. */
function carry(overrides: Partial<FileCarry> = {}): FileCarry {
  return deepFreezeJson({ ...emptyCarry(), ...overrides });
}

function userEvent(overrides: Partial<UserTurnEvent> = {}): UserTurnEvent {
  return {
    cwd: "/repo",
    fields: {},
    message_id: null,
    session_id: null,
    text: "text",
    timestamp: NOON,
    type: "user",
    ...overrides,
  };
}

function accepted(
  overrides: Partial<
    Extract<NormalizedUtterance, { readonly kind: "accepted" }>
  > = {},
): Extract<NormalizedUtterance, { readonly kind: "accepted" }> {
  return {
    agentFormat: false,
    context: null,
    flags: [],
    human_confidence: "high",
    human_reasons: [],
    kind: "accepted",
    signals: [],
    text: "text",
    ...overrides,
  };
}
