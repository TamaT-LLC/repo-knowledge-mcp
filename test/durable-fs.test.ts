import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  assertRegularFileOrMissing,
  hashFileOrNull,
  isDirectory,
  lstatNoFollow,
  pathExists,
} from "../src/durable-fs.js";

const unsafe = () => new Error("unsafe path");

describe("reading a path that may be missing", () => {
  let root: string;
  let file: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "durable-fs-"));
    file = join(root, "file");
    await writeFile(file, "content");
  });

  afterAll(async () => {
    await rm(root, { force: true, recursive: true });
  });

  it("distinguishes a missing path from an existing one", async () => {
    const missing = join(root, "missing");

    expect(await hashFileOrNull(missing)).toBeNull();
    expect(await hashFileOrNull(file)).toMatch(/^[0-9a-f]{64}$/u);
    expect(await pathExists(missing)).toBe(false);
    expect(await pathExists(file)).toBe(true);
    expect(await lstatNoFollow(missing, "file", unsafe)).toBeNull();
    expect((await lstatNoFollow(file, "file", unsafe))?.size).toBe(7);
  });

  // A path below a regular file fails with ENOTDIR, which is not "missing".
  it.each([
    ["hashFileOrNull", hashFileOrNull],
    ["pathExists", pathExists],
    ["lstatNoFollow", (path: string) => lstatNoFollow(path, "file", unsafe)],
    [
      "assertRegularFileOrMissing",
      (path: string) => assertRegularFileOrMissing(path, "events"),
    ],
  ] as const)("%s reports every other failure", async (_, read) => {
    await expect(read(join(file, "below"))).rejects.toMatchObject({
      code: "ENOTDIR",
    });
  });

  it("answers no for a directory check that fails", async () => {
    expect(await isDirectory(join(file, "below"))).toBe(false);
    expect(await isDirectory(root)).toBe(true);
  });
});
