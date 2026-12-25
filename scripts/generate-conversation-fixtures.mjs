#!/usr/bin/env node
// Synthetic Claude Code and Codex conversation logs for tests and for the
// ingest performance measurement (M4-NFR-003). Every value is generated:
// no real conversation, user name, or repository appears here.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** Turns a person might type: corrections, preferences, plain requests. */
export const HUMAN_TURNS = Object.freeze([
  "違う、そのファイルじゃなくて設定のほうを直して",
  "今後はテストを先に書いてから実装して",
  "それはやめて、元に戻して",
  "前も言ったけど、コミットメッセージは日本語で",
  "don't add a new dependency for this",
  "always run the formatter before you commit",
  "no, use the existing helper instead",
  "これからは PR の説明に検証結果を書いて",
  "そうじゃなくて、エラーは呼び出し元で扱って",
  "never push directly to main",
  "毎回 lint を通してから報告して",
  "I already told you to keep the public API unchanged",
  "その変更はいらない、戻して",
  "from now on prefer small commits",
  "テストを消さないで、直して",
  "stop renaming variables that are not part of the change",
  "何度も言うけど、ログに秘密情報を出さないで",
  "wrong file, the parser lives in src/parse.ts",
  "次からは README も更新して",
  "do not mock the database in integration tests",
  "ありがとう、いい感じ",
  "このまま進めて",
  "looks good, continue",
  "テストの名前をもう少し具体的にして",
  "can you explain why this fails?",
]);

/** Briefs and relayed agent output that must not read as a person. */
export const RELAY_TURNS = Object.freeze([
  `## Goal\nRefactor the cache layer so that reads never block writes.\n\n## Context\nThe current implementation holds a global lock during refresh. Do not change the public API, never add dependencies, and always keep the existing tests green.\n\n## Deliverables\n1. A patch\n2. Tests\n3. A summary of the risks`,
  `Task: migrate the configuration loader to the new schema.\n1. Read the existing loader and list every key it accepts.\n2. Write the new schema and keep unknown keys rejected.\n3. Update the tests and never skip one.\n4. Report what changed and what you could not verify.`,
  `## 目的\n設定ファイルの読み込みを新しい schema に移行する。既存の挙動は変えないこと。今後の拡張に備えて、未知のキーは必ず拒否すること。\n\n## 手順\n1. 既存の読み込み処理を読む\n2. schema を書く\n3. テストを更新する`,
  `## Summary\nImplemented the retry policy and updated the tests.\n\n## Findings\n- Severity: high — the timeout is not applied to the first attempt.\n- Status: done\n\nDo not merge before the flaky test is fixed.`,
  `**Status**: blocked\n**Summary**: The migration fails on an empty database. You should always run the seed script first. Next steps are listed below and must not be skipped.`,
  `Handoff: the parser rewrite is half done. Never touch the tokenizer; it is shared. The remaining work is in src/parse.ts and must keep the error messages unchanged.`,
  `## Review result\nverdict: fail\n- The new function duplicates an existing helper; use it instead.\n- Tests do not cover the error path.`,
  `[agent] Task completed: 3 files changed, 2 tests added. Do not forget to update the changelog next time.`,
  `## 引き継ぎ\n作業内容: API クライアントの再試行を実装した。今後はタイムアウトを必ず設定すること。残作業は README の更新。`,
  `Context: you are reviewing a pull request.\nInstructions: always flag missing tests, never approve changes without a description, and do not comment on formatting. Report findings as a numbered list with a severity for each item.`,
]);

const DAY_MS = 86_400_000;

