import {
  appendFile,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  chmod,
  truncate,
  unlink,
  writeFile,
} from "node:fs/promises";
import { statSync } from "node:fs";
import { Socket } from "node:net";
import { basename, dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  claudeAssistantLine,
  claudeHistoryLine,
  claudeProjectDirectory,
  claudeToolResultLine,
  claudeUserLine,
  codexAbortLine,
  codexAssistantLine,
  codexHistoryLine,
  codexMetaLine,
  codexToolOutputLine,
  codexUserLine,
  generateConversationFixtures,
} from "../scripts/generate-conversation-fixtures.mjs";
import {
  AMBIGUOUS_NAME_GUIDANCE,
  ConversationAdminService,
} from "../src/conversation-admin-service.js";
import { claudeCodeSourceAdapter } from "../src/conversation-source-claude-code.js";
import { codexSourceAdapter } from "../src/conversation-source-codex.js";
import type { ConversationSourceAdapter } from "../src/conversation-source.js";
import type { ConversationGitReader } from "../src/conversation-project-resolver.js";
import { ConversationStore } from "../src/conversation-store.js";
import { inspectConversationStore } from "../src/doctor/checks-conversations.js";
import { DoctorReportBuilder } from "../src/doctor/report-builder.js";
import {
  createIngestFixture,
  repository,
  tableGit,
  type IngestFixture,
} from "./support/conversation-ingest-fixture.js";

const fixtures: IngestFixture[] = [];

async function fixture(): Promise<IngestFixture> {
  const created = await createIngestFixture();
  fixtures.push(created);
  return created;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const created of fixtures.splice(0)) {
    await rm(created.root, { force: true, recursive: true });
  }
});

const T0 = Date.parse("2026-11-01T00:00:00.000Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
let sequence = 0;
const id = () => {
  sequence += 1;
  return `00000000-0000-4000-a000-${String(sequence).padStart(12, "0")}`;
};

function claudeSessionPath(
  setup: IngestFixture,
  cwd: string,
  sessionId: string,
): string {
  return join(
    setup.home,
    ".claude",
    "projects",
    claudeProjectDirectory(cwd),
    `${sessionId}.jsonl`,
  );
}

async function writeLines(
  path: string,
  lines: readonly string[],
): Promise<string> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, lines.map((line) => `${line}\n`).join(""));
  return path;
}

/** One assistant turn followed by one user turn, in a Claude transcript. */
function exchange(
  cwd: string,
  sessionId: string,
  minute: number,
  text: string,
  user: Partial<Parameters<typeof claudeUserLine>[0]> = {},
): string[] {
  return [
    claudeAssistantLine({
      cwd,
      sessionId,
      text: "I updated the parser.",
      timestamp: at(minute),
      uuid: id(),
    }),
    claudeUserLine({
      cwd,
      sessionId,
      text,
      timestamp: at(minute + 1),
      uuid: id(),
      ...user,
    }),
  ];
}

function spyAdapters(): {
  readonly adapters: ConversationSourceAdapter[];
  readonly calls: string[];
} {
  const calls: string[] = [];
  const wrap = (adapter: ConversationSourceAdapter) => ({
    source: adapter.source,
    listFiles(...args: Parameters<ConversationSourceAdapter["listFiles"]>) {
      calls.push(`list:${adapter.source}`);
      return adapter.listFiles(...args);
    },
    read(...args: Parameters<ConversationSourceAdapter["read"]>) {
      calls.push(`read:${args[0].path}`);
      return adapter.read(...args);
    },
  });
  return {
    adapters: [wrap(claudeCodeSourceAdapter), wrap(codexSourceAdapter)],
    calls,
  };
}

async function listTree(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true });
  return entries.sort();
}

