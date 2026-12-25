/* global AggregateError, clearTimeout, setTimeout */

import { spawn } from "node:child_process";

import {
  Client,
  deserializeMessage,
  serializeMessage,
} from "@modelcontextprotocol/client";

const EXIT_GRACE_MS = 5_000;

/**
 * Starts an MCP server process, runs `body` with an SDK `Client` connected to
 * it over stdio, and resolves to the body's value and the server's stderr.
 *
 * The SDK's `StdioClientTransport` skips stdout lines that are not JSON and
 * never reports the exit status, so this transport keeps the wire checks the
 * smoke and E2E tests rely on: every stdout line must be a JSON-RPC message,
 * and once stdin closes the server must exit on its own with code 0.
 */
export async function withMcpServer({ args = [], command, cwd, env }, body) {
  const transport = new StrictStdioTransport(command, args, cwd, env);
  const client = new Client({ name: "repo-knowledge-test", version: "1.0.0" });
  const failures = [];
  let value;
  try {
    await client.connect(transport);
    value = await body(client);
  } catch (error) {
    failures.push(error);
  }
  try {
    // Not `client.close()`: once the server has gone, the client drops its
    // transport and would skip the exit check.
    await transport.close();
  } catch (error) {
    failures.push(error);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(failures, failures.map(String).join("; "));
  }
  return { stderr: transport.stderr, value };
}

class StrictStdioTransport {
  stderr = "";

  #buffer = "";
  #child;
  #closed;
  #invalid;
  #killed = false;

  #spawn;

  constructor(command, args, cwd, env) {
    this.#spawn = { args, command, options: { cwd, env, stdio: "pipe" } };
  }

  async start() {
    // Spawned here, not in the constructor: Node emits 'spawn' and 'error' on
    // the next tick, so the listeners below must be attached in the same tick.
    const { args, command, options } = this.#spawn;
    const child = spawn(command, args, options);
    this.#child = child;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });
    child.stdout.on("data", (chunk) => this.#read(chunk));
    // The exit status decides the outcome; an unobserved stream error would
    // instead crash the test worker.
    child.stdin.on("error", () => {});
    this.#closed = new Promise((resolve) => {
      child.once("close", (code, signal) => {
        resolve({ code, signal });
        this.onclose?.();
      });
    });
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
  }

  async send(message) {
    this.#child.stdin.write(serializeMessage(message));
  }

  async close() {
    const child = this.#child;
    // Never started, or the spawn itself failed: there is no exit to check.
    if (child === undefined || child.pid === undefined) return;
    if (child.exitCode === null && child.signalCode === null) {
      child.stdin.end();
      const timer = setTimeout(() => {
        this.#killed = true;
        child.kill("SIGKILL");
      }, EXIT_GRACE_MS);
      await this.#closed;
      clearTimeout(timer);
    }
    const { code, signal } = await this.#closed;
    // A fragment the server left without a newline is not a message either.
    if (this.#buffer !== "") this.#invalid ??= this.#buffer;
    if (this.#invalid !== undefined) {
      throw new Error(
        `MCP stdout carried a non-JSON-RPC line: ${this.#invalid}`,
      );
    }
    if (this.#killed) {
      throw new Error("MCP server did not exit after stdin closed");
    }
    if (code !== 0 || signal !== null) {
      throw new Error(`MCP server exited with (${code}, ${signal})`);
    }
  }

  #read(chunk) {
    this.#buffer += chunk;
    let newline = this.#buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.#buffer.slice(0, newline).replace(/\r$/u, "");
      this.#buffer = this.#buffer.slice(newline + 1);
      newline = this.#buffer.indexOf("\n");
      if (line === "") continue;
      let message;
      try {
        message = deserializeMessage(line);
      } catch {
        // Fail fast: pending requests reject once the process is gone.
        this.#invalid ??= line;
        this.#child.kill("SIGTERM");
        continue;
      }
      this.onmessage?.(message);
    }
  }
}
