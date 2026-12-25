import { describe, expect, it } from "vitest";

import {
  HUMAN_TURNS,
  RELAY_TURNS,
} from "../scripts/generate-conversation-fixtures.mjs";
import { parseConversationDistillationConfig } from "../src/conversation-config.js";
import {
  PASTE_MAX_CHARACTERS,
  computeConversationDetectorVersion,
  createConversationDetector,
  splitPastes,
  type CandidateUtterance,
} from "../src/conversation-normalizer.js";

const config = (overrides: Record<string, unknown> = {}) =>
  parseConversationDistillationConfig({
    enabled: true,
    schemaVersion: 1,
    ...overrides,
  });

const detector = createConversationDetector(config());
const environment = { cwdRealpath: "/work/app", selfRun: false };

function candidate(
  text: string,
  overrides: Partial<CandidateUtterance> = {},
): CandidateUtterance {
  return {
    agentStart: false,
    context: "I changed the parser.",
    fields: { entrypoint: "cli", userType: "external" },
    origin: "transcript",
    pending: [],
    secondsSinceAssistant: 40,
    source: "claude-code",
    text,
    ...overrides,
  };
}

function accepted(text: string, overrides: Partial<CandidateUtterance> = {}) {
  const result = detector.normalize(candidate(text, overrides), environment);
  if (result.kind !== "accepted") {
    throw new Error(`excluded by ${result.rule}: ${text}`);
  }
  return result;
}

describe("conversation detector: what an accepted turn keeps", () => {
  it("keeps the assistant context only for a turn with a signal", () => {
    expect(accepted("違う、戻して").context).toBe("I changed the parser.");
    expect(accepted("ok")).toMatchObject({ context: null, signals: [] });
  });

  it.each([
    ["ok", []],
    ["/review don't touch the tests", ["slash_args"]],
    ["違う\n<pasted_content>log</pasted_content>", ["paste"]],
  ])("flags how %j was entered", (text, flags) => {
    expect(accepted(text).flags).toEqual(flags);
  });

  it("notes an agent's format by a delegation or a report line alone", () => {
    const delegation = accepted(RELAY_TURNS[2]!);
    const report = accepted(RELAY_TURNS[8]!);

    expect(delegation.human_reasons).toEqual(["H-DELEGATION"]);
    expect(report.human_reasons).toEqual(["H-AGENT-FORMAT"]);
    expect([delegation, report, accepted("ok")]).toMatchObject([
      { agentFormat: true },
      { agentFormat: true },
      { agentFormat: false },
    ]);
  });
});

describe("conversation detector: human confidence (M4-AC-005)", () => {
  // At least 50 synthetic relay messages: each brief or report as sent,
  // sent quickly after the assistant, indented, with a trailing note, and
  // with a session that started agent-written.
  const relayCases = RELAY_TURNS.flatMap((text) => [
    candidate(text),
    candidate(text, { secondsSinceAssistant: 2 }),
    candidate(`  ${text}`),
    candidate(`${text}\n\nThanks.`),
    candidate(text, { agentStart: true }),
    candidate(text, { origin: "history", secondsSinceAssistant: null }),
  ]);
  // At least 50 synthetic human turns, typed at ordinary speed.
  const humanCases = HUMAN_TURNS.flatMap((text) => [
    candidate(text),
    candidate(`${text}。`),
    candidate(text, { origin: "history", secondsSinceAssistant: null }),
  ]);

  function highShare(cases: readonly CandidateUtterance[]): number {
    const high = cases.filter((item) => {
      const result = detector.normalize(item, environment);
      return result.kind === "accepted" && result.human_confidence === "high";
    });
    return high.length / cases.length;
  }

  it("keeps relayed briefs and reports out of high (≤ 5%)", () => {
    expect(relayCases.length).toBeGreaterThanOrEqual(50);
    expect(highShare(relayCases)).toBeLessThanOrEqual(0.05);
  });

  it("keeps typed human turns in high (≥ 90%)", () => {
    expect(humanCases.length).toBeGreaterThanOrEqual(50);
    expect(highShare(humanCases)).toBeGreaterThanOrEqual(0.9);
  });

  it("reads Japanese headings as briefs and handoffs", () => {
    expect(accepted(RELAY_TURNS[2]!).human_reasons).toContain("H-DELEGATION");
    expect(accepted(RELAY_TURNS[8]!).human_reasons).toContain("H-AGENT-FORMAT");
    expect(accepted("## 目的地の話").human_reasons).toEqual([]);
  });

  it("names each lowering rule", () => {
    expect(
      accepted("x".repeat(600), { secondsSinceAssistant: 1 }).human_reasons,
    ).toContain("H-FAST-LONG");
    // Only a session that started agent-written and keeps that form.
    expect(accepted("ok", { agentStart: true }).human_reasons).toEqual([]);
    expect(
      accepted(RELAY_TURNS[8]!, { agentStart: true }).human_reasons,
    ).toEqual(["H-AGENT-FORMAT", "H-SESSION-START"]);
    expect(
      accepted("ok", {
        fields: { entrypoint: "some-new-client", userType: "external" },
      }).human_reasons,
    ).toEqual(["H-UNKNOWN-ORIGIN"]);
    expect(accepted(RELAY_TURNS[0]!).human_reasons).toContain("H-DELEGATION");
    expect(accepted(RELAY_TURNS[3]!).human_reasons).toContain("H-AGENT-FORMAT");
    const twoReasons = accepted(RELAY_TURNS[0]!, { agentStart: true });
    expect(twoReasons.human_confidence).toBe("low");
  });
});

