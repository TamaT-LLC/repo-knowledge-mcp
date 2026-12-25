import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { inspectGlobalCanonicalState } from "../src/doctor/checks-global.js";
import { DoctorReportBuilder } from "../src/doctor/report-builder.js";
import { RepoKnowledgeDoctor } from "../src/doctor-service.js";
import { GlobalStore } from "../src/global-store.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "rk-doctor-global-"));
});

afterEach(async () => {
  await rm(root, { force: true, recursive: true });
});

async function inspect() {
  const report = new DoctorReportBuilder();
  await inspectGlobalCanonicalState(report, root);
  return report.build().checks;
}

describe("global.canonical", () => {
  it("is left out while there is no global store", async () => {
    expect(await inspect()).toEqual([]);
  });

  it("is part of every doctor run", async () => {
    await new GlobalStore(root).initialize();
    const report = await new RepoKnowledgeDoctor({
      environment: {},
      ghRunner: { run: () => Promise.reject(new Error("offline")) },
      storageRoot: root,
    }).run();
    expect(report.checks).toContainEqual(
      expect.objectContaining({ id: "global.canonical", status: "pass" }),
    );
  });

  it.each([
    [
      "a damaged event file",
      "events/broken.jsonl",
      "{half a line",
      "events/broken.jsonl",
    ],
    [
      "an unfinished transaction",
      "transactions/tx_1/manifest.json",
      "{}",
      "transactions/tx_1",
    ],
  ])("names %s", async (_, file, content, reported) => {
    const global = new GlobalStore(root);
    await global.initialize();
    expect(await inspect()).toMatchObject([{ status: "pass" }]);

    const path = join(global.reference.absolutePath, file);
    await mkdir(dirname(path), { mode: 0o700, recursive: true });
    await writeFile(path, content, { mode: 0o600 });
    expect(await inspect()).toMatchObject([
      {
        id: "global.canonical",
        path: join(global.reference.absolutePath, reported),
        remedy: expect.stringContaining("reindex --global"),
        status: "fail",
      },
    ]);
  });
});
