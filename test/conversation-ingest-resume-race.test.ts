import { appendFile, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  claudeAssistantLine,
  claudeProjectDirectory,
  claudeUserLine,
} from "../scripts/generate-conversation-fixtures.mjs";
import {
  createIngestFixture,
  type IngestFixture,
} from "./support/conversation-ingest-fixture.js";

/** Runs once, just before the ingest reads a log's head for the next time. */
const hooks: { beforeHead?: (() => Promise<void>) | undefined } = {};

vi.mock("../src/conversation-source.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/conversation-source.js")>();
  return {
    ...actual,
    readHead: async (...args: Parameters<typeof actual.readHead>) => {
      const hook = hooks.beforeHead;
      hooks.beforeHead = undefined;
      await hook?.();
      return actual.readHead(...args);
    },
  };
});

const fixtures: IngestFixture[] = [];

afterEach(async () => {
  hooks.beforeHead = undefined;
  for (const created of fixtures.splice(0)) {
    await rm(created.root, { force: true, recursive: true });
  }
});

const T0 = Date.parse("2026-11-01T00:00:00.000Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
let sequence = 0;
const id = () => {
  sequence += 1;
  return `00000000-0000-4000-b000-${String(sequence).padStart(12, "0")}`;
};

function exchange(
  cwd: string,
  sessionId: string,
  minute: number,
  text: string,
): string {
  return [
    claudeAssistantLine({
      cwd,
      sessionId,
      text: "I updated the parser.",
      timestamp: at(minute),
      uuid: id(),
    }),
    claudeUserLine({
      cwd,
      sessionId,
      text,
      timestamp: at(minute + 1),
      uuid: id(),
    }),
  ]
    .map((line) => `${line}\n`)
    .join("");
}

describe("ingest-conversations resume", () => {
  it("starts over when a log is rewritten between the resume check and the read", async () => {
    const setup = await createIngestFixture();
    fixtures.push(setup);
    await setup.writeConfig({});
    const session = id();
    const directory = join(
      setup.home,
      ".claude",
      "projects",
      claudeProjectDirectory(setup.work),
    );
    await mkdir(directory, { recursive: true });
    const path = join(directory, `${session}.jsonl`);
    await writeFile(path, exchange(setup.work, session, 0, "違う、旧い発言"));
    await setup.service().ingest();
    // Grown since: the next run resumes at the checkpoint.
    await appendFile(path, exchange(setup.work, session, 5, "違う、追記"));
    const inode = (await stat(path)).ino;
    // Rewritten in place after the checkpoint's head was checked.
    hooks.beforeHead = () =>
      writeFile(
        path,
        [
          exchange(setup.work, session, 10, "違う、新しい発言 1"),
          exchange(setup.work, session, 20, "違う、新しい発言 2"),
          exchange(setup.work, session, 30, "違う、新しい発言 3"),
        ].join(""),
      );
    await setup.service().ingest();
    expect((await stat(path)).ino).toBe(inode);
    expect(
      (await setup.storedUtterances()).map((record) => record.text).sort(),
    ).toEqual(
      [
        "違う、旧い発言",
        "違う、新しい発言 1",
        "違う、新しい発言 2",
        "違う、新しい発言 3",
      ].sort(),
    );
  });
});
