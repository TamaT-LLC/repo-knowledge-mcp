import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { execa } from "execa";

/** Writes the Python bridge that gives a child a terminal; returns its path. */
export async function writePtyBridge(directory: string): Promise<string> {
  const path = join(directory, "pty_bridge.py");
  await writeFile(path, ptyBridgeSource(), "utf8");
  return path;
}

/** A CLI child on a real pseudo terminal; output is read in order. */
export class PtySession {
  private cursor = 0;
  private output = "";

  private readonly child: ReturnType<typeof createPtyChild>;

  constructor(
    bridge: string,
    command: readonly string[],
    env: NodeJS.ProcessEnv,
  ) {
    const child = createPtyChild([bridge, ...command], env);
    this.child = child;
    child.stdout?.on("data", (chunk: Buffer | string) => {
      this.output += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      this.output += chunk.toString();
    });
  }

  send(value: string): void {
    this.child.stdin?.write(value);
  }

  async waitFor(value: string, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const index = this.output.indexOf(value, this.cursor);
      if (index >= 0) {
        this.cursor = index + value.length;
        return;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting for ${JSON.stringify(value)}. Output:\n${this.output}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  async finish(): Promise<{ exitCode: number; output: string }> {
    const result = await this.child;
    return { exitCode: result.exitCode ?? 0, output: this.output };
  }
}

function createPtyChild(args: readonly string[], env: NodeJS.ProcessEnv) {
  return execa("python3", args, {
    env,
    reject: false,
    stdin: "pipe",
    stderr: "pipe",
    stdout: "pipe",
  });
}

function ptyBridgeSource(): string {
  return `
import os
import pty
import select
import sys

saved_stdin = os.dup(sys.stdin.fileno())
saved_stdout = os.dup(sys.stdout.fileno())
pid, master = pty.fork()
if pid == 0:
    if os.environ.get("RKM_CHILD_STDIN_PIPE") == "1":
        os.dup2(saved_stdin, sys.stdin.fileno())
    if os.environ.get("RKM_CHILD_STDOUT_PIPE") == "1":
        os.dup2(saved_stdout, sys.stdout.fileno())
    os.execvpe(sys.argv[1], sys.argv[1:], os.environ)

inputs = [master, sys.stdin.fileno()]
while True:
    readable, _, _ = select.select(inputs, [], [])
    if master in readable:
        try:
            data = os.read(master, 4096)
        except OSError:
            break
        if not data:
            break
        os.write(sys.stdout.fileno(), data)
    if sys.stdin.fileno() in readable:
        data = os.read(sys.stdin.fileno(), 4096)
        if data:
            os.write(master, data)
        else:
            inputs.remove(sys.stdin.fileno())

_, status = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(status))
`;
}
