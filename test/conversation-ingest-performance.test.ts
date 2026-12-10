import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { generateConversationFixtures } from "../scripts/generate-conversation-fixtures.mjs";
import {
  createIngestFixture,
  type IngestFixture,
} from "./support/conversation-ingest-fixture.js";

let setup: IngestFixture | undefined;

afterEach(async () => {
  if (setup !== undefined) {
    await rm(setup.root, { force: true, recursive: true });
  }
  setup = undefined;
});

/**
 * M4-AC-030, scaled down for CI: the target is 5,000 files, 2 GB and
 * 100,000 user lines in 60 s, and an unchanged rerun in 5 s. This run is
 * 1/20 of the files and user lines with small tool outputs, under the same
 * per-line budget with headroom for shared runners.
 */
describe("ingest performance (scaled down)", () => {
  it("reads 250 files and 5,000 user lines within budget, and an unchanged rerun quickly", async () => {
    setup = await createIngestFixture();
    const cwds = ["alpha", "beta", "gamma", "delta"].map((name) =>
      join(setup!.work, name),
    );
    for (const cwd of cwds) await mkdir(cwd);
    await setup.writeConfig({});
    const generated = await generateConversationFixtures({
      claudeFiles: 200,
      codexFiles: 50,
      cwds,
      home: setup.home,
      paddingBytes: 2_000,
      turnsPerFile: 20,
    });
    expect(generated.userLines).toBe(5_000);
    const service = setup.service();

    const firstStarted = performance.now();
    const first = await service.ingest();
    const firstMs = performance.now() - firstStarted;
    expect(first).toMatchObject({
      counts: { files_read: 252 },
      state: "completed",
    });

    const rerunStarted = performance.now();
    const rerun = await service.ingest();
    const rerunMs = performance.now() - rerunStarted;
    expect(rerun).toMatchObject({ counts: { lines_read: 0, stored: 0 } });

    // 1/20 of the targets (60 s, 5 s), with 2x headroom for shared runners.
    expect(firstMs).toBeLessThan(6_000);
    expect(rerunMs).toBeLessThan(500);
  }, 60_000);
});