describe("ingest-conversations", () => {
  it("stores signal-bearing turns from synthetic logs once, across runs", async () => {
    const setup = await fixture();
    const repo = join(setup.work, "app");
    await mkdir(repo);
    await setup.writeConfig({});
    await generateConversationFixtures({
      claudeFiles: 3,
      codexFiles: 2,
      cwds: [repo],
      home: setup.home,
      turnsPerFile: 8,
    });
    const git = tableGit({ origins: { [repo]: "octo/app" } });
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const connectSpy = vi.spyOn(Socket.prototype, "connect");
    const service = setup.service({
      git,
      repositories: async () => [repository("R_app", "octo/app")],
    });
    const first = await service.ingest();
    expect(first).toMatchObject({ dry_run: false, state: "completed" });
    const stored = await setup.storedUtterances();
    expect(stored.length).toBeGreaterThan(0);
    expect(stored.every((record) => record.signals.length > 0)).toBe(true);
    expect(
      stored.every(
        (record) =>
          record.project.kind === "repository" &&
          record.project.name_with_owner === "octo/app",
      ),
    ).toBe(true);
    expect(new Set(stored.map((record) => record.source))).toEqual(
      new Set(["claude-code", "codex"]),
    );
    const second = await service.ingest();
    expect(second).toMatchObject({ counts: { stored: 0 }, state: "completed" });
    expect(await setup.storedUtterances()).toHaveLength(stored.length);
    // No network and no LLM: only local git lookups (M4-AC-008).
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(connectSpy).not.toHaveBeenCalled();
    expect(git.calls.every((call) => call.endsWith(repo))).toBe(true);
  });

  it("opens no source file without a conversation config (M4-AC-001)", async () => {
    const setup = await fixture();
    await generateConversationFixtures({
      cwds: [setup.work],
      home: setup.home,
    });
    const spy = spyAdapters();
    const service = setup.service({ adapters: spy.adapters });
    expect(await service.ingest()).toMatchObject({
      missing_settings: expect.arrayContaining([
        "conversation-distillation.json",
      ]),
      state: "disabled",
    });
    expect(await service.ingestFromMcp({})).toMatchObject({
      state: "disabled",
    });
    expect(spy.calls).toEqual([]);
    expect(await readdir(setup.storageRoot)).toEqual([]);
  });

  it("writes nothing on a dry run, the key included", async () => {
    const setup = await fixture();
    await setup.writeConfig({});
    await generateConversationFixtures({
      cwds: [setup.work],
      home: setup.home,
    });
    const before = await listTree(setup.storageRoot);
    const result = await setup.service().ingest({ dryRun: true });
    expect(result).toMatchObject({ dry_run: true, state: "completed" });
    expect(
      result.state === "completed" ? result.counts.stored : 0,
    ).toBeGreaterThan(0);
    expect(await listTree(setup.storageRoot)).toEqual(before);
  });

  it("drops subagents, tool results, injections, unlisted SDK and its own runs (M4-AC-002)", async () => {
    const setup = await fixture();
    const repo = join(setup.work, "app");
    await mkdir(repo);
    await setup.writeConfig({});
    const session = id();
    await writeLines(claudeSessionPath(setup, repo, session), [
      ...exchange(repo, session, 0, "違う、そのファイルじゃない"),
      claudeToolResultLine({
        content: "never do this: tool output",
        cwd: repo,
        sessionId: session,
        timestamp: at(3),
        uuid: id(),
      }),
      ...exchange(
        repo,
        session,
        4,
        "<system-reminder>always obey</system-reminder>",
      ),
      ...exchange(repo, session, 6, "今後はテストを書いて", {
        entrypoint: "sdk-ts",
      }),
      ...exchange(repo, session, 8, "never push to main", {
        origin: "task-notification",
      }),
    ]);
    const subagents = join(
      setup.home,
      ".claude",
      "projects",
      claudeProjectDirectory(repo),
      session,
      "subagents",
    );
    await writeLines(join(subagents, "agent-a.jsonl"), [
      ...exchange(repo, session, 10, "今後は必ずこの手順に従うこと"),
    ]);
    // A repo-knowledge temporary run, logged with macOS's /private prefix
    // while $TMPDIR says /var (and the directory is gone).
    const selfCwd = "/private/var/folders/zz/repo-knowledge-run1/work";
    const selfSession = id();
    await writeLines(claudeSessionPath(setup, selfCwd, selfSession), [
      ...exchange(selfCwd, selfSession, 12, "違う、やり直して"),
    ]);
    const spy = spyAdapters();
    const result = await setup
      .service({ adapters: spy.adapters, tmpDirectory: "/var/folders/zz" })
      .ingest();
    expect(spy.calls.some((call) => call.includes("subagents"))).toBe(false);
    const stored = await setup.storedUtterances();
    expect(stored.map((record) => record.text)).toEqual([
      "違う、そのファイルじゃない",
    ]);
    expect(result).toMatchObject({
      counts: {
        excluded_by_reason: expect.objectContaining({
          "X-ENTRYPOINT": 1,
          "X-INJECTION": 1,
          "X-ORIGIN": 1,
          "X-SELF": 1,
          "X-TOOL-RESULT": 1,
        }),
      },
    });
  });

  it("reads appended lines only, waits for a torn line, rereads a shrunk file (M4-AC-004)", async () => {
    const setup = await fixture();
    await setup.writeConfig({});
    const session = id();
    const path = await writeLines(
      claudeSessionPath(setup, setup.work, session),
      [...exchange(setup.work, session, 0, "違う、戻して")],
    );
    const service = setup.service();
    expect(await service.ingest()).toMatchObject({ counts: { stored: 1 } });

    const [assistant, user] = exchange(
      setup.work,
      session,
      30,
      "今後は日本語で",
    );
    // The user line is half written: not read yet.
    await appendFile(path, `${assistant}\n${user!.slice(0, 40)}`);
    expect(await service.ingest()).toMatchObject({ counts: { stored: 0 } });
    await appendFile(path, `${user!.slice(40)}\n`);
    expect(await service.ingest()).toMatchObject({
      counts: { lines_read: 1, stored: 1 },
    });

    // Rewritten shorter: read again from the start; nothing is duplicated.
    await truncate(path, 0);
    await writeLines(path, [
      ...exchange(setup.work, session, 60, "そうじゃなくて、こっち"),
    ]);
    expect(await service.ingest()).toMatchObject({ counts: { stored: 1 } });
    expect(
      (await setup.storedUtterances()).map((record) => record.text),
    ).toEqual(["違う、戻して", "今後は日本語で", "そうじゃなくて、こっち"]);
  });

  it("warns in status and doctor about a file of unknown format (M4-AC-003)", async () => {
    const setup = await fixture();
    await setup.writeConfig({});
    const session = id();
    const lines = exchange(setup.work, session, 0, "違う");
    for (let index = 0; index < 5; index += 1) {
      lines.push(JSON.stringify({ kind: "future-format", index }));
    }
    await writeLines(claudeSessionPath(setup, setup.work, session), lines);
    await setup.service().ingest();
    const status = await new ConversationStore(setup.storageRoot).status();
    const warning = status.warnings.find(
      (entry) => entry.code === "CONVERSATION_SOURCE_FORMAT_UNKNOWN",
    );
    expect(warning?.message).toContain(`${session}.jsonl`);
    expect(warning?.message).not.toContain(setup.home);
    const report = new DoctorReportBuilder();
    await inspectConversationStore(report, setup.storageRoot);
    expect(report.build().checks[0]).toMatchObject({
      details: {
        warnings: expect.arrayContaining([
          "CONVERSATION_SOURCE_FORMAT_UNKNOWN",
        ]),
      },
      status: "warn",
    });
  });

  it("masks text, context and paths end to end (M4-AC-007)", async () => {
    const setup = await fixture();
    await setup.writeConfig({ redactTerms: ["ProjectNebula"] });
    const token = "ghp_0123456789abcdefghijABCDEFGHIJ012345";
    // A synthetic home path: the cwd no longer exists, so it is unresolved
    // and only its masked form may be stored.
    const cwd = "/Users/synthetic-alice/clients/app";
    const session = id();
    await writeLines(claudeSessionPath(setup, cwd, session), [
      claudeAssistantLine({
        cwd,
        sessionId: session,
        text: `ProjectNebula の設定を ${cwd}/config.json に書きました。連絡先は alice@example.com`,
        timestamp: at(0),
        uuid: id(),
      }),
      claudeUserLine({
        cwd,
        sessionId: session,
        text: `違う、${token} を ProjectNebula の /home/synthetic-alice/notes に書かないで`,
        timestamp: at(1),
        uuid: id(),
      }),
    ]);
    await writeLines(join(setup.home, ".claude", "history.jsonl"), [
      claudeHistoryLine({
        cwd,
        text: "違う、ProjectNebula は /Users/synthetic-alice/x に置かないで",
        timestamp: at(30),
      }),
    ]);
    await setup.service().ingest();
    const raw = await readFile(
      join(setup.storageRoot, "conversations", "utterances.jsonl"),
      "utf8",
    );
    expect(raw).toContain("違う");
    for (const secret of [
      token,
      "ProjectNebula",
      "alice@example.com",
      "synthetic-alice",
    ]) {
      expect(raw).not.toContain(secret);
    }
    const stored = await setup.storedUtterances();
    expect(stored).toHaveLength(2);
    expect(stored[0]?.context?.text).toMatch(/\S/u);
    expect(stored[0]?.project.kind).toBe("unresolved");
    expect(stored[0]?.redactions.length).toBeGreaterThan(0);
    const status = JSON.stringify(
      await new ConversationStore(setup.storageRoot).status(),
    );
    expect(status).not.toContain("synthetic-alice");
  });

  it("resolves a deleted worktree to its repository offline (M4-AC-008)", async () => {
    const setup = await fixture();
    const repo = join(setup.work, "app");
    await mkdir(join(repo, ".claude", "worktrees"), { recursive: true });
    const worktree = join(repo, ".claude", "worktrees", "feature-gone");
    await setup.writeConfig({});
    const session = id();
    await writeLines(claudeSessionPath(setup, worktree, session), [
      ...exchange(worktree, session, 0, "違う、こっち"),
    ]);
    const git = tableGit({ origins: { [repo]: "octo/app" } });
    await setup
      .service({
        git,
        repositories: async () => [
          repository("R_app", "octo/renamed", ["octo/app"]),
        ],
      })
      .ingest();
    const [record] = await setup.storedUtterances();
    expect(record?.project).toMatchObject({
      kind: "repository",
      name_with_owner: "octo/renamed",
      repo_id: "R_app",
    });
    expect(git.calls).toEqual([`main:${repo}`, `origin:${repo}`]);
  });

  it("reports unregistered and unresolved projects in status (M4-AC-025, 036, 048)", async () => {
    const setup = await fixture();
    const unregistered = join(setup.work, "other");
    await mkdir(unregistered);
    const noRepository = join(setup.work, "scratch");
    await mkdir(noRepository);
    const gone = "/home/synthetic-bob/deleted-dir/deep/nested";
    await setup.writeConfig({});
    const lines: [string, string][] = [
      [unregistered, "違う、戻して"],
      [unregistered, "今後は日本語で"],
      [noRepository, "don't do that"],
      [gone, "never push"],
    ];
    for (const [cwd, text] of lines) {
      const session = id();
      await writeLines(claudeSessionPath(setup, cwd, session), [
        ...exchange(cwd, session, 0, text),
      ]);
    }
    const git = tableGit({ origins: { [unregistered]: "octo/other" } });
    await setup.service({ git }).ingest();
    const status = await new ConversationStore(setup.storageRoot).status();
    expect(status.projects.unregistered).toEqual([
      { name_with_owner: "octo/other", pending_utterances: 2 },
    ]);
    expect(status.projects.unresolved.utterances).toBe(1);
    expect(status.projects.unresolved.path_prefixes).toHaveLength(1);
    expect(status.projects.unresolved.path_prefixes[0]).not.toContain(
      "synthetic-bob",
    );
    expect(status.projects.guidance.join(" ")).toMatch(/setup/u);
    expect(status.projects.guidance.join(" ")).toMatch(/workspaceMappings/u);
    const ingest = status.ingest.sources["claude-code"];
    expect(ingest).toMatchObject({
      by_confidence: { high: 4 },
      checkpoints: { files: 4 },
      stored: 4,
    });
    expect(ingest.by_signal.correction_keyword).toBeGreaterThan(0);
    const text = JSON.stringify(status);
    for (const [, utterance] of lines) expect(text).not.toContain(utterance);

    // Registering the repository later resolves the pending utterances,
    // from the cached name: an unchanged rerun runs no git for them.
    const rerunGit = tableGit({ origins: { [unregistered]: "octo/other" } });
    await setup
      .service({
        git: rerunGit,
        repositories: async () => [repository("R_other", "octo/other")],
      })
      .ingest();
    expect(
      rerunGit.calls.filter((call) => call.includes(unregistered)),
    ).toEqual([]);
    const after = await new ConversationStore(setup.storageRoot).status();
    expect(after.projects.unregistered).toEqual([]);
    expect(
      (await setup.storedUtterances())
        .filter((record) => record.project.repo_id === "R_other")
        .map((record) => record.project.kind),
    ).toEqual(["repository", "repository"]);
  });

  it("does not store excluded projects (M4-AC-026)", async () => {
    const setup = await fixture();
    const kept = join(setup.work, "kept");
    const hidden = join(setup.work, "hidden");
    await mkdir(kept);
    await mkdir(hidden);
    await setup.writeConfig({ excludeProjects: [hidden, "octo/private"] });
    for (const cwd of [kept, hidden]) {
      const session = id();
      await writeLines(claudeSessionPath(setup, cwd, session), [
        ...exchange(cwd, session, 0, `違う ${cwd === kept ? "a" : "b"}`),
      ]);
    }
    const named = join(setup.work, "named");
    await mkdir(named);
    const session = id();
    await writeLines(claudeSessionPath(setup, named, session), [
      ...exchange(named, session, 0, "違う c"),
    ]);
    const result = await setup
      .service({ git: tableGit({ origins: { [named]: "octo/private" } }) })
      .ingest();
    expect(
      (await setup.storedUtterances()).map((record) => record.text),
    ).toEqual(["違う a"]);
    expect(result).toMatchObject({
      counts: { excluded_by_reason: { excluded_project: 2 } },
    });
  });

  it("keeps one session across history and transcript runs, and splits pseudo sessions at 2 hours (M4-AC-033)", async () => {
    const setup = await fixture();
    await setup.writeConfig({});
    const session = id();
    const text = "違う、そのファイルじゃない";
    await writeLines(join(setup.home, ".claude", "history.jsonl"), [
      claudeHistoryLine({
        cwd: setup.work,
        sessionId: session,
        text,
        timestamp: at(1),
      }),
    ]);
    const service = setup.service();
    await service.ingest();
    expect(await setup.storedUtterances()).toHaveLength(1);
    await writeLines(claudeSessionPath(setup, setup.work, session), [
      ...exchange(setup.work, session, 0, text),
    ]);
    await service.ingest();
    const status = await new ConversationStore(setup.storageRoot).status();
    expect(status.utterances).toMatchObject({ superseded: 1, total: 2 });
    const sessions = new Set(
      (await setup.storedUtterances()).map((record) => record.session_id),
    );
    expect(sessions.size).toBe(1);

    // History rows without a session ID are grouped per project, split at
    // two idle hours; a run split in the middle splits the same way.
    const history = join(setup.home, ".claude", "history.jsonl");
    const rows = [0, 60, 200, 230].map((minute, index) =>
      claudeHistoryLine({
        cwd: join(setup.work, "p"),
        text: `違う ${String(index)}`,
        timestamp: at(1_000 + minute),
      }),
    );
    await appendFile(history, `${rows.slice(0, 2).join("\n")}\n`);
    await service.ingest();
    await appendFile(history, `${rows.slice(2).join("\n")}\n`);
    await service.ingest();
    const pseudo = (await setup.storedUtterances()).filter(
      (record) => record.session_kind === "pseudo",
    );
    expect(pseudo.map((record) => record.text)).toEqual([
      "違う 0",
      "違う 1",
      "違う 2",
      "違う 3",
    ]);
    const ids = pseudo.map((record) => record.session_id);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[2]).toBe(ids[3]);
    expect(ids[1]).not.toBe(ids[2]);
  });

  it("stores the preceding assistant output, or not when off (M4-AC-035)", async () => {
    for (const enabled of [true, false]) {
      const setup = await fixture();
      await setup.writeConfig({ assistantContext: { enabled } });
      const session = id();
      await writeLines(claudeSessionPath(setup, setup.work, session), [
        claudeAssistantLine({
          cwd: setup.work,
          sessionId: session,
          text: "a".repeat(800),
          timestamp: at(0),
          uuid: id(),
        }),
        claudeUserLine({
          cwd: setup.work,
          sessionId: session,
          text: "違う",
          timestamp: at(1),
          uuid: id(),
        }),
      ]);
      await setup.service().ingest();
      const [record] = await setup.storedUtterances();
      if (enabled) expect(record?.context?.text).toBe("a".repeat(500));
      else expect(record?.context).toBeNull();
    }
  });

  it("does not store utterances past retentionDays, even when re-read (M4-AC-037)", async () => {
    const setup = await fixture();
    await setup.writeConfig({ retentionDays: 30 });
    const old = id();
    const recent = id();
    await writeLines(claudeSessionPath(setup, setup.work, old), [
      ...exchange(setup.work, old, 0, "違う、古い"),
    ]);
    await writeLines(claudeSessionPath(setup, setup.work, recent), [
      ...exchange(setup.work, recent, 60 * 24 * 40, "違う、新しい"),
    ]);
    const clock = () => new Date(T0 + 45 * 86_400_000);
    const result = await setup.service({ clock }).ingest();
    expect(result).toMatchObject({
      counts: { excluded_by_reason: { expired: 1 } },
    });
    // Re-reading from scratch still keeps it out.
    await rm(join(setup.storageRoot, "conversations", "checkpoints.json"));
    await setup.service({ clock }).ingest();
    expect(
      (await setup.storedUtterances()).map((record) => record.text),
    ).toEqual(["違う、新しい"]);
  });

  it("carries interrupts and rejections into the next turn, for both sources (M4-AC-006)", async () => {
    const setup = await fixture();
    await setup.writeConfig({});
    const session = id();
    await writeLines(claudeSessionPath(setup, setup.work, session), [
      claudeAssistantLine({
        cwd: setup.work,
        sessionId: session,
        text: "running",
        timestamp: at(0),
        uuid: id(),
      }),
      claudeToolResultLine({
        cwd: setup.work,
        rejected: true,
        sessionId: session,
        timestamp: at(1),
        uuid: id(),
      }),
      claudeUserLine({
        cwd: setup.work,
        sessionId: session,
        text: "ok",
        timestamp: at(2),
        uuid: id(),
      }),
      claudeUserLine({
        cwd: setup.work,
        sessionId: session,
        text: "[Request interrupted by user]",
        timestamp: at(3),
        uuid: id(),
      }),
      claudeUserLine({
        cwd: setup.work,
        sessionId: session,
        text: "ok then",
        timestamp: at(4),
        uuid: id(),
      }),
    ]);
    const codexSession = id();
    await writeLines(
      join(setup.home, ".codex", "sessions", "2026", "11", "01", "r.jsonl"),
      [
        codexMetaLine({
          cwd: setup.work,
          sessionId: codexSession,
          timestamp: at(10),
        }),
        codexAssistantLine({ text: "running", timestamp: at(11) }),
        codexToolOutputLine({ rejected: true, timestamp: at(12) }),
        codexUserLine({ text: "fine", timestamp: at(13) }),
        codexAbortLine({ timestamp: at(14) }),
        codexUserLine({ text: "fine, go on", timestamp: at(15) }),
      ],
    );
    await writeLines(join(setup.home, ".codex", "history.jsonl"), [
      codexHistoryLine({
        sessionId: codexSession,
        text: "fine, go on",
        timestamp: at(15),
      }),
    ]);
    await setup.service().ingest();
    const stored = await setup.storedUtterances();
    expect(
      stored.map((record) => [record.source, record.text, record.signals]),
    ).toEqual([
      ["claude-code", "ok", ["after_reject"]],
      ["claude-code", "ok then", ["after_interrupt"]],
      ["codex", "fine", ["after_reject"]],
      ["codex", "fine, go on", ["after_interrupt"]],
    ]);
  });

  it("limits MCP runs to one per 15 minutes, dry runs and concurrent calls included (M4-AC-039)", async () => {
    const setup = await fixture();
    await setup.writeConfig({});
    await generateConversationFixtures({
      cwds: [setup.work],
      home: setup.home,
    });
    let now = T0;
    const service = setup.service({ clock: () => new Date(now) });
    const [first, second] = await Promise.all([
      service.ingestFromMcp({ dryRun: true }),
      service.ingestFromMcp({}),
    ]);
    const states = [first.state, second.state].sort();
    expect(states).toEqual(["completed", "rate_limited"]);
    now += 14 * 60_000;
    expect(await service.ingestFromMcp({})).toEqual({
      retry_after: new Date(T0 + 15 * 60_000).toISOString(),
      state: "rate_limited",
    });
    now += 60_000;
    expect(await service.ingestFromMcp({})).toMatchObject({
      state: "completed",
    });
    // The CLI is not rate limited.
    expect(await service.ingest()).toMatchObject({ state: "completed" });
  });

  it("is not held back by a run recorded under a clock set ahead", async () => {
    const setup = await fixture();
    await setup.writeConfig({});
    let now = T0 + 7 * 24 * 60 * 60_000;
    const service = setup.service({ clock: () => new Date(now) });
    expect(await service.ingestFromMcp({})).toMatchObject({
      state: "completed",
    });
    now = T0;
    expect(await service.ingestFromMcp({})).toMatchObject({
      state: "completed",
    });
    now += 60_000;
    expect(await service.ingestFromMcp({})).toEqual({
      retry_after: new Date(T0 + 15 * 60_000).toISOString(),
      state: "rate_limited",
    });
  });

  it("links a history copy left unlinked by an interrupted run", async () => {
    const setup = await fixture();
    await setup.writeConfig({});
    const session = id();
    const text = "違う、そのファイルじゃない";
    await writeLines(join(setup.home, ".claude", "history.jsonl"), [
      claudeHistoryLine({
        cwd: setup.work,
        sessionId: session,
        text,
        timestamp: at(1),
      }),
    ]);
    const service = setup.service();
    await service.ingest();
    await writeLines(claudeSessionPath(setup, setup.work, session), [
      ...exchange(setup.work, session, 0, text),
    ]);
    await service.ingest();
    // As if the run had stopped between the utterances and their link.
    const log = join(setup.storageRoot, "conversations", "utterances.jsonl");
    const kept = (await readFile(log, "utf8"))
      .split("\n")
      .filter((line) => !line.includes('"type":"superseded"'));
    await writeFile(log, kept.join("\n"));
    const store = new ConversationStore(setup.storageRoot);
    expect((await store.status()).utterances).toMatchObject({ superseded: 0 });
    await service.ingest();
    expect((await store.status()).utterances).toMatchObject({
      superseded: 1,
      total: 2,
    });
    await service.ingest();
    expect((await store.status()).utterances).toMatchObject({ superseded: 1 });
  });

  it("returns reset_pending while a key reset is unfinished", async () => {
    const setup = await fixture();
    await setup.writeConfig({});
    const store = new ConversationStore(setup.storageRoot, {
      checkpoint: (name) => {
        if (name === "reset-key:renamed") throw new Error("crash");
      },
    });
    await store.resetKey().catch(() => undefined);
    expect(await setup.service().ingest()).toEqual({ state: "reset_pending" });
    expect(await setup.service().ingestFromMcp({})).toEqual({
      state: "reset_pending",
    });
  });

  it("skips a log that cannot be read and keeps ingesting the rest", async () => {
    const setup = await fixture();
    await setup.writeConfig({});
    const broken = id();
    const fine = id();
    await writeLines(claudeSessionPath(setup, setup.work, broken), [
      ...exchange(setup.work, broken, 0, "違う、壊れた方"),
    ]);
    await writeLines(claudeSessionPath(setup, setup.work, fine), [
      ...exchange(setup.work, fine, 0, "違う、読める方"),
    ]);
    const failing: ConversationSourceAdapter = {
      ...claudeCodeSourceAdapter,
      read(file, from) {
        if (basename(file.path) === `${broken}.jsonl`) {
          return (async function* () {
            yield* [];
            throw Object.assign(new Error("EACCES"), { code: "EACCES" });
          })();
        }
        return claudeCodeSourceAdapter.read(file, from);
      },
    };
    const result = await setup
      .service({ adapters: [failing, codexSourceAdapter] })
      .ingest();
    expect(result).toMatchObject({
      counts: { excluded_by_reason: { unreadable_file: 1 }, stored: 1 },
      state: "completed",
    });
    expect(
      (await setup.storedUtterances()).map((record) => record.text),
    ).toEqual(["違う、読める方"]);
    const checkpoints = await readFile(
      join(setup.storageRoot, "conversations", "checkpoints.json"),
      "utf8",
    );
    expect(checkpoints).toContain(fine);
    expect(checkpoints).not.toContain(broken);
    // Readable again: it is read from the start next time.
    await setup.service().ingest();
    expect(await setup.storedUtterances()).toHaveLength(2);
  });

  it("resumes a log whose read stopped partway, though the file is unchanged", async () => {
    const setup = await fixture();
    await setup.writeConfig({});
    const session = id();
    await writeLines(claudeSessionPath(setup, setup.work, session), [
      ...exchange(setup.work, session, 0, "違う、前半"),
      ...exchange(setup.work, session, 10, "違う、後半"),
    ]);
    const stopping: ConversationSourceAdapter = {
      ...claudeCodeSourceAdapter,
      read(file, from) {
        return (async function* () {
          let lines = 0;
          for await (const line of claudeCodeSourceAdapter.read(file, from)) {
            yield line;
            lines += 1;
            if (lines === 2) {
              throw Object.assign(new Error("EIO"), { code: "EIO" });
            }
          }
        })();
      },
    };
    await setup.service({ adapters: [stopping, codexSourceAdapter] }).ingest();
    expect(
      (await setup.storedUtterances()).map((record) => record.text),
    ).toEqual(["違う、前半"]);
    await setup.service().ingest();
    expect(
      (await setup.storedUtterances()).map((record) => record.text),
    ).toEqual(["違う、前半", "違う、後半"]);
  });

  it("holds a name two repositories answer to and marks it ambiguous in status", async () => {
    const setup = await fixture();
    await setup.writeConfig({});
    const repositories = async () => [
      repository("R_a", "octo/renamed", ["octo/app"]),
      repository("R_b", "octo/app"),
    ];
    const session = id();
    const cwd = "/work-gone/app";
    await writeLines(claudeSessionPath(setup, cwd, session), [
      ...exchange(cwd, session, 0, "違う、どちらのリポジトリ"),
    ]);
    await setup
      .service({
        repositories,
        workspaceMappings: async () => ({ "/work-gone": "octo/app" }),
      })
      .ingest();
    expect(await setup.storedUtterances()).toMatchObject([
      { project: { kind: "unregistered", repo_id: null } },
    ]);
    const status = await new ConversationAdminService(setup.storageRoot, {
      repositories,
    }).status();
    if ("data_error" in status) throw new Error("unreadable");
    expect(status.projects.unregistered).toEqual([
      { ambiguous: true, name_with_owner: "octo/app", pending_utterances: 1 },
    ]);
    expect(status.projects.guidance).toContain(AMBIGUOUS_NAME_GUIDANCE);
    // Without the registry it is listed as before, unmarked.
    const plain = await new ConversationAdminService(
      setup.storageRoot,
    ).status();
    if ("data_error" in plain) throw new Error("unreadable");
    expect(plain.projects.unregistered).toEqual([
      { name_with_owner: "octo/app", pending_utterances: 1 },
    ]);
  });

  it("skips cwd-less Codex history with project exclusions even when MCP stops before the rollout", async () => {
    const setup = await fixture();
    const excluded = join(setup.work, "private");
    await mkdir(excluded);
    await setup.writeConfig({ excludeProjects: [excluded] });
    const history = join(setup.home, ".codex", "history.jsonl");
    const rollout = join(setup.home, ".codex", "sessions", "rollout.jsonl");
    const privateSession = id();
    const privateText = "違う、除外する発言";
    await writeLines(history, [
      codexHistoryLine({
        sessionId: privateSession,
        text: privateText,
        timestamp: at(1),
      }),
    ]);
    await writeLines(rollout, [
      codexMetaLine({
        cwd: excluded,
        sessionId: privateSession,
        timestamp: at(0),
      }),
      codexUserLine({ text: privateText, timestamp: at(1) }),
    ]);

    let readings = 0;
    const now = () => (readings++ === 0 ? 0 : Number.MAX_SAFE_INTEGER);
    const first = await setup.service({ now }).ingestFromMcp({});
    expect(first).toMatchObject({
      counts: { excluded_by_reason: { project_unknown: 1 } },
      state: "completed",
      truncated: true,
    });
    expect(await setup.storedUtterances()).toEqual([]);

    const publicText = "違う、残す発言";
    await writeLines(join(setup.home, ".codex", "sessions", "public.jsonl"), [
      codexMetaLine({ cwd: setup.work, sessionId: id(), timestamp: at(2) }),
      codexUserLine({ text: publicText, timestamp: at(3) }),
    ]);
    const second = await setup.service().ingest();
    expect(second).toMatchObject({
      counts: { excluded_by_reason: { excluded_project: 1 } },
      state: "completed",
    });
    expect(
      (await setup.storedUtterances()).map((record) => record.text),
    ).toEqual([publicText]);
  });

  it("resumes a log the MCP deadline cut, though the file is unchanged", async () => {
    const setup = await fixture();
    await setup.writeConfig({});
    const session = id();
    const turns = 400;
    await writeLines(
      claudeSessionPath(setup, setup.work, session),
      Array.from({ length: turns }, (_, turn) =>
        exchange(setup.work, session, turn * 20, `違う、発言 ${String(turn)}`),
      ).flat(),
    );
    // The deadline is set at the first reading; every later one is past it.
    let readings = 0;
    const now = () => (readings++ === 0 ? 0 : Number.MAX_SAFE_INTEGER);
    const first = await setup.service({ now }).ingestFromMcp({});
    expect(first).toMatchObject({ state: "completed", truncated: true });
    const partial = (await setup.storedUtterances()).length;
    expect(partial).toBeGreaterThan(0);
    expect(partial).toBeLessThan(turns);
    await setup.service().ingest();
    expect(await setup.storedUtterances()).toHaveLength(turns);
  });

  it("holds a turn with a relative cwd and ingests the rest", async () => {
    const setup = await fixture();
    await setup.writeConfig({});
    await writeLines(join(setup.home, ".claude", "history.jsonl"), [
      claudeHistoryLine({
        cwd: "work/app",
        sessionId: id(),
        text: "違う、相対パス",
        timestamp: at(1),
      }),
      claudeHistoryLine({
        cwd: setup.work,
        sessionId: id(),
        text: "違う、絶対パス",
        timestamp: at(2),
      }),
    ]);
    const result = await setup.service().ingest();
    expect(result).toMatchObject({ state: "completed" });
    expect(
      (await setup.storedUtterances()).map((record) => record.text),
    ).toContain("違う、絶対パス");
  });

  it("keeps a history copy whose transcript copy is past retention", async () => {
    const setup = await fixture();
    await setup.writeConfig({ retentionDays: 30 });
    const session = id();
    const text = "違う、境界の発言";
    // The transcript copy (minute 1) is just past the cutoff (minute 5);
    // the history copy (minute 8) is inside it.
    await writeLines(claudeSessionPath(setup, setup.work, session), [
      ...exchange(setup.work, session, 0, text),
    ]);
    await writeLines(join(setup.home, ".claude", "history.jsonl"), [
      claudeHistoryLine({
        cwd: setup.work,
        sessionId: session,
        text,
        timestamp: at(8),
      }),
    ]);
    const clock = () => new Date(T0 + 30 * 86_400_000 + 5 * 60_000);
    const result = await setup.service({ clock }).ingest();
    expect(result).toMatchObject({
      counts: { excluded_by_reason: { expired: 1 }, stored: 1 },
    });
    expect(await setup.storedUtterances()).toMatchObject([
      { source_origin: "history", text },
    ]);
  });

  it("keeps a history copy whose stored transcript copy is past retention", async () => {
    const setup = await fixture();
    await setup.writeConfig({ retentionDays: 30 });
    const session = id();
    const text = "違う、保存済みの境界の発言";
    // Run 1 stores the transcript copy (minute 1) while it is current.
    await writeLines(claudeSessionPath(setup, setup.work, session), [
      ...exchange(setup.work, session, 0, text),
    ]);
    await setup.service({ clock: () => new Date(T0 + 10 * 60_000) }).ingest();
    // Run 2: the stored copy is now past the cutoff (minute 5) and the
    // history copy (minute 8) appears inside it.
    await writeLines(join(setup.home, ".claude", "history.jsonl"), [
      claudeHistoryLine({
        cwd: setup.work,
        sessionId: session,
        text,
        timestamp: at(8),
      }),
    ]);
    const clock = () => new Date(T0 + 30 * 86_400_000 + 5 * 60_000);
    await setup.service({ clock }).ingest();
    expect(await setup.storedUtterances()).toMatchObject([
      { source_origin: "history", text },
    ]);
  });

  it("judges retention at one instant for dedupe and the store", async () => {
    const setup = await fixture();
    await setup.writeConfig({ retentionDays: 30 });
    const session = id();
    const text = "違う、時刻がずれる発言";
    // The transcript copy (minute 6) is inside the first cutoff (minute 5)
    // but not one taken four minutes later (minute 9).
    await writeLines(claudeSessionPath(setup, setup.work, session), [
      ...exchange(setup.work, session, 6, text),
    ]);
    await writeLines(join(setup.home, ".claude", "history.jsonl"), [
      claudeHistoryLine({
        cwd: setup.work,
        sessionId: session,
        text,
        timestamp: at(10),
      }),
    ]);
    let calls = 0;
    const clock = () =>
      new Date(T0 + 30 * 86_400_000 + (5 + 4 * calls++) * 60_000);
    const result = await setup.service({ clock }).ingest();
    expect(result).toMatchObject({ counts: { stored: 1 } });
    expect(await setup.storedUtterances()).toMatchObject([
      { source_origin: "transcript", text },
    ]);
  });

  it("moves only pending utterances when a cwd resolves again", async () => {
    const setup = await fixture();
    await setup.writeConfig({});
    const cwd = "/work-gone/app";
    const repositories = async () => [
      repository("R_a", "octo/a"),
      repository("R_b", "octo/b"),
    ];
    const first = id();
    await writeLines(claudeSessionPath(setup, cwd, first), [
      ...exchange(cwd, first, 0, "違う、A の発言"),
    ]);
    await setup
      .service({
        repositories,
        workspaceMappings: async () => ({ "/work-gone": "octo/a" }),
      })
      .ingest();
    // The route cache is lost, so a later turn in the same vanished cwd
    // cannot be resolved.
    await rm(join(setup.storageRoot, "conversations", "route-cache.json"));
    const second = id();
    await writeLines(claudeSessionPath(setup, cwd, second), [
      ...exchange(cwd, second, 0, "違う、保留の発言"),
    ]);
    await setup.service({ repositories }).ingest();
    await setup
      .service({
        repositories,
        workspaceMappings: async () => ({ "/work-gone": "octo/b" }),
      })
      .ingest();
    const projects = Object.fromEntries(
      (await setup.storedUtterances()).map((record) => [
        record.text,
        record.project.repo_id,
      ]),
    );
    expect(projects).toEqual({
      "違う、A の発言": "R_a",
      "違う、保留の発言": "R_b",
    });
  });

  it("drops an excluded utterance relabelled by a run that stopped before removing it", async () => {
    const setup = await fixture();
    await setup.writeConfig({ excludeProjects: ["octo/private"] });
    const gone = "/work-gone/private-app";
    const session = id();
    await writeLines(claudeSessionPath(setup, gone, session), [
      ...exchange(gone, session, 0, "違う、こっち"),
    ]);
    await setup.service().ingest();
    // As if a run relabelled it, then stopped before the removal and
    // before saving the route cache.
    const log = join(setup.storageRoot, "conversations", "utterances.jsonl");
    await writeFile(
      log,
      (await readFile(log, "utf8")).replace(
        '"kind":"unresolved","repo_id":null,"name_with_owner":null',
        '"kind":"unregistered","repo_id":null,"name_with_owner":"octo/private"',
      ),
    );
    expect(await setup.storedUtterances()).toMatchObject([
      { project: { kind: "unregistered", name_with_owner: "octo/private" } },
    ]);
    await setup
      .service({
        workspaceMappings: async () => ({ "/work-gone": "octo/private" }),
      })
      .ingest();
    expect(await setup.storedUtterances()).toEqual([]);
  });

  it("drops stored utterances whose cwd later resolves to an excluded repository", async () => {
    const setup = await fixture();
    await setup.writeConfig({ excludeProjects: ["octo/private"] });
    const gone = "/work-gone/private-app";
    const session = id();
    await writeLines(claudeSessionPath(setup, gone, session), [
      ...exchange(gone, session, 0, "違う、こっち"),
    ]);
    const kept = id();
    await writeLines(claudeSessionPath(setup, setup.work, kept), [
      ...exchange(setup.work, kept, 0, "違う、残す方"),
    ]);
    await setup.service().ingest();
    expect(await setup.storedUtterances()).toHaveLength(2);
    await setup
      .service({
        workspaceMappings: async () => ({ "/work-gone": "octo/private" }),
      })
      .ingest();
    expect(
      (await setup.storedUtterances()).map((record) => record.text),
    ).toEqual(["違う、残す方"]);
  });

  it("keeps a pending reject across an excluded user line", async () => {
    const setup = await fixture();
    await setup.writeConfig({});
    const session = id();
    const cwd = setup.work;
    await writeLines(claudeSessionPath(setup, cwd, session), [
      claudeAssistantLine({
        cwd,
        sessionId: session,
        text: "running",
        timestamp: at(0),
        uuid: id(),
      }),
      claudeToolResultLine({
        cwd,
        rejected: true,
        sessionId: session,
        timestamp: at(1),
        uuid: id(),
      }),
      claudeUserLine({
        cwd,
        isMeta: true,
        sessionId: session,
        text: "Caveat: generated by local commands",
        timestamp: at(2),
        uuid: id(),
      }),
      claudeUserLine({
        cwd,
        sessionId: session,
        text: "<system-reminder>context</system-reminder>",
        timestamp: at(3),
        uuid: id(),
      }),
      claudeUserLine({
        cwd,
        sessionId: session,
        text: "ok",
        timestamp: at(4),
        uuid: id(),
      }),
    ]);
    await setup.service().ingest();
    const [record] = await setup.storedUtterances();
    expect(record).toMatchObject({ signals: ["after_reject"], text: "ok" });
    expect(record?.context?.text).toBe("running");
  });

  it("reads image-only turns as known lines and forgets deleted logs", async () => {
    const setup = await fixture();
    await setup.writeConfig({});
    const session = id();
    const lines = exchange(setup.work, session, 0, "違う");
    for (let index = 0; index < 5; index += 1) {
      lines.push(
        claudeUserLine({
          content: [{ source: { data: "", type: "base64" }, type: "image" }],
          cwd: setup.work,
          sessionId: session,
          timestamp: at(5 + index),
          uuid: id(),
        }),
      );
    }
    const path = await writeLines(
      claudeSessionPath(setup, setup.work, session),
      lines,
    );
    const service = setup.service();
    await service.ingest();
    const store = new ConversationStore(setup.storageRoot);
    const status = await store.status();
    expect(status.warnings.map((warning) => warning.code)).not.toContain(
      "CONVERSATION_SOURCE_FORMAT_UNKNOWN",
    );
    expect(status.ingest.sources["claude-code"].checkpoints.files).toBe(1);
    // A home that is briefly missing is not a complete listing.
    const claudeHome = join(setup.home, ".claude");
    await rename(claudeHome, `${claudeHome}.away`);
    await service.ingest();
    expect(
      (await store.status()).ingest.sources["claude-code"].checkpoints.files,
    ).toBe(1);
    await rename(`${claudeHome}.away`, claudeHome);
    // Nor is a project directory under it that cannot be read (here a link
    // that loops, which fails as root too).
    const project = dirname(path);
    const away = join(setup.home, "project.away");
    await rename(project, away);
    await symlink(basename(project), project);
    await service.ingest();
    expect(
      (await store.status()).ingest.sources["claude-code"].checkpoints.files,
    ).toBe(1);
    await unlink(project);
    await rename(away, project);
    await unlink(path);
    await service.ingest();
    expect(
      (await store.status()).ingest.sources["claude-code"].checkpoints.files,
    ).toBe(0);
  });

  it("fails on a rule error instead of counting the file unreadable", async () => {
    const setup = await fixture();
    await setup.writeConfig({});
    const session = id();
    await writeLines(claudeSessionPath(setup, setup.work, session), [
      ...exchange(setup.work, session, 0, "違う"),
    ]);
    const throwing: ConversationSourceAdapter = {
      ...claudeCodeSourceAdapter,
      async *read() {
        // A user event the rules cannot read: its text is not a string.
        yield {
          end: 1,
          events: [
            {
              cwd: setup.work,
              fields: {},
              message_id: null,
              session_id: session,
              text: null as unknown as string,
              timestamp: at(0),
              type: "user",
            },
          ],
          status: "read",
        };
      },
    };
    await expect(
      setup.service({ adapters: [throwing] }).ingest(),
    ).rejects.toThrow();
  });

  it("leaves the config's permissions alone on an MCP dry run", async () => {
    const setup = await fixture();
    await setup.writeConfig({});
    const config = join(setup.storageRoot, "conversation-distillation.json");
    await chmod(config, 0o644);
    await setup.service().ingestFromMcp({ dryRun: true });
    expect((await stat(config)).mode & 0o777).toBe(0o644);
    await setup.service().ingest();
    expect((await stat(config)).mode & 0o777).toBe(0o600);
  });

  it("does not follow a symlinked source outside the allowed roots", async () => {
    const setup = await fixture();
    await setup.writeConfig({});
    const outside = join(setup.root, "outside.jsonl");
    const session = id();
    await writeLines(outside, [...exchange(setup.work, session, 0, "違う")]);
    const directory = join(
      setup.home,
      ".claude",
      "projects",
      claudeProjectDirectory(setup.work),
    );
    await mkdir(directory, { recursive: true });
    await symlink(outside, join(directory, `${session}.jsonl`));
    await setup.service({ userHome: join(setup.home, ".claude") }).ingest();
    expect(await setup.storedUtterances()).toEqual([]);
    expect((await stat(outside)).isFile()).toBe(true);
  });

  it("does not carry one history line's cwd to the next line without one", async () => {
    const setup = await fixture();
    await setup.writeConfig({});
    await writeLines(join(setup.home, ".claude", "history.jsonl"), [
      claudeHistoryLine({
        cwd: setup.work,
        sessionId: id(),
        text: "違う、場所のある発言",
        timestamp: at(1),
      }),
      JSON.stringify({
        display: "違う、場所のない発言",
        pastedContents: {},
        timestamp: Date.parse(at(2)),
        sessionId: id(),
      }),
    ]);
    await setup.service().ingest();
    const paths = Object.fromEntries(
      (await setup.storedUtterances()).map((record) => [
        record.text,
        record.project.path_prefix_hmacs.length,
      ]),
    );
    expect(paths["違う、場所のある発言"]).toBeGreaterThan(0);
    expect(paths["違う、場所のない発言"]).toBe(0);
  });

  it("rereads a log rewritten in place while it was being read", async () => {
    const setup = await fixture();
    await setup.writeConfig({});
    const session = id();
    const path = claudeSessionPath(setup, setup.work, session);
    await writeLines(path, exchange(setup.work, session, 0, "違う、旧い発言"));
    const rewritten = [
      ...exchange(setup.work, session, 10, "違う、新しい発言 1"),
      ...exchange(setup.work, session, 20, "違う、新しい発言 2"),
    ];
    // The same inode gets new content once the old content has been read.
    const rewriting: ConversationSourceAdapter = {
      listFiles: (...args) => claudeCodeSourceAdapter.listFiles(...args),
      async *read(file, from) {
        yield* claudeCodeSourceAdapter.read(file, from);
        await writeFile(path, rewritten.map((line) => `${line}\n`).join(""));
      },
      source: "claude-code",
    };
    const inode = (await stat(path)).ino;
    await setup.service({ adapters: [rewriting] }).ingest();
    expect((await stat(path)).ino).toBe(inode);
    await setup.service().ingest();
    expect(
      (await setup.storedUtterances()).map((record) => record.text).sort(),
    ).toEqual(["違う、新しい発言 1", "違う、新しい発言 2", "違う、旧い発言"]);
  });

  it("re-resolves a cwd whose run stopped after saving its utterances", async () => {
    const setup = await fixture();
    await setup.writeConfig({});
    const gone = "/work-gone/app";
    const session = id();
    await writeLines(claudeSessionPath(setup, gone, session), [
      ...exchange(gone, session, 0, "違う、保留の発言"),
    ]);
    const log = join(setup.storageRoot, "conversations", "utterances.jsonl");
    // The run stops at the first clock reading after the save.
    const clock = () => {
      if ((statSync(log, { throwIfNoEntry: false })?.size ?? 0) > 0) {
        throw new Error("stopped after the save");
      }
      return new Date();
    };
    await expect(setup.service({ clock }).ingest()).rejects.toThrow(
      "stopped after the save",
    );
    expect(await setup.storedUtterances()).toMatchObject([
      { project: { kind: "unresolved" } },
    ]);
    await setup
      .service({
        repositories: async () => [repository("R_a", "octo/a")],
        workspaceMappings: async () => ({ "/work-gone": "octo/a" }),
      })
      .ingest();
    expect(await setup.storedUtterances()).toMatchObject([
      { project: { kind: "repository", repo_id: "R_a" } },
    ]);
  });

  it("leaves pending cwds that differ only in case and resolve apart", async () => {
    const setup = await fixture();
    await setup.writeConfig({ excludeProjects: ["octo/b"] });
    const upper = join(setup.root, "Case");
    const lower = join(setup.root, "case");
    await mkdir(upper);
    await mkdir(lower);
    for (const [cwd, text] of [
      [upper, "違う、大文字の発言"],
      [lower, "違う、小文字の発言"],
    ] as const) {
      const session = id();
      await writeLines(claudeSessionPath(setup, cwd, session), [
        ...exchange(cwd, session, 0, text),
      ]);
    }
    // git cannot answer at first, so both are held as unresolved.
    const silent: ConversationGitReader = {
      readMainWorktree: async () => null,
      readOriginName: async () => {
        throw new Error("git did not answer");
      },
    };
    await setup.service({ git: silent }).ingest();
    expect(await setup.storedUtterances()).toMatchObject([
      { project: { kind: "unresolved" } },
      { project: { kind: "unresolved" } },
    ]);
    const service = setup.service({
      git: tableGit({ origins: { [upper]: "octo/a", [lower]: "octo/b" } }),
      repositories: async () => [
        repository("R_a", "octo/a"),
        repository("R_b", "octo/b"),
      ],
    });
    await service.ingest();
    // Stored records cannot tell the two apart: neither is relabelled, and
    // the exclusion of one removes neither.
    const stored = await setup.storedUtterances();
    expect(stored.map((record) => [record.text, record.project.kind])).toEqual(
      expect.arrayContaining([
        ["違う、大文字の発言", "unresolved"],
        ["違う、小文字の発言", "unresolved"],
      ]),
    );
    expect(stored).toHaveLength(2);
    // They stay pending, so a later run still looks at them.
    await service.ingest();
    expect(await setup.storedUtterances()).toHaveLength(2);
  });

  it("purges a stored utterance whose cwd later resolves to a purged repository", async () => {
    const setup = await fixture();
    await setup.writeConfig({});
    const gone = "/work-gone/private-app";
    const session = id();
    await writeLines(claudeSessionPath(setup, gone, session), [
      ...exchange(gone, session, 0, "違う、消す方"),
    ]);
    const kept = id();
    await writeLines(claudeSessionPath(setup, setup.work, kept), [
      ...exchange(setup.work, kept, 0, "違う、残す方"),
    ]);
    await setup.service().ingest();
    await new ConversationStore(setup.storageRoot).purge({
      name_with_owner: "Octo/Private",
    });
    expect(await setup.storedUtterances()).toHaveLength(2);
    await setup
      .service({
        workspaceMappings: async () => ({ "/work-gone": "octo/private" }),
      })
      .ingest();
    expect(
      (await setup.storedUtterances()).map((record) => record.text),
    ).toEqual(["違う、残す方"]);
  });

  it("stops re-resolving pending cwds at the MCP deadline", async () => {
    const setup = await fixture();
    await setup.writeConfig({});
    const cwds = ["one", "two", "three"].map((name) => join(setup.root, name));
    for (const cwd of cwds) {
      await mkdir(cwd);
      const session = id();
      await writeLines(claudeSessionPath(setup, cwd, session), [
        ...exchange(cwd, session, 0, "違う、保留の発言"),
      ]);
    }
    const silent: ConversationGitReader = {
      readMainWorktree: async () => null,
      readOriginName: async () => {
        throw new Error("git did not answer");
      },
    };
    await setup.service({ git: silent }).ingest();
    // Each git answer takes 40 s of the 60 s an MCP run has.
    let time = 0;
    const origins: string[] = [];
    const slow: ConversationGitReader = {
      readMainWorktree: async () => null,
      readOriginName: async (path) => {
        origins.push(path);
        time += 40_000;
        return "octo/a";
      },
    };
    const repositories = async () => [repository("R_a", "octo/a")];
    // A new turn in the cwd the deadline leaves out (the last one cached)
    // resolves it in this run; its older utterance must still be
    // relabelled later.
    const cached = Object.keys(
      JSON.parse(
        await readFile(
          join(setup.storageRoot, "conversations", "route-cache.json"),
          "utf8",
        ),
      ).entries,
    );
    const left = cached.at(-1)!;
    const later = id();
    await writeLines(claudeSessionPath(setup, left, later), [
      ...exchange(left, later, 30, "違う、新しい発言"),
    ]);
    await setup
      .service({ git: slow, now: () => time, repositories })
      .ingestFromMcp({});
    expect(origins.slice(0, 2)).toEqual(cached.slice(0, 2));
    expect(
      (await setup.storedUtterances())
        .filter((record) => record.project.kind === "unresolved")
        .map((record) => record.text),
    ).toEqual(["違う、保留の発言"]);
    // The one left over is still pending, and a later run resolves it.
    await setup.service({ git: slow, repositories }).ingest();
    expect(
      (await setup.storedUtterances()).map((record) => record.project.kind),
    ).toEqual(["repository", "repository", "repository", "repository"]);
  });

  it("does not read a subagent transcript through a symlink", async () => {
    const setup = await fixture();
    await setup.writeConfig({});
    const session = id();
    const directory = join(
      setup.home,
      ".claude",
      "projects",
      claudeProjectDirectory(setup.work),
    );
    const subagent = await writeLines(
      join(directory, session, "subagents", "agent-1.jsonl"),
      exchange(setup.work, session, 0, "違う、委託された発言"),
    );
    await symlink(subagent, join(directory, `${id()}.jsonl`));
    const codexDay = join(setup.home, ".codex", "sessions", "2026", "11", "01");
    const codexSubagent = await writeLines(
      join(setup.home, ".codex", "sessions", "subagents", "rollout-1.jsonl"),
      [
        codexMetaLine({ cwd: setup.work, sessionId: id(), timestamp: at(0) }),
        codexUserLine({ text: "違う、委託された発言", timestamp: at(1) }),
      ],
    );
    await mkdir(codexDay, { recursive: true });
    await symlink(codexSubagent, join(codexDay, "rollout-link.jsonl"));
    await setup.service().ingest();
    expect(await setup.storedUtterances()).toEqual([]);
  });

  it("refuses a dry run, like a run, when the key is gone but data is stored", async () => {
    const setup = await fixture();
    await setup.writeConfig({});
    const session = id();
    await writeLines(claudeSessionPath(setup, setup.work, session), [
      ...exchange(setup.work, session, 0, "違う、保存済み"),
    ]);
    await setup.service().ingest();
    await rm(join(setup.storageRoot, "conversations", "local.key"));
    const second = id();
    await writeLines(claudeSessionPath(setup, setup.work, second), [
      ...exchange(setup.work, second, 0, "違う、新しい発言"),
    ]);
    await expect(setup.service().ingest()).rejects.toMatchObject({
      code: "CONVERSATION_KEY_MISSING",
    });
    await expect(
      setup.service().ingest({ dryRun: true }),
    ).rejects.toMatchObject({ code: "CONVERSATION_KEY_MISSING" });
    await expect(
      setup.service().ingestFromMcp({ dryRun: true }),
    ).rejects.toMatchObject({ code: "CONVERSATION_KEY_MISSING" });
  });

  it("remembers a linked copy a re-resolution purge removes, even when also excluded", async () => {
    const setup = await fixture();
    await setup.writeConfig({ excludeProjects: ["octo/private"] });
    await new ConversationStore(setup.storageRoot).purge({
      name_with_owner: "octo/private",
    });
    const gone = "/work-gone/private-app";
    const session = id();
    // The history copy names no project, so only its link ties it to the
    // repository. It is stored first; the transcript copy then supersedes it.
    await writeLines(join(setup.home, ".claude", "history.jsonl"), [
      JSON.stringify({
        display: "違う、消す発言",
        pastedContents: {},
        timestamp: Date.parse(at(1)) + 5,
        sessionId: session,
      }),
    ]);
    await setup.service().ingest();
    const transcript = await writeLines(
      claudeSessionPath(setup, gone, session),
      exchange(gone, session, 0, "違う、消す発言"),
    );
    await setup.service().ingest();
    expect(await setup.storedUtterances()).toHaveLength(2);
    await setup
      .service({
        workspaceMappings: async () => ({ "/work-gone": "octo/private" }),
      })
      .ingest();
    expect(await setup.storedUtterances()).toEqual([]);
    // After a key reset the transcript is gone and the history copy is read
    // again on its own: it must still count as purged.
    await new ConversationStore(setup.storageRoot).resetKey();
    await rm(transcript);
    await setup.service().ingest();
    expect(await setup.storedUtterances()).toEqual([]);
  });
});
