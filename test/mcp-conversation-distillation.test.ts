import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  runDefaultRepoKnowledgeCli,
  serveRepoKnowledgeStdio,
  type KnowledgeMutationServiceResolver,
  type KnowledgeReadServiceResolver,
} from "../src/experimental.js";
import { DistillJobCoordinatorError } from "../src/distill-job-coordinator.js";
import type { ConversationDistillationTools } from "../src/host-assisted-conversation-runtime.js";
import { HostAssistedConversationError } from "../src/host-assisted-conversation-service.js";
import { parseStdioEntryArguments } from "../src/stdio-entry.js";
import type { Client } from "@modelcontextprotocol/client";

import {
  callTool,
  connectClient,
  listTools,
  toolStructuredContent,
  toolText,
} from "./support/mcp-test-client.js";

const TOOLS = [
  "prepare_conversation_distillation",
  "submit_conversation_distillation",
];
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
  conversationDistillation: ConversationDistillationTools,
): Promise<Client> {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const handle = serveRepoKnowledgeStdio({
    conversationDistillation,
    logger: { error: vi.fn() },
    mutationServiceResolver: unavailable,
    readServiceResolver: unavailable,
    transport: serverTransport,
  });
  const client = await connectClient(clientTransport, "legacy");
  cleanups.push(async () => {
    await client.close();
    await handle.close();
  });
  return client;
}

async function toolNames(client: Client): Promise<string[]> {
  return (await listTools(client)).map((tool) => tool.name);
}

describe("conversation distillation MCP tools", () => {
  it("M4-AC-015: the real runtime adds the two tools only with --allow-conversation-distillation", async () => {
    const root = await mkdtemp(join(tmpdir(), "rk-conv-distill-mcp-"));
    cleanups.push(() => rm(root, { force: true, recursive: true }));
    const storageRoot = join(root, "storage");
    const serve = async (argv: string[]) => {
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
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
      const client = await connectClient(clientTransport, "legacy");
      cleanups.push(() => client.close());
      return client;
    };
    const plain = await toolNames(await serve(["serve"]));
    for (const name of TOOLS) expect(plain).not.toContain(name);

    const allowed = await serve(["serve", "--allow-conversation-distillation"]);
    const names = await toolNames(allowed);
    expect(names.filter((name) => !TOOLS.includes(name)).sort()).toEqual(
      [...plain].sort(),
    );
    for (const name of TOOLS) expect(names).toContain(name);

    // With no conversation config the global prepare reports what is
    // missing, sends nothing, and creates no conversation data.
    const reply = await callTool(allowed, "prepare_conversation_distillation", {
      store: "global",
    });
    expect(toolStructuredContent(reply)).toMatchObject({
      missing_settings: expect.arrayContaining([
        "conversation-distillation.json",
      ]),
      state: "disabled",
    });
    expect(await readdir(storageRoot)).not.toContain("conversations");
  });

  it("passes prepare input through and returns the structured result", async () => {
    const tools = {
      prepare: vi.fn(async () => ({
        blocked_jobs: [],
        jobs: [],
        notice: "notice text",
        state: "prepared" as const,
      })),
      submit: vi.fn(async () => ({ state: "skipped" })),
    } as unknown as ConversationDistillationTools;
    const client = await connect(tools);
    const reply = await callTool(client, "prepare_conversation_distillation", {
      limit: 2,
      repo: "owner/name",
    });
    expect(tools.prepare).toHaveBeenCalledWith({
      limit: 2,
      repo: "owner/name",
    });
    expect(toolStructuredContent(reply)).toMatchObject({ state: "prepared" });
    expect(toolText(reply)).toContain("0 job(s) prepared");

    const submitted = await callTool(
      client,
      "submit_conversation_distillation",
      {
        job_id: "job-1",
        lease_generation: 1,
        lease_token: "token",
        output: { candidates: [] },
        phase: "extract",
        submission_id: "sub-1",
      },
    );
    expect(tools.submit).toHaveBeenCalledWith(
      expect.objectContaining({ job_id: "job-1", submission_id: "sub-1" }),
    );
    expect(toolStructuredContent(submitted)).toEqual({ state: "skipped" });
  });

  it("rejects a prepare limit above three before calling the service", async () => {
    const tools = {
      prepare: vi.fn(),
      submit: vi.fn(),
    } as unknown as ConversationDistillationTools;
    const client = await connect(tools);
    const reply = await callTool(client, "prepare_conversation_distillation", {
      limit: 4,
    });
    expect(reply).toMatchObject({ isError: true });
    expect(tools.prepare).not.toHaveBeenCalled();
  });

  it("maps coded service errors to an error result", async () => {
    const tools = {
      prepare: vi.fn(),
      submit: vi.fn(async () => {
        throw new HostAssistedConversationError(
          "CONVERSATION_SUBMISSION_REUSED",
          "submission_id was used for a different request",
        );
      }),
    } as unknown as ConversationDistillationTools;
    const client = await connect(tools);
    const reply = await callTool(client, "submit_conversation_distillation", {
      job_id: "job-1",
      lease_generation: 1,
      lease_token: "token",
      output: {},
      phase: "extract",
      submission_id: "sub-1",
    });
    expect(reply).toMatchObject({ isError: true });
    expect(toolText(reply)).toContain("CONVERSATION_SUBMISSION_REUSED");
  });

  it("names the conversation prepare tool for a stale lease", async () => {
    const tools = {
      prepare: vi.fn(),
      submit: vi.fn(async () => {
        throw new DistillJobCoordinatorError(
          "STALE_LEASE",
          "job job-1 no longer owns this lease generation; call prepare_conversation_distillation again",
        );
      }),
    } as unknown as ConversationDistillationTools;
    const client = await connect(tools);
    const reply = await callTool(client, "submit_conversation_distillation", {
      job_id: "job-1",
      lease_generation: 1,
      lease_token: "token",
      output: {},
      phase: "extract",
      submission_id: "sub-1",
    });
    expect(reply).toMatchObject({ isError: true });
    expect(toolText(reply)).toContain(
      "Next action: Call prepare_conversation_distillation again",
    );
    expect(toolText(reply)).not.toContain("prepare_distillation");
  });
});

describe("stdio entry --allow-conversation-distillation", () => {
  it("parses the flag once", () => {
    expect(
      parseStdioEntryArguments(["--allow-conversation-distillation"]),
    ).toEqual({ allowConversationDistillation: true });
    expect(() =>
      parseStdioEntryArguments([
        "--allow-conversation-distillation",
        "--allow-conversation-distillation",
      ]),
    ).toThrow("duplicate --allow-conversation-distillation");
  });
});
