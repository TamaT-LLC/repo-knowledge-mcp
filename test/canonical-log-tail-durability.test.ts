import type * as FsPromises from "node:fs/promises";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { quarantineIncompleteTail } from "../src/canonical-log-tail.js";

const steps = vi.hoisted((): string[] => []);

/** Records when each step starts and ends, so a lost await shows. */
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof FsPromises>();
  const traced = async (
    step: string,
    path: unknown,
    run: () => Promise<void>,
  ) => {
    steps.push(`${step} ${basename(String(path))}`);
    await run();
    steps.push(`${step} done`);
  };
  return {
    ...original,
    open: async (...args: Parameters<typeof original.open>) => {
      const handle = await original.open(...args);
      const sync = handle.sync.bind(handle);
      const close = handle.close.bind(handle);
      handle.sync = () => traced("sync", args[0], sync);
      handle.close = () => traced("close", args[0], close);
      return handle;
    },
    truncate: (...args: Parameters<typeof original.truncate>) =>
      traced("truncate", args[0], () => original.truncate(...args)),
  };
});

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "repo-knowledge-log-tail-"));
});

afterEach(async () => {
  await rm(directory, { force: true, recursive: true });
});

it("makes the quarantined tail durable before it shortens the log", async () => {
  const log = join(directory, "events.jsonl");
  await writeFile(log, '{"a":1}\n{"b":');
  steps.length = 0;

  await quarantineIncompleteTail("events.jsonl", log);

  expect(steps).toEqual(
    [
      "sync events.jsonl.corrupt",
      "close events.jsonl.corrupt",
      `sync ${basename(directory)}`,
      `close ${basename(directory)}`,
      "truncate events.jsonl",
      "sync events.jsonl",
      "close events.jsonl",
    ].flatMap((step) => [step, `${step.split(" ")[0]} done`]),
  );
  expect(await readFile(log, "utf8")).toBe('{"a":1}\n');
});
