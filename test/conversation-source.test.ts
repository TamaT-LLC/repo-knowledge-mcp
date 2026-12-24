import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { execa } from "execa";
import { afterEach, describe, expect, it, vi } from "vitest";

/** Tests of the handle check need a mounted `/proc`, not only Linux. */
const procMounted = process.platform === "linux" && existsSync("/proc/self/fd");

/** Runs before the reader's own `realpath` / `lstat`, to time a swap. */
const lookupHooks: {
  lstat?: (() => Promise<void>) | undefined;
  readlink?: (() => Promise<void>) | undefined;
  realpath?: (() => Promise<void>) | undefined;
} = {};

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      const hook = lookupHooks.lstat;
      lookupHooks.lstat = undefined;
      await hook?.();
      return actual.lstat(...args);
    },
    readlink: async (...args: Parameters<typeof actual.readlink>) => {
      const hook = lookupHooks.readlink;
      lookupHooks.readlink = undefined;
      await hook?.();
      return actual.readlink(...args);
    },
    realpath: async (...args: Parameters<typeof actual.realpath>) => {
      const hook = lookupHooks.realpath;
      lookupHooks.realpath = undefined;
      await hook?.();
      return actual.realpath(...args);
    },
  };
});

import { generateConversationFixtures } from "../scripts/generate-conversation-fixtures.mjs";
import {
  digestHead,
  jsonlFilesIn,
  parseSourceLines,
  safeEntry,
  sortedEntries,
  sourceFile,
  type SourceLine,
} from "../src/conversation-source.js";

const roots: string[] = [];

afterEach(async () => {
  lookupHooks.lstat = undefined;
  lookupHooks.readlink = undefined;
  lookupHooks.realpath = undefined;
  for (const root of roots.splice(0)) {
    await rm(root, { force: true, recursive: true });
  }
});

async function temporary(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "rk-conv-src-")));
  roots.push(root);
  return root;
}

async function readAll(
  path: string,
  from = 0,
  roots: readonly string[] = [dirname(path)],
): Promise<SourceLine[]> {
  const lines: SourceLine[] = [];
  const parse = () => ({ events: [], status: "read" as const });
  for await (const line of parseSourceLines(
    sourceFile("claude-code", path, path, "transcript", roots),
    from,
    { history: parse, transcript: parse },
  )) {
    lines.push(line);
  }
  return lines;
}

function failWith(code: string): () => Promise<void> {
  return () => Promise.reject(Object.assign(new Error(code), { code }));
}

