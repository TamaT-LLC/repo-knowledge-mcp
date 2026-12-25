import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  quarantineIncompleteTail,
  readFileIfPresent,
} from "../src/canonical-log-tail.js";

let directory: string;
let log: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "repo-knowledge-log-tail-"));
  log = join(directory, "events.jsonl");
});

afterEach(async () => {
  await rm(directory, { force: true, recursive: true });
});

describe("quarantineIncompleteTail", () => {
  it("moves the torn last line aside and keeps the complete ones", async () => {
    await writeFile(log, '{"a":1}\n{"b":2}\n{"c":');

    await quarantineIncompleteTail("events.jsonl", log);

    expect(await readFile(log, "utf8")).toBe('{"a":1}\n{"b":2}\n');
    expect(await readFile(`${log}.corrupt`, "utf8")).toBe('{"c":');
  });

  it("empties a log that never held a complete line", async () => {
    await writeFile(log, '{"a":');

    await quarantineIncompleteTail("events.jsonl", log);

    expect(await readFile(log, "utf8")).toBe("");
    expect(await readFile(`${log}.corrupt`, "utf8")).toBe('{"a":');
  });

  it.each([
    ["complete", '{"a":1}\n'],
    ["empty", ""],
  ])("does not touch a log that is %s", async (_, content) => {
    await writeFile(log, content);

    await quarantineIncompleteTail("events.jsonl", log);

    expect(await readFile(log, "utf8")).toBe(content);
    expect(await readFileIfPresent(`${log}.corrupt`)).toBeNull();
  });

  it("ignores a log that does not exist", async () => {
    await quarantineIncompleteTail("events.jsonl", log);

    expect(await readFileIfPresent(log)).toBeNull();
  });

  it("does not write the tail through a symbolic link", async () => {
    const outside = join(directory, "outside");
    await writeFile(outside, "untouched");
    await symlink(outside, `${log}.corrupt`);
    await writeFile(log, "torn");

    await expect(quarantineIncompleteTail("events.jsonl", log)).rejects.toThrow(
      "events.jsonl",
    );
    expect(await readFile(outside, "utf8")).toBe("untouched");
    expect(await readFile(log, "utf8")).toBe("torn");
  });
});

describe("readFileIfPresent", () => {
  it("returns the bytes of a file that exists", async () => {
    await writeFile(log, "bytes");

    expect(await readFileIfPresent(log)).toEqual(Buffer.from("bytes"));
  });

  it("rethrows errors other than a missing file", async () => {
    await expect(readFileIfPresent(directory)).rejects.toMatchObject({
      code: "EISDIR",
    });
  });
});