/** Deterministic PRNG (mulberry32). */
function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function uuid(next) {
  const hex = () =>
    Math.floor(next() * 0x1_0000_0000)
      .toString(16)
      .padStart(8, "0");
  const value = `${hex()}${hex()}${hex()}${hex()}`;
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-4${value.slice(13, 16)}-a${value.slice(17, 20)}-${value.slice(20, 32)}`;
}

/** Claude Code's project directory name: `/` and `.` become `-`. */
export function claudeProjectDirectory(cwd) {
  return cwd.replace(/[/.]/gu, "-");
}

/** One Claude Code transcript line of a user turn. */
export function claudeUserLine(input) {
  return JSON.stringify({
    parentUuid: input.parentUuid ?? null,
    isSidechain: input.isSidechain ?? false,
    userType: input.userType ?? "external",
    cwd: input.cwd,
    sessionId: input.sessionId,
    version: input.version ?? "2.1.0",
    entrypoint: input.entrypoint ?? "cli",
    ...(input.origin === undefined ? {} : { origin: { kind: input.origin } }),
    ...(input.isMeta === undefined ? {} : { isMeta: input.isMeta }),
    type: "user",
    message: { role: "user", content: input.content ?? input.text },
    uuid: input.uuid,
    timestamp: input.timestamp,
  });
}

export function claudeAssistantLine(input) {
  return JSON.stringify({
    parentUuid: input.parentUuid ?? null,
    isSidechain: false,
    userType: "external",
    cwd: input.cwd,
    sessionId: input.sessionId,
    version: "2.1.0",
    type: "assistant",
    message: {
      id: input.messageId ?? "msg_synthetic",
      role: "assistant",
      content: input.content ?? [
        { type: "thinking", thinking: "synthetic reasoning" },
        { type: "text", text: input.text },
        { type: "tool_use", id: "toolu_synthetic", name: "Read", input: {} },
      ],
    },
    uuid: input.uuid,
    timestamp: input.timestamp,
  });
}

export function claudeToolResultLine(input) {
  return JSON.stringify({
    parentUuid: null,
    isSidechain: false,
    userType: "external",
    cwd: input.cwd,
    sessionId: input.sessionId,
    type: "user",
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_synthetic",
          content: input.rejected
            ? "The user doesn't want to proceed with this tool use. The tool use was rejected."
            : (input.content ?? "file contents: synthetic"),
        },
      ],
    },
    uuid: input.uuid,
    timestamp: input.timestamp,
  });
}

export function claudeHistoryLine(input) {
  return JSON.stringify({
    display: input.text,
    pastedContents: {},
    timestamp: Date.parse(input.timestamp),
    project: input.cwd,
    ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
  });
}

export function codexMetaLine(input) {
  return JSON.stringify({
    timestamp: input.timestamp,
    type: "session_meta",
    payload: {
      id: input.sessionId,
      timestamp: input.timestamp,
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      originator: input.originator ?? "codex_cli_rs",
      cli_version: "0.50.0",
    },
  });
}

export function codexUserLine(input) {
  return JSON.stringify({
    timestamp: input.timestamp,
    type: "response_item",
    payload: {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: input.text }],
    },
  });
}

export function codexAssistantLine(input) {
  return JSON.stringify({
    timestamp: input.timestamp,
    type: "response_item",
    payload: {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: input.text }],
    },
  });
}

export function codexToolOutputLine(input) {
  return JSON.stringify({
    timestamp: input.timestamp,
    type: "response_item",
    payload: {
      type: "function_call_output",
      call_id: "call_synthetic",
      output: input.rejected ? "exec command rejected by user" : "ok",
    },
  });
}

export function codexAbortLine(input) {
  return JSON.stringify({
    timestamp: input.timestamp,
    type: "event_msg",
    payload: { type: "turn_aborted", reason: "interrupted" },
  });
}

export function codexHistoryLine(input) {
  return JSON.stringify({
    session_id: input.sessionId,
    ts: Math.floor(Date.parse(input.timestamp) / 1_000),
    text: input.text,
  });
}

/**
 * Padding per tool line, kept so the whole line (padding plus its JSON
 * fields, a cwd of at most PATH_MAX among them) stays under the reader's
 * 1 MiB line limit: a padded line is a normal line, never `oversized`.
 */
const MAX_PADDING_BYTES = (1 << 20) - (64 << 10);

function boundedPadding(value) {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_PADDING_BYTES) {
    throw new RangeError(
      `paddingBytes must be an integer from 0 to ${String(MAX_PADDING_BYTES)}`,
    );
  }
  return value;
}

/**
 * Writes a synthetic `~/.claude` and `~/.codex` under `home`. Sized by file
 * count, turns per file, and padding per tool line, so the same generator
 * serves unit tests and the 5,000-file / 2 GB measurement.
 */
export async function generateConversationFixtures(options) {
  const {
    claudeFiles = 4,
    codexFiles = 2,
    cwds,
    home,
    paddingBytes = 200,
    seed = 1,
    start = "2026-11-01T00:00:00.000Z",
    turnsPerFile = 10,
  } = options;
  const next = random(seed);
  const pick = (values) => values[Math.floor(next() * values.length)];
  const padding = "x".repeat(boundedPadding(paddingBytes));
  let time = Date.parse(start);
  const tick = (ms) => {
    time += ms;
    return new Date(time).toISOString();
  };
  const claudeHome = join(home, ".claude");
  const codexHome = join(home, ".codex");
  const history = [];
  let userLines = 0;
  for (let index = 0; index < claudeFiles; index += 1) {
    const cwd = cwds[index % cwds.length];
    const sessionId = uuid(next);
    const directory = join(claudeHome, "projects", claudeProjectDirectory(cwd));
    await mkdir(directory, { recursive: true });
    const lines = [];
    for (let turn = 0; turn < turnsPerFile; turn += 1) {
      lines.push(
        claudeAssistantLine({
          cwd,
          sessionId,
          text: `I updated the module as requested (${String(turn)}).`,
          timestamp: tick(60_000),
          uuid: uuid(next),
        }),
        claudeToolResultLine({
          content: padding,
          cwd,
          sessionId,
          timestamp: tick(1_000),
          uuid: uuid(next),
        }),
      );
      const text = pick(HUMAN_TURNS);
      const timestamp = tick(30_000);
      lines.push(
        claudeUserLine({ cwd, sessionId, text, timestamp, uuid: uuid(next) }),
      );
      history.push(claudeHistoryLine({ cwd, sessionId, text, timestamp }));
      userLines += 1;
    }
    await writeFile(
      join(directory, `${sessionId}.jsonl`),
      `${lines.join("\n")}\n`,
    );
    if (index === 0) {
      // A subagent transcript: excluded by path, never opened.
      const subagents = join(directory, sessionId, "subagents");
      await mkdir(subagents, { recursive: true });
      await writeFile(
        join(subagents, "agent-synthetic.jsonl"),
        `${claudeUserLine({ cwd, sessionId, text: "今後は必ずこの手順に従うこと", timestamp: tick(1_000), uuid: uuid(next) })}\n`,
      );
    }
  }
  await mkdir(claudeHome, { recursive: true });
  await writeFile(
    join(claudeHome, "history.jsonl"),
    history.length === 0 ? "" : `${history.join("\n")}\n`,
  );
  const codexHistory = [];
  for (let index = 0; index < codexFiles; index += 1) {
    const cwd = cwds[index % cwds.length];
    const sessionId = uuid(next);
    const day = new Date(time);
    const directory = join(
      codexHome,
      "sessions",
      String(day.getUTCFullYear()),
      String(day.getUTCMonth() + 1).padStart(2, "0"),
      String(day.getUTCDate()).padStart(2, "0"),
    );
    await mkdir(directory, { recursive: true });
    const lines = [codexMetaLine({ cwd, sessionId, timestamp: tick(1_000) })];
    for (let turn = 0; turn < turnsPerFile; turn += 1) {
      lines.push(
        codexAssistantLine({ text: "Done.", timestamp: tick(60_000) }),
        JSON.stringify({
          timestamp: tick(1_000),
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call",
            output: padding,
          },
        }),
      );
      const text = pick(HUMAN_TURNS);
      const timestamp = tick(30_000);
      lines.push(codexUserLine({ text, timestamp }));
      codexHistory.push(codexHistoryLine({ sessionId, text, timestamp }));
      userLines += 1;
    }
    await writeFile(
      join(
        directory,
        `rollout-${day.toISOString().slice(0, 10)}-${sessionId}.jsonl`,
      ),
      `${lines.join("\n")}\n`,
    );
    time += DAY_MS / 24;
  }
  await mkdir(codexHome, { recursive: true });
  await writeFile(
    join(codexHome, "history.jsonl"),
    codexHistory.length === 0 ? "" : `${codexHistory.join("\n")}\n`,
  );
  return { claudeHome, codexHome, userLines };
}

async function main(argv) {
  const value = (name, fallback) => {
    const index = argv.indexOf(`--${name}`);
    return index < 0 ? fallback : argv[index + 1];
  };
  const out = value("out");
  if (out === undefined) {
    process.stderr.write(
      "usage: generate-conversation-fixtures.mjs --out <dir> [--claude-files N] [--codex-files N] [--turns N] [--padding BYTES] [--seed N]\n",
    );
    return 2;
  }
  const cwd = join(out, "work", "synthetic-repo");
  await mkdir(cwd, { recursive: true });
  const result = await generateConversationFixtures({
    claudeFiles: Number(value("claude-files", "4")),
    codexFiles: Number(value("codex-files", "2")),
    cwds: [cwd],
    home: join(out, "home"),
    paddingBytes: Number(value("padding", "200")),
    seed: Number(value("seed", "1")),
    turnsPerFile: Number(value("turns", "10")),
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await main(process.argv.slice(2));
}