describe("conversation source reader", () => {
  it("ends a line that spans read chunks at its byte offset", async () => {
    const root = await temporary();
    const path = join(root, "log.jsonl");
    // Longer than one 64 KiB stream chunk, so it is split across chunks.
    const long = `{"x":"${"a".repeat(200_000)}"}\n`;
    const short = `{"y":1}\n`;
    await writeFile(path, `${long}${short}{"torn":`);
    const lines = await readAll(path);
    expect(lines.map((line) => line.end)).toEqual([
      long.length,
      long.length + short.length,
    ]);
    // Resuming at a recorded end starts at the next line, not inside one.
    expect((await readAll(path, lines[0]!.end)).map((l) => l.end)).toEqual([
      long.length + short.length,
    ]);
  });

  it("ends an oversized line after its newline so the next line still reads", async () => {
    const root = await temporary();
    const path = join(root, "log.jsonl");
    const huge = `${"b".repeat((1 << 20) + 10)}\n`;
    await writeFile(path, `${huge}{"y":1}\n`);
    const lines = await readAll(path);
    expect(lines).toEqual([
      { end: huge.length, events: [], status: "oversized" },
      { end: huge.length + 8, events: [], status: "read" },
    ]);
  });

  it("refuses a FIFO without blocking", async () => {
    const root = await temporary();
    const path = join(root, "fifo.jsonl");
    await execa("mkfifo", [path]);
    await expect(readAll(path)).rejects.toMatchObject({ code: "EINVAL" });
    await expect(
      digestHead(sourceFile("codex", path, path, "history", [root]), 16),
    ).rejects.toMatchObject({ code: "EINVAL" });
  });

  it("refuses a file whose directory was swapped for a link out of home", async () => {
    const root = await temporary();
    const home = join(root, "home");
    const project = join(home, "projects", "p");
    const outside = join(root, "outside");
    await mkdir(project, { recursive: true });
    await mkdir(outside);
    const path = join(project, "s.jsonl");
    await writeFile(path, `{"y":1}\n`);
    await writeFile(join(outside, "s.jsonl"), `{"secret":1}\n`);
    // Listed while inside home; the directory is then replaced by a link
    // to a directory outside it, holding a file of the same name.
    expect(await readAll(path, 0, [home])).toHaveLength(1);
    await rename(project, `${project}.old`);
    await symlink(outside, project);
    await expect(readAll(path, 0, [home])).rejects.toMatchObject({
      code: "EACCES",
    });
    await expect(
      digestHead(sourceFile("codex", path, path, "history", [home]), 4),
    ).rejects.toMatchObject({ code: "EACCES" });
  });

  it.runIf(procMounted)(
    "refuses a file whose directory is swapped back while it is checked",
    async () => {
      const root = await temporary();
      const home = join(root, "home");
      const project = join(home, "projects", "p");
      const outside = join(root, "outside");
      await mkdir(project, { recursive: true });
      await mkdir(outside);
      const path = join(project, "s.jsonl");
      await writeFile(path, `{"y":1}\n`);
      await writeFile(join(outside, "s.jsonl"), `{"secret":1}\n`);
      const inside = `${project}.inside`;
      const toLink = async () => {
        await rename(project, inside);
        await symlink(outside, project);
      };
      const toInside = async () => {
        await rm(project);
        await rename(inside, project);
      };
      // Opened through the link; the directory is put back for a path
      // lookup and swapped out again before the file is compared.
      await toLink();
      lookupHooks.realpath = toInside;
      lookupHooks.lstat = toLink;
      await expect(readAll(path, 0, [home])).rejects.toMatchObject({
        code: "EACCES",
      });
    },
  );

  it.runIf(procMounted)(
    "refuses a handle /proc will not name while /proc is mounted",
    async () => {
      const root = await temporary();
      const path = join(root, "s.jsonl");
      await writeFile(path, `{"y":1}\n`);
      const vanished = async () => {
        throw Object.assign(new Error("gone"), { code: "ENOENT" });
      };
      lookupHooks.readlink = vanished;
      await expect(readAll(path, 0, [root])).rejects.toMatchObject({
        code: "EACCES",
      });
      lookupHooks.readlink = vanished;
      expect(await sortedEntries(root, [root])).toEqual([]);
    },
  );

  it.runIf(procMounted)(
    "falls back to path checks only when /proc itself is missing",
    async () => {
      const root = await temporary();
      const path = join(root, "s.jsonl");
      await writeFile(path, `{"y":1}\n`);
      // What naming the handle, then looking for /proc, fails with.
      const readWith = async (naming: string, looking: string) => {
        lookupHooks.readlink = async () => {
          lookupHooks.lstat = failWith(looking);
          await failWith(naming)();
        };
        return (await readAll(path, 0, [root])).length;
      };

      await expect(readWith("ENOENT", "ENOENT")).resolves.toBe(1);
      await expect(readWith("ENOENT", "EACCES")).rejects.toMatchObject({
        code: "EACCES",
      });
      await expect(readWith("EIO", "ENOENT")).rejects.toMatchObject({
        code: "EACCES",
      });
    },
  );

  it("reports an entry it cannot look at as a gap, but not a missing one", async () => {
    const root = await temporary();
    const path = join(root, "s.jsonl");
    await writeFile(path, "");
    const gaps = vi.fn();

    await safeEntry(join(root, "gone"), "file", [root], gaps);
    await safeEntry(join(path, "below-a-file"), "file", [root], gaps);
    expect(gaps).not.toHaveBeenCalled();

    lookupHooks.lstat = failWith("EACCES");
    await expect(safeEntry(path, "file", [root], gaps)).resolves.toBeNull();
    expect(gaps).toHaveBeenCalledTimes(1);

    lookupHooks.realpath = failWith("EACCES");
    const listed = [];
    for await (const file of jsonlFilesIn(root, [root], gaps)) {
      listed.push(file);
    }
    expect(listed).toEqual([]);
    expect(gaps).toHaveBeenCalledTimes(2);
  });

  it("lists nothing from a directory swapped for a link out of home", async () => {
    const root = await temporary();
    const home = join(root, "home");
    const project = join(home, "projects", "p");
    const outside = join(root, "outside");
    await mkdir(project, { recursive: true });
    await mkdir(outside);
    await writeFile(join(project, "a.jsonl"), "");
    await writeFile(join(outside, "secret-name.jsonl"), "");
    expect(await sortedEntries(project, [home])).toEqual(["a.jsonl"]);
    await rename(project, `${project}.old`);
    await symlink(outside, project);
    const swapped = vi.fn();
    expect(await sortedEntries(project, [home], swapped)).toEqual([]);
    expect(swapped).toHaveBeenCalled();
  });

  it("marks a listing incomplete for an unreadable directory, not a gone one", async () => {
    const root = await temporary();
    const gone = vi.fn();
    expect(await sortedEntries(join(root, "gone"), [root], gone)).toEqual([]);
    expect(gone).not.toHaveBeenCalled();
    const loop = join(root, "loop");
    await symlink("loop", loop);
    const unreadable = vi.fn();
    expect(await sortedEntries(loop, [root], unreadable)).toEqual([]);
    expect(unreadable).toHaveBeenCalled();
  });

  it("generates padded tool lines that stay under the line limit", async () => {
    const root = await temporary();
    const largest = (1 << 20) - (64 << 10);
    await generateConversationFixtures({
      claudeFiles: 1,
      codexFiles: 1,
      cwds: [join(root, "w".repeat(200))],
      home: root,
      paddingBytes: largest,
      turnsPerFile: 1,
    });
    const files = (await readdir(root, { recursive: true }))
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => join(root, name));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      for (const line of await readAll(file)) {
        expect(line.status).not.toBe("oversized");
      }
    }
    await expect(
      generateConversationFixtures({
        cwds: [root],
        home: root,
        paddingBytes: largest + 1,
      }),
    ).rejects.toBeInstanceOf(RangeError);
  });
});