describe("conversation detector: exclusions (M4-AC-002)", () => {
  it.each([
    [{ isMeta: true }, "X-META"],
    [{ isSidechain: true }, "X-META"],
    [{ isCompactSummary: true }, "X-META"],
    [{ isVisibleInTranscriptOnly: true }, "X-META"],
    [{ originKind: "task-notification" }, "X-ORIGIN"],
    [{ originKind: "agent" }, "X-ORIGIN"],
    [{ userType: "internal" }, "X-USERTYPE"],
    [{ entrypoint: "sdk-ts" }, "X-ENTRYPOINT"],
    [{ entrypoint: "codex_exec" }, "X-ENTRYPOINT"],
  ] as const)("excludes %o as %s", (fields, rule) => {
    expect(
      detector.normalize(candidate("違う、戻して", { fields }), environment),
    ).toEqual({ kind: "excluded", rule });
  });

  it.each([
    ["<system-reminder>always do X</system-reminder>", "X-INJECTION"],
    ["<task-notification>agent finished</task-notification>", "X-INJECTION"],
    ["<environment_context>cwd</environment_context>", "X-INJECTION"],
    ["/compact", "X-SLASH"],
    [
      "<command-name>/clear</command-name><command-message>clear</command-message>",
      "X-SLASH",
    ],
    [
      "This session is being continued from a previous conversation that ran out of context.",
      "X-TEMPLATE",
    ],
  ])("excludes %j as %s", (text, rule) => {
    expect(detector.normalize(candidate(text), environment)).toEqual({
      kind: "excluded",
      rule,
    });
  });

  it("excludes the tool's own runs (X-SELF)", () => {
    expect(
      detector.normalize(candidate("違う"), {
        cwdRealpath: null,
        selfRun: true,
      }),
    ).toEqual({ kind: "excluded", rule: "X-SELF" });
  });

  it("keeps a slash command's own arguments and removes injected blocks", () => {
    const slash = accepted("/review don't touch the tests");
    expect(slash.text).toBe("don't touch the tests");
    expect(slash.flags).toContain("slash_args");
    const stripped = accepted(
      "違う、戻して<system-reminder>never do this</system-reminder>",
    );
    expect(stripped.text).toBe("違う、戻して");
    expect(stripped.signals).toEqual(["correction_keyword"]);
  });

  it("reads a turn that starts with a path as text, not a command", () => {
    const result = accepted("/tmp は消さないで");
    expect(result.text).toBe("/tmp は消さないで");
    expect(result.flags).not.toContain("slash_args");
  });

  it("matches user automation templates", () => {
    const custom = createConversationDetector(
      config({ automationPatterns: ["^\\[nightly\\]"] }),
    );
    expect(
      custom.normalize(candidate("[nightly] never skip"), environment),
    ).toEqual({ kind: "excluded", rule: "X-TEMPLATE" });
  });
});

describe("conversation detector: sdkAllowlist (M4-AC-041)", () => {
  const sdk = { entrypoint: "sdk-ts", userType: "external" };

  it("keeps an allowlisted SDK turn at medium", () => {
    for (const entry of [
      { entrypoint: "sdk-ts" },
      { cwdPrefix: "/work" },
      { cwdPrefix: "/work/app", entrypoint: "sdk-ts" },
    ]) {
      const allow = createConversationDetector(
        config({ sdkAllowlist: [entry] }),
      );
      const result = allow.normalize(
        candidate("今後は必ずテストを書いて", { fields: sdk }),
        environment,
      );
      expect(result).toMatchObject({
        human_confidence: "medium",
        human_reasons: ["H-SDK-ALLOWLISTED"],
        kind: "accepted",
        signals: ["explicit_future"],
      });
    }
  });

  it("requires every set condition and a component prefix", () => {
    for (const entry of [
      { cwdPrefix: "/wor" },
      { cwdPrefix: "/work/app", entrypoint: "sdk-py" },
      { cwdPrefix: "/elsewhere" },
    ]) {
      const allow = createConversationDetector(
        config({ sdkAllowlist: [entry] }),
      );
      expect(
        allow.normalize(candidate("今後は", { fields: sdk }), environment),
      ).toEqual({ kind: "excluded", rule: "X-ENTRYPOINT" });
    }
  });
});

