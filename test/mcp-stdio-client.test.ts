import { describe, expect, it } from "vitest";

import { withMcpServer } from "../scripts/mcp-stdio-client.mjs";

// A minimal stdio server: answers initialize, then `extra` runs per line.
function server(extra: string, onClose = "process.exit(0)"): string {
  return `
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const message = JSON.parse(line);
  ${extra}
  if (message.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {
      protocolVersion: message.params.protocolVersion, capabilities: {},
      serverInfo: { name: "fake", version: "1.0.0" } } }) + "\\n");
  }
});
rl.on("close", () => { ${onClose}; });`;
}

function run(script: string) {
  return withMcpServer(
    {
      args: ["-e", script],
      command: process.execPath,
      cwd: process.cwd(),
      env: process.env,
    },
    async (client) => client.getServerVersion(),
  );
}

describe("withMcpServer", () => {
  it("returns the body's value and the server's stderr", async () => {
    const { stderr, value } = await run(
      server('if (message.method === "initialize") process.stderr.write("x");'),
    );
    expect(value).toEqual({ name: "fake", version: "1.0.0" });
    expect(stderr).toBe("x");
  });

  it("fails when stdout carries a line that is not JSON-RPC", async () => {
    await expect(
      run(server('process.stdout.write("ready\\n");')),
    ).rejects.toThrow("non-JSON-RPC line: ready");
  });

  it("fails when stdout ends with a fragment that has no newline", async () => {
    await expect(
      run(server("", 'process.stdout.write("ready", () => process.exit(0))')),
    ).rejects.toThrow("non-JSON-RPC line: ready");
  });

  it("fails when the server exits nonzero after stdin closes", async () => {
    await expect(run(server("", "process.exit(1)"))).rejects.toThrow(
      "exited with (1, null)",
    );
  });

  it("fails when the server exits before replying", async () => {
    await expect(run("process.exit(3)")).rejects.toThrow(
      "exited with (3, null)",
    );
  });

  it("fails when the server command cannot be started", async () => {
    await expect(
      withMcpServer(
        {
          command: "repo-knowledge-no-such-command",
          cwd: process.cwd(),
          env: process.env,
        },
        async () => undefined,
      ),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("kills a server that keeps running after stdin closes", async () => {
    await expect(
      run(server("", "setInterval(() => {}, 1_000)")),
    ).rejects.toThrow("did not exit after stdin closed");
  }, 15_000);
});
