import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ConversationIngestService } from "../src/conversation-ingest-service.js";
import {
  runDefaultRepoKnowledgeCli,
  serveRepoKnowledgeStdio,
  type KnowledgeMutationServiceResolver,
  type KnowledgeReadServiceResolver,
} from "../src/experimental.js";
import { parseStdioEntryArguments } from "../src/stdio-entry.js";
import {
  WireClient,
  callTool,
  readTools,
  toolResult,
  toolStructuredContent,
  toolText,
} from "./support/mcp-test-client.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const unavailable = {
  async resolve() {
    throw new Error("unused");
  },
} as unknown as KnowledgeMutationServiceResolver & KnowledgeReadServiceResolver;

async function connect(
  conversationIngest?: Pick<ConversationIngestService, "ingestFromMcp">,
): Promise<WireClient> {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new WireClient(clientTransport);
  await client.start();
  const handle = serveRepoKnowledgeStdio({
    ...(conversationIngest === undefined ? {} : { conversationIngest }),
    logger: { error: vi.fn() },
    mutationServiceResolver: unavailable,
    readServiceResolver: unavailable,
    transport: serverTransport,
  });
  cleanups.push(async () => {
    await handle.close();
    await client.close();
  });
  await client.request("initialize", {
    capabilities: {},
    clientInfo: { name: "conversation-ingest-test", version: "1.0.0" },
    protocolVersion: "2025-11-25",
  });
  await client.notify("notifications/initialized", {});
  return client;
}

const COMPLETED = {
  counts: {
    by_source: { "claude-code": 2, codex: 1 },
    excluded_by_reason: { "X-DUP": 4 },
    files_read: 3,
    lines_read: 40,
    stored: 3,
  },
  dry_run: false,
  state: "completed",
  truncated: false,
} as const;

describe("ingest_conversations MCP tool (M4-AC-039)", () => {
  it("is absent without the flag", async () => {
    const client = await connect();
    const names = readTools(await client.request("tools/list", {})).map(
      (tool) => tool.name,
    );
    expect(names).not.toContain("ingest_conversations");
  });

  it("is listed with the flag, takes dry_run only, and returns counts", async () => {
    const ingestFromMcp = vi.fn<ConversationIngestService["ingestFromMcp"]>(
      async () => COMPLETED,
    );
    const client = await connect({ ingestFromMcp });
    const tool = readTools(await client.request("tools/list", {})).find(
      (entry) => entry.name === "ingest_conversations",
    );
    expect(tool).toMatchObject({
      annotations: {
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
        readOnlyHint: false,
      },
      inputSchema: {
        additionalProperties: false,
        properties: { dry_run: { type: "boolean" } },
      },
    });
    expect(
      Object.keys(
        (tool!.inputSchema as { properties: Record<string, unknown> })
          .properties,
      ),
    ).toEqual(["dry_run"]);

    const reply = await callTool(client, "ingest_conversations", {
      dry_run: true,
    });
    expect(toolStructuredContent(reply)).toEqual(COMPLETED);
    expect(toolText(reply)).toContain("3 stored from 3 files");
    expect(ingestFromMcp).toHaveBeenCalledWith({ dryRun: true });

    // No path, source, or period argument is accepted.
    for (const argument of [
      { path: "/home/someone/.claude" },
      { source: "codex" },
      { since: "2026-01-01T00:00:00.000Z" },
    ]) {
      const rejected = await callTool(client, "ingest_conversations", argument);
      expect(
        rejected.error !== undefined || toolResult(rejected).isError === true,
      ).toBe(true);
    }
    expect(ingestFromMcp).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      { retry_after: "2026-11-01T00:15:00.000Z", state: "rate_limited" },
      "Rate limited; retry after 2026-11-01T00:15:00.000Z",
    ],
    [{ missing_settings: ["enabled"], state: "disabled" }, "not enabled"],
    [{ state: "reset_pending" }, "reset-key"],
    [{ ...COMPLETED, dry_run: true }, "dry run; nothing written"],
  ] as const)("summarizes %o", async (result, text) => {
    const client = await connect({ ingestFromMcp: async () => result });
    const reply = await callTool(client, "ingest_conversations", {});
    expect(toolStructuredContent(reply)).toEqual(result);
    expect(toolText(reply)).toContain(text);
  });

  it("reports a failure by code only, never the message", async () => {
    const coded = Object.assign(new Error("/home/someone/.claude broke"), {
      code: "CONVERSATION_DATA_PATH_UNSAFE",
    });
    for (const [error, code] of [
      [coded, "CONVERSATION_DATA_PATH_UNSAFE"],
      [new Error("/home/someone/secret"), "CONVERSATION_INGEST_FAILED"],
      [null, "CONVERSATION_INGEST_FAILED"],
    ] as const) {
      const client = await connect({
        ingestFromMcp: async () => {
          throw error;
        },
      });
      const reply = await callTool(client, "ingest_conversations", {});
      expect(toolResult(reply)).toMatchObject({ isError: true });
      expect(toolText(reply)).toContain(code);
      expect(toolText(reply)).not.toContain("/home/someone");
    }
  });

  it("is served by the real runtime only with --allow-conversation-ingest", async () => {
    const root = await mkdtemp(join(tmpdir(), "rk-conv-mcp-"));
    cleanups.push(() => rm(root, { force: true, recursive: true }));
    const storageRoot = join(root, "storage");
    const list = async (argv: string[]) => {
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      const client = new WireClient(clientTransport);
      await client.start();
      cleanups.push(() => client.close());
      await runDefaultRepoKnowledgeCli({
        argv,
        io: {
          stdinIsTTY: false,
          stdoutIsTTY: false,
          writeStderr: () => undefined,
          writeStdout: () => undefined,
        },
        storageRoot,
        transport: serverTransport,
      });
      await client.request("initialize", {
        capabilities: {},
        clientInfo: { name: "conversation-ingest-test", version: "1.0.0" },
        protocolVersion: "2025-11-25",
      });
      await client.notify("notifications/initialized", {});
      return client;
    };
    const plain = await list(["serve"]);
    expect(
      readTools(await plain.request("tools/list", {})).map((tool) => tool.name),
    ).not.toContain("ingest_conversations");

    const allowed = await list(["serve", "--allow-conversation-ingest"]);
    expect(
      readTools(await allowed.request("tools/list", {})).map(
        (tool) => tool.name,
      ),
    ).toContain("ingest_conversations");
    // Without a conversation config the tool reports what is missing and
    // creates no conversation data.
    const reply = await callTool(allowed, "ingest_conversations", {});
    expect(toolStructuredContent(reply)).toMatchObject({ state: "disabled" });
    expect(await readdir(storageRoot)).not.toContain("conversations");
  });
});

describe("stdio entry flags", () => {
  it("parses --allow-conversation-ingest once", () => {
    expect(parseStdioEntryArguments(["--allow-conversation-ingest"])).toEqual({
      allowConversationIngest: true,
    });
    expect(() =>
      parseStdioEntryArguments([
        "--allow-conversation-ingest",
        "--allow-conversation-ingest",
      ]),
    ).toThrow("duplicate --allow-conversation-ingest");
  });
});
