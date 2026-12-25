import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { claudeUserLine } from "../scripts/generate-conversation-fixtures.mjs";
import { claudeCodeSourceAdapter } from "../src/conversation-source-claude-code.js";
import { codexSourceAdapter } from "../src/conversation-source-codex.js";
import {
  sourceFile,
  type ConversationSourceAdapter,
  type RawConversationEvent,
} from "../src/conversation-source.js";

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { force: true, recursive: true });
  }
});

/** A root holding empty files at the given paths. */
async function tree(paths: readonly string[]): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "rk-conv-list-")));
  roots.push(root);
  for (const path of paths) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), "");
  }
  return root;
}

/** What an adapter lists under `<root>/home`, and how many gaps it met. */
async function list(adapter: ConversationSourceAdapter, root: string) {
  const onGap = vi.fn();
  const home = join(root, "home");
  const listed: string[] = [];
  for await (const file of adapter.listFiles(home, home, onGap)) {
    listed.push(`${file.origin} ${relative(home, file.path)}`);
  }
  return { gaps: onGap.mock.calls.length, listed };
}

describe("Claude Code log listing", () => {
  it("passes over a stray file and a link out of the home without a gap", async () => {
    const root = await tree([
      "home/history.jsonl",
      "home/projects/.DS_Store",
      "home/projects/app/session.jsonl",
      "outside/other.jsonl",
    ]);
    await symlink(join(root, "outside"), join(root, "home/projects/linked"));

    expect(await list(claudeCodeSourceAdapter, root)).toEqual({
      gaps: 0,
      listed: [
        "history history.jsonl",
        "transcript projects/app/session.jsonl",
      ],
    });
  });

  it("does not follow a projects link out of the home", async () => {
    const root = await tree(["home/history.jsonl", "outside/a/b.jsonl"]);
    await symlink(join(root, "outside"), join(root, "home/projects"));

    expect(await list(claudeCodeSourceAdapter, root)).toEqual({
      gaps: 0,
      listed: ["history history.jsonl"],
    });
  });
});

describe("Codex log listing", () => {
  it("walks the dated rollout directories, and no deeper", async () => {
    const root = await tree([
      "home/history.jsonl",
      "home/archive/old.jsonl",
      "home/sessions/2026/11/01/rollout.jsonl",
      "home/sessions/2026/11/01/part/rollout.jsonl",
      "home/sessions/2026/11/01/part/deeper/rollout.jsonl",
    ]);

    expect(await list(codexSourceAdapter, root)).toEqual({
      gaps: 0,
      listed: [
        "history history.jsonl",
        "transcript sessions/2026/11/01/rollout.jsonl",
        "transcript sessions/2026/11/01/part/rollout.jsonl",
      ],
    });
  });

  it("passes over a stray file and links out of the home without a gap", async () => {
    const root = await tree([
      "home/sessions/2026/.DS_Store",
      "home/sessions/2026/rollout.jsonl",
      "outside/other.jsonl",
    ]);
    await symlink(join(root, "outside"), join(root, "home/sessions/linked"));

    expect(await list(codexSourceAdapter, root)).toEqual({
      gaps: 0,
      listed: ["transcript sessions/2026/rollout.jsonl"],
    });
  });

  it("does not follow a sessions link out of the home", async () => {
    const root = await tree(["home/config.toml", "outside/other.jsonl"]);
    await symlink(join(root, "outside"), join(root, "home/sessions"));

    expect(await list(codexSourceAdapter, root)).toEqual({
      gaps: 0,
      listed: [],
    });
  });
});

describe("Claude Code transcript lines", () => {
  const base = {
    cwd: "/work/app",
    sessionId: "session",
    timestamp: "2026-11-01T00:00:00.000Z",
    uuid: "uuid",
  };

  it("keeps every origin field of a user turn", async () => {
    const fields = {
      entrypoint: "cli",
      isCompactSummary: false,
      isMeta: false,
      isSidechain: false,
      isVisibleInTranscriptOnly: false,
      userType: "external",
    };
    const line = JSON.stringify({
      ...(JSON.parse(claudeUserLine({ ...base, text: "違う" })) as object),
      ...fields,
      origin: { kind: "human" },
    });

    expect(await events(line)).toMatchObject([
      { fields: { ...fields, originKind: "human" }, type: "user" },
    ]);
  });

  it.each([
    "The user doesn't want to proceed with this tool use. Stop.",
    "The tool use was rejected (eg. if it was a file edit).",
  ])("reads the rejection %j from its own result only", async (content) => {
    const line = claudeUserLine({
      ...base,
      content: [
        { content: "ok", tool_use_id: "a", type: "tool_result" },
        { content, tool_use_id: "b", type: "tool_result" },
        { tool_use_id: "c", type: "tool_result" },
        { text: "aside", type: "text" },
      ],
    });

    expect(await events(line)).toEqual([
      { rejected: false, type: "tool_result" },
      { rejected: true, type: "tool_result" },
      { rejected: false, type: "tool_result" },
    ]);
  });
});

/** The events one transcript line is read as. */
async function events(line: string): Promise<readonly RawConversationEvent[]> {
  const root = await tree([]);
  const path = join(root, "session.jsonl");
  await writeFile(path, `${line}\n`);
  const read: RawConversationEvent[] = [];
  for await (const { events: found } of claudeCodeSourceAdapter.read(
    sourceFile("claude-code", path, path, "transcript", [root]),
    0,
  )) {
    read.push(...found);
  }
  return read;
}