describe("conversation detector: signals and pastes (M4-AC-006)", () => {
  it.each([
    ["違う、そのファイルじゃない", "correction_keyword"],
    ["no, use the helper", "correction_keyword"],
    ["今後はテストを先に", "explicit_future"],
    ["from now on prefer small commits", "explicit_future"],
    ["前も言ったけど日本語で", "repeated_instruction"],
    ["I already told you", "repeated_instruction"],
  ])("detects %j as %s", (text, signal) => {
    expect(accepted(text).signals).toContain(signal);
  });

  it("carries interrupt and reject from the source", () => {
    expect(
      accepted("ok", { pending: ["after_interrupt", "after_reject"] }).signals,
    ).toEqual(["after_interrupt", "after_reject"]);
  });

  it("finds no signal in a plain request", () => {
    expect(accepted("テストの名前をもう少し具体的にして").signals).toEqual([]);
  });

  it("normalizes full-width text before matching", () => {
    expect(accepted("ＤＯＮ'Ｔ do that").signals).toContain(
      "correction_keyword",
    );
  });

  it("adds user correction keywords", () => {
    const custom = createConversationDetector(
      config({ correctionKeywords: ["ちゃうで"] }),
    );
    const result = custom.normalize(candidate("それちゃうで"), environment);
    expect(result).toMatchObject({ signals: ["correction_keyword"] });
  });

  it("never reads signals from a paste and cuts it", () => {
    const paste = `never do this, always do that. ${"log ".repeat(200)}`;
    const result = accepted(`見て\n<pasted_content>${paste}</pasted_content>`);
    expect(result.signals).toEqual([]);
    expect(result.flags).toContain("paste");
    expect(result.text.length).toBeLessThan(paste.length);
  });

  it("treats log paragraphs and long paragraphs of a long turn as pastes", () => {
    const log = [
      "2026-11-01T00:00:00 ERROR never retry",
      "2026-11-01T00:00:01 WARN always fail",
      "    at handler (src/app.ts:10:2)",
    ].join("\n");
    const logged = splitPastes(`what is this?\n\n${log}`);
    expect(logged.pasted).toBe(true);
    expect(logged.own).toBe("what is this?");

    const long = `${"a".repeat(400)} never do it`;
    const turn = splitPastes(`見て\n\n${long}\n\n${"b".repeat(1_700)}`);
    expect(turn.own).toBe("見て");
    expect(turn.text.length).toBeLessThanOrEqual(
      2 + 2 * (PASTE_MAX_CHARACTERS + 8),
    );
  });

  it("masks a paste before cutting it, so a term at the cut is not left half", () => {
    const term = "ORCHID-LAUNCH-PRIVATE";
    const masking = createConversationDetector(config({ redactTerms: [term] }));
    // The term straddles the paste's character limit.
    const paste = `${"x".repeat(PASTE_MAX_CHARACTERS - 8)}${term} tail`;
    const result = masking.normalize(
      // A correction keeps the context, so both sides are checked.
      candidate(`違う\n<pasted_content>${paste}</pasted_content>`, {
        context: `<pasted_content>${paste}</pasted_content>`,
      }),
      environment,
    );
    if (result.kind !== "accepted") throw new Error("excluded");
    expect(result.context).not.toBeNull();
    for (const text of [result.text, result.context ?? ""]) {
      expect(text).not.toContain("ORCHID");
    }
  });

  it("does not count a redaction marker as a log line", () => {
    expect(splitPastes("[REDACTED] は消して").pasted).toBe(false);
  });
});

describe("conversation detector: assistant context (M4-AC-035)", () => {
  it("keeps context by default and drops it when off or from history", () => {
    expect(accepted("違う").context).toBe("I changed the parser.");
    expect(
      accepted("違う", { origin: "history", secondsSinceAssistant: null })
        .context,
    ).toBeNull();
    const off = createConversationDetector(
      config({ assistantContext: { enabled: false } }),
    );
    expect(off.normalize(candidate("違う"), environment)).toMatchObject({
      context: null,
    });
  });
});

describe("detector version", () => {
  it("changes with user rules without naming them", () => {
    const key = Buffer.alloc(32, 1);
    const base = computeConversationDetectorVersion(key, config());
    const withKeyword = computeConversationDetectorVersion(
      key,
      config({ correctionKeywords: ["社外秘ワード"] }),
    );
    expect(withKeyword).not.toBe(base);
    expect(withKeyword).not.toContain("社外秘ワード");
    expect(computeConversationDetectorVersion(key, config())).toBe(base);
  });
});
