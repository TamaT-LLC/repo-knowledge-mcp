import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readCanonicalJsonlReadOnly } from "../src/sqlite-projection.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "rk-canonical-jsonl-"));
  await mkdir(join(root, "events"));
});

afterEach(async () => {
  await rm(root, { force: true, recursive: true });
});

describe("readCanonicalJsonlReadOnly", () => {
  it("has no records for a missing file", async () => {
    await expect(
      readCanonicalJsonlReadOnly(root, "events/missing.jsonl"),
    ).resolves.toEqual([]);
  });

  it("refuses a symlink in place of the file", async () => {
    const outside = join(root, "outside.jsonl");
    await writeFile(outside, "");
    await symlink(outside, join(root, "events", "linked.jsonl"));
    await expect(
      readCanonicalJsonlReadOnly(root, "events/linked.jsonl"),
    ).rejects.toThrow(/regular files/);
  });

  it("refuses a directory in place of the file", async () => {
    await mkdir(join(root, "events", "dir.jsonl"));
    await expect(
      readCanonicalJsonlReadOnly(root, "events/dir.jsonl"),
    ).rejects.toThrow(/regular files/);
  });
});
