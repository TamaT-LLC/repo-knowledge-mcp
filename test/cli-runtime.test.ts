import {
  access,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { InMemoryTransport } from "@modelcontextprotocol/server";
import { execa } from "execa";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  REPO_KNOWLEDGE_CLI_HELP,
  SetupStateStore,
  captureCanonicalStateReadOnly,
  loadRepoKnowledgeConfig,
  reduceDomainRecords,
  runDefaultRepoKnowledgeCli,
  type GhCommandResult,
  type GhRunnerLike,
  type RepoKnowledgeCliIo,
} from "../src/experimental.js";
import { WireClient, readTools } from "./support/mcp-test-client.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((path) => rm(path, { force: true, recursive: true })),
  );
});

describe("default CLI runtime", () => {
  it("publishes both command aliases through the built CLI entry", async () => {
    const manifest = JSON.parse(
      await readFile("package.json", "utf8"),
    ) as Record<string, unknown>;
    expect(manifest.bin).toEqual({
      "repo-knowledge": "./dist/bin.js",
      "repo-knowledge-mcp": "./dist/bin.js",
    });

    const storageRoot = join(await temporaryDirectory(), "not-created");
    const result = await execa(process.execPath, ["dist/bin.js", "--help"], {
      env: { ...process.env, REPO_KNOWLEDGE_HOME: storageRoot },
    });
    expect(result.stdout).toBe(REPO_KNOWLEDGE_CLI_HELP.trimEnd());
    expect(result.stderr).toBe("");
    await expect(access(storageRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("exits quietly with 0 when the stdout reader closes early", async () => {
    const storageRoot = join(await temporaryDirectory(), "not-created");
    const child = spawn(process.execPath, ["dist/bin.js", "--help"], {
      env: { ...process.env, REPO_KNOWLEDGE_HOME: storageRoot },
      stdio: ["ignore", "pipe", "pipe"],
    });
    // Close the read end before the CLI writes, like `repo-knowledge ... | head`
    // after head has exited, so the first stdout write fails with EPIPE.
    child.stdout.destroy();
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const [code, signal] = (await once(child, "close")) as [
      number | null,
      NodeJS.Signals | null,
    ];

    expect({ code, signal, stderr }).toEqual({
      code: 0,
      signal: null,
      stderr: "",
    });
  });

  // /dev/full fails every write with ENOSPC; only Linux has it.
  it.skipIf(process.platform !== "linux")(
    "leaves serve's stdout errors to the MCP transport, which ends the session with 0",
    async () => {
      const storageRoot = join(await temporaryDirectory(), "storage");
      const full = await open("/dev/full", "w");
      try {
        const run = (args: string[], input: string) =>
          spawnSync(process.execPath, ["dist/bin.js", ...args], {
            encoding: "utf8",
            env: { ...process.env, REPO_KNOWLEDGE_HOME: storageRoot },
            input,
            stdio: ["pipe", full.fd, "pipe"],
            timeout: 30_000,
          });
        const initialize = `${JSON.stringify({
          id: 1,
          jsonrpc: "2.0",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1" },
            protocolVersion: "2025-11-25",
          },
        })}\n`;
        const serve = run(["serve"], initialize);
        const help = run(["--help"], "");

        expect(serve.status).toBe(0);
        expect(serve.stderr).toContain("MCP stdio transport error");
        expect(serve.stderr).toContain("ENOSPC");
        // Any other command still fails when its own output is lost.
        expect(help.status).toBe(1);
      } finally {
        await full.close();
      }
    },
  );

  it("shows help on platforms without canonical storage support", async () => {
    const help = output({ stdinIsTTY: true, stdoutIsTTY: true });
    const platform = vi
      .spyOn(process, "platform", "get")
      .mockReturnValue("win32");
    try {
      expect(
        await runDefaultRepoKnowledgeCli({ argv: ["--help"], io: help.io }),
      ).toBe(0);
      expect(help.stdout()).toBe(REPO_KNOWLEDGE_CLI_HELP);
    } finally {
      platform.mockRestore();
    }
  });
  it("keeps help and bootstrap output side-effect free", async () => {
    const parent = await temporaryDirectory();
    const storageRoot = join(parent, "not-created");
    const help = output({ stdinIsTTY: true, stdoutIsTTY: true });

    await expect(
      runDefaultRepoKnowledgeCli({ argv: [], io: help.io, storageRoot }),
    ).resolves.toBe(0);
    expect(help.stdout()).toBe(REPO_KNOWLEDGE_CLI_HELP);
    await expect(access(storageRoot)).rejects.toMatchObject({ code: "ENOENT" });

    const bootstrap = output({ stdinIsTTY: false, stdoutIsTTY: false });
    const ghRun = vi.fn<GhRunnerLike["run"]>();
    await expect(
      runDefaultRepoKnowledgeCli({
        argv: ["export", "owner/repository", "--bootstrap"],
        ghRunner: { run: ghRun },
        io: bootstrap.io,
        storageRoot,
      }),
    ).resolves.toBe(0);
    expect(bootstrap.stdout()).toBe(
      'Before modifying code, call the repo-knowledge MCP `get_rules` tool with {"repo":"owner/repository"} and the files you expect to change.\n',
    );
    expect(ghRun).not.toHaveBeenCalled();
    await expect(access(storageRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("exports the requested repository instead of a configured default without writes", async () => {
    const storageRoot = await temporaryDirectory();
    const configPath = join(storageRoot, "config.json");
    const config = '{"defaultRepo":"owner/repository-a"}\n';
    await writeFile(configPath, config);
    const captured = output({ stdinIsTTY: false, stdoutIsTTY: false });
    const ghRun = vi.fn<GhRunnerLike["run"]>();

    await expect(
      runDefaultRepoKnowledgeCli({
        argv: ["export", "owner/repository-b", "--bootstrap"],
        ghRunner: { run: ghRun },
        io: captured.io,
        storageRoot,
      }),
    ).resolves.toBe(0);

    expect(captured.stdout()).toContain('{"repo":"owner/repository-b"}');
    expect(captured.stdout()).not.toContain("repository-a");
    expect(captured.stderr()).toBe("");
    expect(ghRun).not.toHaveBeenCalled();
    expect(await readFile(configPath, "utf8")).toBe(config);
    expect(await readdir(storageRoot)).toEqual(["config.json"]);
  });

  it("runs doctor without initializing missing storage", async () => {
    const parent = await temporaryDirectory();
    const storageRoot = join(parent, "not-created");
    const captured = output({ stdinIsTTY: true, stdoutIsTTY: true });

    await expect(
      runDefaultRepoKnowledgeCli({
        argv: ["doctor", "owner/repository"],
        ghRunner: new HealthyGhRunner(),
        io: captured.io,
        storageRoot,
      }),
    ).resolves.toBe(1);

    expect(JSON.parse(captured.stdout())).toMatchObject({
      ok: false,
      summary: { fail: expect.any(Number) },
    });
    expect(captured.stderr()).toBe("");
    await expect(access(storageRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("starts the real MCP stdio server for an argument-free pipe", async () => {
    const storageRoot = join(await temporaryDirectory(), "storage");
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new WireClient(clientTransport);
    const captured = output({ stdinIsTTY: false, stdoutIsTTY: false });
    await client.start();
    try {
      await expect(
        runDefaultRepoKnowledgeCli({
          argv: [],
          io: captured.io,
          storageRoot,
          transport: serverTransport,
        }),
      ).resolves.toBe(0);
      const initialized = await client.request("initialize", {
        capabilities: {},
        clientInfo: { name: "cli-runtime-test", version: "1.0.0" },
        protocolVersion: "2025-11-25",
      });
      expect(initialized).not.toHaveProperty("error");
      await client.notify("notifications/initialized", {});

      const tools = readTools(await client.request("tools/list", {}));
      expect(tools.map((tool) => tool.name).sort()).toEqual([
        "add_knowledge",
        "get_knowledge",
        "get_rules",
        "ingest_pr",
        "prepare_distillation",
        "record_outcome",
        "search_knowledge",
        "stats",
        "submit_distillation",
        "sync_repo",
        "update_knowledge",
      ]);
      expect(captured.stdout()).toBe("");
      expect(captured.stderr()).toBe("");
    } finally {
      await client.close();
    }
  });

  it("initializes a workspace from its remote without transmitting review content", async () => {
    const parent = await temporaryDirectory();
    const storageRoot = join(parent, "storage");
    const workspacePath = join(parent, "workspace");
    await mkdir(workspacePath, { mode: 0o700 });
    const canonicalWorkspacePath = await realpath(workspacePath);
    const confirmationIds: string[] = [];
    const captured = output(
      { stdinIsTTY: true, stdoutIsTTY: true },
      async (request) => {
        confirmationIds.push(request.id);
        return request.id === "trust.U_reviewer";
      },
    );
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("provider transmission must remain off"));

    try {
      const exitCode = await runDefaultRepoKnowledgeCli({
        argv: ["setup", "--json"],
        clock: () => new Date("2026-08-09T00:00:00.000Z"),
        cwd: workspacePath,
        ghRunner: new SetupGhRunner(),
        gitRemoteReader: {
          readOrigin: async () => "https://github.com/owner/repository.git",
        },
        io: captured.io,
        storageRoot,
      });
      expect(exitCode, captured.stderr()).toBe(0);
      expect(captured.stdout().trim().split("\n")).toHaveLength(1);
      expect(captured.stderr()).toContain(
        "Before initial sync for owner/repository",
      );
      expect(captured.stderr()).toContain(
        "provider off · Jev off · host-assisted off",
      );
      expect(captured.stderr()).not.toContain("Prefer the repository helper.");

      const result = JSON.parse(captured.stdout()) as {
        repository: { storage_path: string; workspace_path: string };
        state_path: string;
      };
      expect(result.repository.workspace_path).toBe(canonicalWorkspacePath);
      const config = await loadRepoKnowledgeConfig(
        join(storageRoot, "config.json"),
      );
      expect(config).toMatchObject({
        defaultRepo: "owner/repository",
        hostAssistedDistillation: {
          allowReviewContentTransmission: false,
          enabled: false,
        },
        llm: { allowCloudTransmission: false, mode: "disabled" },
        repos: ["owner/repository"],
        trust: {
          autoActivateTrustedHuman: false,
          trustedActorIds: ["U_reviewer"],
          trustedLogins: ["alice"],
        },
        workspaceMappings: {
          [canonicalWorkspacePath]: "owner/repository",
        },
      });
      const capture = await captureCanonicalStateReadOnly(
        result.repository.storage_path,
      );
      const domain = reduceDomainRecords(
        capture.records.map((entry) => entry.record),
      );
      expect(domain.comments).toHaveLength(1);
      expect(domain.comments[0]).toMatchObject({
        actor: { actor_id: "U_reviewer", login: "alice" },
        body: "Prefer the repository helper.",
        diff_hunk: "@@ -1 +1 @@",
      });
      expect(domain.distillJobs.length).toBeGreaterThanOrEqual(1);
      expect(
        await new SetupStateStore(result.repository.storage_path).read(),
      ).toMatchObject({ phase: "complete" });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(confirmationIds).toEqual([
        "transmission.provider",
        "transmission.host-assisted",
        "trust.U_reviewer",
        "conversations.claude-code",
        "conversations.codex",
      ]);
      // Declining both sources writes no conversation config.
      await expect(
        access(join(storageRoot, "conversation-distillation.json")),
      ).rejects.toMatchObject({ code: "ENOENT" });
      await expect(
        access(join(workspacePath, ".repo-knowledge")),
      ).rejects.toMatchObject({ code: "ENOENT" });

      const rerun = output(
        { stdinIsTTY: true, stdoutIsTTY: true },
        async (request) => {
          confirmationIds.push(request.id);
          return false;
        },
      );
      await expect(
        runDefaultRepoKnowledgeCli({
          argv: ["setup", "--json"],
          clock: () => new Date("2026-08-09T00:00:00.000Z"),
          cwd: workspacePath,
          ghRunner: new SetupGhRunner(),
          gitRemoteReader: {
            readOrigin: async () => "https://github.com/owner/repository.git",
          },
          io: rerun.io,
          storageRoot,
        }),
      ).resolves.toBe(0);
      expect(JSON.parse(rerun.stdout())).toMatchObject({ resumed: true });
      const rerunCapture = await captureCanonicalStateReadOnly(
        result.repository.storage_path,
      );
      expect(rerunCapture.canonicalDigest).toBe(capture.canonicalDigest);
      expect(rerunCapture.records).toHaveLength(capture.records.length);
      // A rerun asks only the conversation-source questions again: they
      // were declined, so no conversation config exists yet.
      expect(confirmationIds.slice(5)).toEqual([
        "conversations.claude-code",
        "conversations.codex",
      ]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("rejects a repository and workspace identity mismatch before registry mutation", async () => {
    const parent = await temporaryDirectory();
    const storageRoot = join(parent, "storage");
    const workspacePath = join(parent, "workspace");
    await mkdir(workspacePath, { mode: 0o700 });
    const captured = output(
      { stdinIsTTY: true, stdoutIsTTY: true },
      async () => false,
    );

    await expect(
      runDefaultRepoKnowledgeCli({
        argv: ["setup", "other/repository"],
        cwd: workspacePath,
        ghRunner: new MismatchSetupGhRunner(),
        gitRemoteReader: {
          readOrigin: async () => "https://github.com/owner/repository.git",
        },
        io: captured.io,
        storageRoot,
      }),
    ).resolves.toBe(1);

    expect(captured.stderr()).toContain("SETUP_REPOSITORY_MISMATCH");
    expect(
      await loadRepoKnowledgeConfig(join(storageRoot, "config.json")),
    ).toMatchObject({ repos: [], workspaceMappings: {} });
    await expect(
      access(join(storageRoot, "repositories.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });
});

class HealthyGhRunner implements GhRunnerLike {
  async run(args: readonly string[]): Promise<GhCommandResult> {
    if (args[0] === "--version") {
      return { stderr: "", stdout: "gh version fixture\n" };
    }
    if (args[0] === "auth") {
      return { stderr: "", stdout: "authenticated\n" };
    }
    const query = args.find((value) => value.startsWith("query=")) ?? "";
    if (query.includes("RepoKnowledgeDoctor")) {
      return {
        stderr: "",
        stdout: JSON.stringify({ data: { viewer: { login: "fixture" } } }),
      };
    }
    if (query.includes("ResolveRepository")) {
      return {
        stderr: "",
        stdout: JSON.stringify({
          data: {
            repository: {
              id: "R_repository",
              nameWithOwner: "owner/repository",
            },
          },
        }),
      };
    }
    throw new Error(`unexpected gh arguments: ${args.join(" ")}`);
  }
}

class SetupGhRunner implements GhRunnerLike {
  async run(args: readonly string[]): Promise<GhCommandResult> {
    if (args[0] === "--version") {
      return { stderr: "", stdout: "gh version fixture\n" };
    }
    if (args.join(" ") === "api --include /rate_limit") {
      return {
        stderr: "",
        stdout:
          "HTTP/2.0 200 OK\r\nDate: Mon, 02 Nov 2026 00:00:00 GMT\r\n\r\n{}",
      };
    }
    if (args[0] === "auth") {
      return { stderr: "", stdout: "authenticated\n" };
    }
    const query = args.find((value) => value.startsWith("query=")) ?? "";
    if (query.includes("RepoKnowledgeDoctor")) {
      return response({ viewer: { login: "fixture" } });
    }
    if (query.includes("ResolveRepository")) {
      return response({
        repository: {
          id: "R_repository",
          nameWithOwner: "owner/repository",
        },
      });
    }
    if (query.includes("ListUpdatedPullRequests")) {
      return response({
        repository: {
          id: "R_repository",
          nameWithOwner: "owner/repository",
          pullRequests: {
            nodes: [
              {
                id: "PR_node",
                number: 7,
                updatedAt: "2026-08-08T00:00:00.000Z",
              },
            ],
            pageInfo: { endCursor: null, hasNextPage: false },
          },
        },
      });
    }
    if (query.includes("FetchPullRequestSnapshot")) {
      return response({
        repository: {
          id: "R_repository",
          nameWithOwner: "owner/repository",
          pullRequest: {
            baseRefOid: "base-oid",
            headRefOid: "head-oid",
            id: "PR_node",
            mergedAt: null,
            number: 7,
            reviewThreads: {
              nodes: [
                {
                  comments: {
                    nodes: [
                      {
                        author: {
                          __typename: "User",
                          id: "U_reviewer",
                          login: "alice",
                        },
                        authorAssociation: "MEMBER",
                        body: "Prefer the repository helper.",
                        createdAt: "2026-08-08T00:00:00.000Z",
                        diffHunk: "@@ -1 +1 @@",
                        id: "C_review",
                        updatedAt: "2026-08-08T00:00:00.000Z",
                        url: "https://github.com/owner/repository/pull/7#discussion_r1",
                      },
                    ],
                    pageInfo: { endCursor: null, hasNextPage: false },
                  },
                  id: "thread-1",
                  isOutdated: false,
                  isResolved: true,
                  path: "src/index.ts",
                },
              ],
              pageInfo: { endCursor: null, hasNextPage: false },
            },
            reviews: {
              nodes: [],
              pageInfo: { endCursor: null, hasNextPage: false },
            },
            title: "Guided setup fixture",
            updatedAt: "2026-08-08T00:00:00.000Z",
          },
        },
      });
    }
    if (query.includes("ValidatePullRequestSnapshot")) {
      return response({
        nodes: [
          {
            __typename: "PullRequestReviewThread",
            comments: { totalCount: 1 },
            id: "thread-1",
            isOutdated: false,
            isResolved: true,
            path: "src/index.ts",
          },
        ],
        repository: {
          id: "R_repository",
          pullRequest: {
            baseRefOid: "base-oid",
            headRefOid: "head-oid",
            id: "PR_node",
            mergedAt: null,
            number: 7,
            reviewThreads: { totalCount: 1 },
            reviews: { totalCount: 0 },
            title: "Guided setup fixture",
            updatedAt: "2026-08-08T00:00:00.000Z",
          },
        },
      });
    }
    throw new Error(`unexpected gh arguments: ${args.join(" ")}`);
  }
}

class MismatchSetupGhRunner implements GhRunnerLike {
  async run(args: readonly string[]): Promise<GhCommandResult> {
    const query = args.find((value) => value.startsWith("query=")) ?? "";
    if (!query.includes("ResolveRepository")) {
      throw new Error(`unexpected gh arguments: ${args.join(" ")}`);
    }
    const owner = args.find((value) => value.startsWith("owner="));
    const name = args.find((value) => value.startsWith("name="));
    const repository = `${owner?.slice("owner=".length)}/${name?.slice("name=".length)}`;
    return response({
      repository: {
        id: repository === "other/repository" ? "R_other" : "R_repository",
        nameWithOwner: repository,
      },
    });
  }
}

function response(data: unknown): GhCommandResult {
  return { stderr: "", stdout: JSON.stringify({ data }) };
}

function output(
  tty: {
    readonly stdinIsTTY: boolean;
    readonly stdoutIsTTY: boolean;
  },
  confirm?: NonNullable<RepoKnowledgeCliIo["confirm"]>,
  input: NonNullable<RepoKnowledgeCliIo["input"]> = async () => "claude-test",
) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: RepoKnowledgeCliIo = {
    ...tty,
    ...(confirm === undefined ? {} : { confirm, input }),
    writeStderr: (value) => stderr.push(value),
    writeStdout: (value) => stdout.push(value),
  };
  return {
    io,
    stderr: () => stderr.join(""),
    stdout: () => stdout.join(""),
  };
}

async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "rkm-cli-runtime-"));
  temporaryDirectories.push(path);
  return path;
}
