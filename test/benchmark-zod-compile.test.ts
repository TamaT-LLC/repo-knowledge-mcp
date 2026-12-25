import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("gates on the average of the two middle per-file ratios", async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), "rkm-zod-bench-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));

  const scripts = join(root, "scripts");
  await mkdir(scripts);
  for (const file of [
    "benchmark-zod-compile.mjs",
    "benchmark-zod-compile.paths.mjs",
  ]) {
    await copyFile(
      new URL(`../scripts/${file}`, import.meta.url),
      join(scripts, file),
    );
  }

  // Supply fixed measurements in place of the timed Vitest run. The real
  // benchmark still aggregates the rows, writes the report and sets its exit code.
  const rows = [2, 1.1, 1.6, 1.3].map((ratio) => ({
    name: "ExampleSchema",
    compile_ms: 1,
    inputs: 1,
    valid: { runtime_us: ratio, compiled_us: 1, inputs: 1 },
  }));
  await writeFile(
    join(root, "samples.jsonl"),
    rows.map((row) => JSON.stringify(row)).join("\n"),
  );
  const runner = join(root, "node_modules", "vitest");
  await mkdir(runner, { recursive: true });
  await writeFile(
    join(runner, "vitest.mjs"),
    [
      'import { copyFileSync } from "node:fs";',
      'import { MARKS } from "../../scripts/benchmark-zod-compile.paths.mjs";',
      'copyFileSync("samples.jsonl", MARKS);',
    ].join("\n"),
  );

  const result = spawnSync(
    process.execPath,
    [join(scripts, "benchmark-zod-compile.mjs")],
    {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, RKM_BENCH_PRS: "" },
    },
  );
  expect(result.stdout, result.stderr).not.toBe("");
  const report = JSON.parse(result.stdout);
  expect(report.schemas).toMatchObject([{ files: 4, valid: { ratio: 1.45 } }]);
  expect(report.summary.below_1_5x).toEqual(["ExampleSchema"]);
  expect(result.status).toBe(1);
});
