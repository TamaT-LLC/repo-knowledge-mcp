import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CONVERSATION_CONFIG_FILE_NAME } from "../src/conversation-config.js";
import { KnowledgeReadService } from "../src/experimental.js";
import {
  APP,
  CONVERSATION_CONFIG,
  type ConversationDistillationHarness,
  createConversationDistillationHarness,
  GLOBAL,
  LIB,
} from "./support/conversation-distillation-harness.js";
import { PtySession, writePtyBridge } from "./support/pty-session.js";

const ACTIONS = "Action ([a]pprove / [r]eject / [s]kip / [e]dit";
const SDK_ALLOWLISTED = {
  human_confidence: "medium",
  human_reasons: ["H-SDK-ALLOWLISTED"],
} as const;

let root: string;
let runner: string;
let harness: ConversationDistillationHarness;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "rk-review-home-"));
  runner = await mkdtemp(join(tmpdir(), "rk-review-runner-"));
  // Names the repository without a network; nothing else calls GitHub.
  await writeFile(
    join(runner, "gh"),
    `#!/bin/sh\necho '${JSON.stringify({
      data: { repository: { id: APP.repo_id, nameWithOwner: "octo/app" } },
    })}'\n`,
    { mode: 0o755 },
  );
  harness = await createConversationDistillationHarness(root);
  await writeFile(
    join(root, CONVERSATION_CONFIG_FILE_NAME),
    JSON.stringify(CONVERSATION_CONFIG),
    { mode: 0o600 },
  );
});

afterEach(async () => {
  for (const path of [root, runner]) {
    await rm(path, { force: true, recursive: true });
  }
});

/** The installed command on a real terminal, over the seeded storage root. */
async function review(...args: string[]): Promise<PtySession> {
  return new PtySession(
    await writePtyBridge(runner),
    [
      process.execPath,
      join(process.cwd(), "dist", "bin.js"),
      "review",
      ...args,
    ],
    {
      ...process.env,
      PATH: `${runner}:${process.env.PATH ?? ""}`,
      REPO_KNOWLEDGE_HOME: root,
    },
  );
}

async function rules(storeId: string) {
  return new Map(
    (await harness.store(storeId).readSnapshot()).domain.knowledge.map(
      (knowledge) => [
        knowledge.id,
        { rule: knowledge.rule, status: knowledge.status },
      ],
    ),
  );
}

/** One proposed octo/app rule about its own subject, from two sessions. */
async function proposedRule(
  subject: string,
  tier: Partial<typeof SDK_ALLOWLISTED> = {},
) {
  const { result } = await harness.mergeRound({
    candidate: { rule: `Synthetic rule about ${subject.trim()}.` },
    decision: { relation: "different" },
    drafts: [
      {
        assistant_context: `Assistant on ${subject}`,
        text: subject.repeat(6),
      },
      { text: subject.repeat(6), ...tier },
    ],
    storeId: "R_app",
  });
  return result.created_proposed[0]!;
}

describe("review of conversation rules on a real terminal", () => {
  it("M4-AC-021 / M4-AC-041: shows the conversations behind each rule, and approves, rejects and edits", async () => {
    const approved = await proposedRule("alpha ", SDK_ALLOWLISTED);
    const rejected = await proposedRule("bravo ");
    const edited = await proposedRule("charlie ");
    const held = await harness.writeRule("R_app", {
      origin: { source: "conversation", type: "distilled" },
      rule: "Held for want of evidence.",
      status: "proposed",
    });

    const session = await review("octo/app");
    await session.waitFor("Review inbox · 3 pending");
    await session.waitFor("Synthetic rule about alpha.");
    await session.waitFor("Sources: conversation");
    await session.waitFor(
      "Conversation evidence · Sessions: 2 (1 human, 1 sdk_allowlisted) · Projects: 1 (1 human, 1 sdk_allowlisted)",
    );
    await session.waitFor("Period: 2026-");
    await session.waitFor("octo/app · sdk_allowlisted · supports");
    await session.waitFor("octo/app · human · supports");
    await session.waitFor("Assistant: Assistant on alpha");
    await session.waitFor("User: alpha alpha");
    await session.waitFor("Suggested: hook · Checkable at commit.");
    await session.waitFor(ACTIONS);
    session.send("approve\n");
    await session.waitFor("Synthetic rule about bravo.");
    await session.waitFor(ACTIONS);
    session.send("reject\n");
    await session.waitFor("Synthetic rule about charlie.");
    await session.waitFor(ACTIONS);
    session.send("edit\n");
    await session.waitFor("Field [rule/detail/category/severity/scope]");
    session.send("rule\n");
    await session.waitFor("New rule");
    session.send("Edited in review.\n");
    await session.waitFor("Edited successfully");
    await session.waitFor(ACTIONS);
    session.send("approve\n");
    const result = await session.finish();

    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).not.toContain("Held for want of evidence.");
    const stored = await rules("R_app");
    expect(stored.get(approved)?.status).toBe("active");
    expect(stored.get(rejected)?.status).toBe("rejected");
    expect(stored.get(edited)).toEqual({
      rule: "Edited in review.",
      status: "active",
    });
    expect(stored.get(held)?.status).toBe("proposed");
    const returned = await new KnowledgeReadService({
      globalStore: harness.global,
      repo: "octo/app",
      repoId: "R_app",
      repository: harness.store("R_app"),
    }).getRules({ filePaths: ["src/a.ts"] });
    expect(returned.rules.map((rule) => rule.id).sort()).toEqual(
      [approved, edited].sort(),
    );
  }, 60_000);

  it("M4-AC-040: reviews the global store and deprecates the older repository rule on request", async () => {
    const repositoryRule = await harness.writeRule("R_app", {
      updated_at: "2026-10-01T00:00:00.000Z",
    });
    const { result } = await harness.mergeRound({
      decision: { relation: "contradicts", target_id: repositoryRule },
      drafts: [{}, {}, { project: LIB }],
      storeId: GLOBAL,
    });
    const globalRule = result.created_proposed[0]!;

    const session = await review("--global");
    await session.waitFor("Store: personal rules (rk:global)");
    await session.waitFor("WARNING: conflicts with a rule in another store");
    await session.waitFor(repositoryRule);
    await session.waitFor("[d]eprecate the repository rule");
    session.send("deprecate\n");
    await session.waitFor("Deprecated the repository rule.");
    await session.waitFor(ACTIONS);
    session.send("approve\n");
    const finished = await session.finish();

    expect(finished.exitCode, finished.output).toBe(0);
    expect((await rules("R_app")).get(repositoryRule)?.status).toBe(
      "deprecated",
    );
    expect((await rules(GLOBAL)).get(globalRule)?.status).toBe("active");
  }, 60_000);
});
