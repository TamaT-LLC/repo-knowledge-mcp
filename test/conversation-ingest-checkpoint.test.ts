import {
  appendFile,
  copyFile,
  mkdir,
  readFile,
  rename,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  claudeAssistantLine,
  claudeHistoryLine,
  claudeProjectDirectory,
  claudeUserLine,
  codexAssistantLine,
  codexMetaLine,
  codexUserLine,
} from "../scripts/generate-conversation-fixtures.mjs";
import type { CheckpointsFile } from "../src/conversation-checkpoint-store.js";
import { claudeCodeSourceAdapter } from "../src/conversation-source-claude-code.js";
import { codexSourceAdapter } from "../src/conversation-source-codex.js";
import type { ConversationSourceAdapter } from "../src/conversation-source.js";
import {
  createIngestFixture,
  type IngestFixture,
} from "./support/conversation-ingest-fixture.js";

const fixtures: IngestFixture[] = [];

afterEach(async () => {
  for (const created of fixtures.splice(0)) {
    await rm(created.root, { force: true, recursive: true });
  }
});

const T0 = Date.parse("2026-11-01T00:00:00.000Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
const SESSION = "00000000-0000-4000-c000-000000000001";

describe("ingest-conversations sources", () => {
  it.each([
    [{ source: "claude-code" }, {}, ["claude-code"]],
    [{ source: "codex" }, {}, ["codex"]],
    [{}, {}, ["claude-code", "codex"]],
    [{}, { codex: { enabled: false } }, ["claude-code"]],
    [{ source: "codex" }, { codex: { enabled: false } }, []],
  ] as const)(
    "asked for %j with %j, reads %j",
    async (request, sources, read) => {
      const setup = await fixture();
      await setup.writeConfig({
        sources: {
          claudeCode: { enabled: true, home: join(setup.home, ".claude") },
          codex: { enabled: true, home: join(setup.home, ".codex") },
          ...sources,
        },
      });
      await writeClaudeLog(setup, exchange(setup, 0, "違う、一つ目"));
      await writeLines(join(setup.home, ".codex/sessions/rollout.jsonl"), [
        codexMetaLine({
          cwd: setup.work,
          sessionId: SESSION,
          timestamp: at(0),
        }),
        codexAssistantLine({ text: "Done.", timestamp: at(1) }),
        codexUserLine({ text: "違う、二つ目", timestamp: at(2) }),
      ]);

      await setup.service().ingest(request);

      const stored = await setup.storedUtterances();
      expect(stored.map((record) => record.source).sort()).toEqual(read);
    },
  );

  it("counts a turn found in both a transcript and the history", async () => {
    const setup = await fixture();
    const [assistant, user] = exchange(setup, 0, "違う、同じ発言");
    await writeClaudeLog(setup, [assistant!, user!]);
    await writeLines(join(setup.home, ".claude/history.jsonl"), [
      claudeHistoryLine({
        cwd: setup.work,
        sessionId: SESSION,
        text: "違う、同じ発言",
        timestamp: at(1),
      }),
    ]);

    await expect(setup.service().ingest()).resolves.toMatchObject({
      counts: { excluded_by_reason: { "X-DUP": 1 }, stored: 1 },
    });
  });

  it("groups turns that name no session by source and project", async () => {
    const setup = await fixture();
    await writeLines(join(setup.home, ".claude/history.jsonl"), [
      claudeHistoryLine({
        cwd: setup.work,
        text: "違う、一つ目",
        timestamp: at(0),
      }),
      JSON.stringify({ display: "違う、二つ目", timestamp: T0 }),
    ]);

    await setup.service().ingest();

    const { pseudo_sessions } = await checkpoints(setup);
    expect(Object.keys(pseudo_sessions).sort()).toEqual([
      "claude-code:none",
      expect.stringMatching(/^claude-code:prj_/u),
    ]);
  });

  it("applies a session's entrypoint to a turn that names none", async () => {
    const setup = await fixture();
    await writeLines(join(setup.home, ".codex/sessions/rollout.jsonl"), [
      codexMetaLine({
        cwd: setup.work,
        originator: "codex_exec",
        sessionId: SESSION,
        timestamp: at(0),
      }),
      codexAssistantLine({ text: "Done.", timestamp: at(1) }),
      codexUserLine({ text: "違う、一つ目", timestamp: at(2) }),
    ]);

    await expect(setup.service().ingest()).resolves.toMatchObject({
      counts: { excluded_by_reason: { "X-ENTRYPOINT": 1 }, stored: 0 },
    });
  });

  it.each([
    [4, ["H-FAST-LONG"]],
    [6, []],
  ])(
    "measures a long turn sent %i seconds after the assistant",
    async (seconds, reasons) => {
      const setup = await fixture();
      await writeClaudeLog(setup, [
        assistantLine(setup, 0, "Done."),
        userLine(setup, seconds / 60, `違う、${"長い説明です。".repeat(100)}`),
      ]);

      await setup.service().ingest();

      expect(await setup.storedUtterances()).toMatchObject([
        { human_reasons: reasons },
      ]);
    },
  );
});

describe("ingest-conversations checkpoints", () => {
  it("does not open an unchanged log again", async () => {
    const setup = await fixture();
    await writeClaudeLog(setup, exchange(setup, 0, "違う、一つ目"));
    const { adapters, reads } = countingAdapters();
    const service = setup.service({ adapters });

    await service.ingest();
    await service.ingest();

    expect(reads()).toBe(1);
  });

  it("records a log that only its modification time changed for", async () => {
    const setup = await fixture();
    const path = await writeClaudeLog(setup, exchange(setup, 0, "違う"));
    const { adapters, reads } = countingAdapters();
    const service = setup.service({ adapters });
    await service.ingest();
    await utimes(path, new Date(T0), new Date(T0));

    await expect(service.ingest()).resolves.toMatchObject({
      counts: { files_read: 0, lines_read: 0 },
    });
    await service.ingest();

    expect(reads()).toBe(2);
  });

  it("reads a replaced log from its start though its head is the same", async () => {
    const setup = await fixture();
    const path = await writeClaudeLog(
      setup,
      exchange(setup, 0, "違う、一つ目"),
    );
    const service = setup.service();
    await service.ingest();
    await copyFile(path, `${path}.new`);
    await appendFile(`${path}.new`, joined(exchange(setup, 5, "違う、二つ目")));
    await rename(`${path}.new`, path);

    await expect(service.ingest()).resolves.toMatchObject({
      counts: { lines_read: 4, stored: 1 },
    });
  });

  it("leaves no checkpoint for a log it could not read a line of", async () => {
    const setup = await fixture();
    const path = await writeClaudeLog(setup, exchange(setup, 0, "違う"));

    await expect(
      setup.service({ adapters: [failingAfter(0)] }).ingest(),
    ).resolves.toMatchObject({ counts: { files_read: 0 } });
    expect(await checkpoints(setup)).toMatchObject({ files: {} });

    await setup.service({ adapters: [failingAfter(1)] }).ingest();
    const { files } = await checkpoints(setup);
    expect(files[path]).toMatchObject({ lines: 1 });
    expect(files[path]!.size).toBe(files[path]!.offset);
  });

  it("records an empty log without a head", async () => {
    const setup = await fixture();
    const path = await writeClaudeLog(setup, []);

    await setup.service().ingest();

    expect((await checkpoints(setup)).files[path]).toMatchObject({
      head_digest: "",
      head_length: 0,
      size: 0,
    });
  });

  it("closes a log it stops reading at the deadline", async () => {
    const setup = await fixture();
    let closed = false;
    const endless: ConversationSourceAdapter = {
      ...claudeCodeSourceAdapter,
      async *read() {
        try {
          for (let end = 1; ; end += 1) {
            yield { end, events: [], status: "read" };
          }
        } finally {
          closed = true;
        }
      },
    };
    await writeClaudeLog(setup, exchange(setup, 0, "違う"));
    let readings = 0;
    const now = () => (readings++ === 0 ? 0 : Number.MAX_SAFE_INTEGER);

    await expect(
      setup.service({ adapters: [endless], now }).ingestFromMcp({}),
    ).resolves.toMatchObject({ truncated: true });
    expect(closed).toBe(true);
  });

  it("remembers each stored message by a key of its own, in order", async () => {
    const setup = await fixture();
    await writeClaudeLog(setup, [
      ...exchange(setup, 0, "違う、一つ目"),
      ...exchange(setup, 5, "違う、二つ目"),
      ...exchange(setup, 10, "違う、三つ目"),
    ]);

    await setup.service().ingest();

    const { message_keys } = await checkpoints(setup);
    expect(new Set(message_keys).size).toBe(3);
    expect(message_keys).toEqual([...message_keys].sort());
  });

  it.each([
    [true, expect.stringContaining("[REDACTED")],
    [false, null],
  ])(
    "with assistant context %s, carries it over masked or not at all",
    async (enabled, context) => {
      const setup = await fixture();
      await setup.writeConfig({
        assistantContext: { enabled, maxCharacters: 500 },
      });
      const secret = `ghp_${"a1B2".repeat(9)}`;
      const path = await writeClaudeLog(setup, [
        assistantLine(setup, 0, `I used ${secret} to push.`),
      ]);

      await setup.service().ingest();

      const { files } = await checkpoints(setup);
      expect(files[path]!.carry.context).toEqual(context);
      expect(JSON.stringify(files)).not.toContain(secret);
    },
  );
});

/** Both sources enabled, with an empty home. */
async function fixture(): Promise<IngestFixture> {
  const setup = await createIngestFixture();
  fixtures.push(setup);
  await setup.writeConfig({});
  return setup;
}

function assistantLine(setup: IngestFixture, minute: number, text: string) {
  return claudeAssistantLine({
    cwd: setup.work,
    sessionId: SESSION,
    text,
    timestamp: at(minute),
    uuid: `assistant-${String(minute)}`,
  });
}

function userLine(setup: IngestFixture, minute: number, text: string) {
  return claudeUserLine({
    cwd: setup.work,
    sessionId: SESSION,
    text,
    timestamp: at(minute),
    uuid: `user-${String(minute)}`,
  });
}

function exchange(setup: IngestFixture, minute: number, text: string) {
  return [
    assistantLine(setup, minute, "I updated the parser."),
    userLine(setup, minute + 1, text),
  ];
}

const joined = (lines: readonly string[]) =>
  lines.map((line) => `${line}\n`).join("");

async function writeLines(path: string, lines: readonly string[]) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, joined(lines));
  return path;
}

function writeClaudeLog(setup: IngestFixture, lines: readonly string[]) {
  const project = claudeProjectDirectory(setup.work);
  return writeLines(
    join(setup.home, ".claude/projects", project, `${SESSION}.jsonl`),
    lines,
  );
}

async function checkpoints(setup: IngestFixture): Promise<CheckpointsFile> {
  const path = join(setup.storageRoot, "conversations", "checkpoints.json");
  return JSON.parse(await readFile(path, "utf8")) as CheckpointsFile;
}

function countingAdapters() {
  let reads = 0;
  const adapters = [claudeCodeSourceAdapter, codexSourceAdapter].map(
    (adapter): ConversationSourceAdapter => ({
      ...adapter,
      read(file, from) {
        reads += 1;
        return adapter.read(file, from);
      },
    }),
  );
  return { adapters, reads: () => reads };
}

/** Claude Code's logs, unreadable after the given number of lines. */
function failingAfter(lines: number): ConversationSourceAdapter {
  return {
    ...claudeCodeSourceAdapter,
    async *read(file, from) {
      let read = 0;
      for await (const line of claudeCodeSourceAdapter.read(file, from)) {
        if (read === lines) break;
        yield line;
        read += 1;
      }
      throw Object.assign(new Error("EIO"), { code: "EIO" });
    },
  };
}
