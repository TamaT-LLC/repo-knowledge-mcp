/* global process */
// Benchmark for compileWhenHot (src/zod-compile-when-hot.ts): what compiling
// each marked schema costs and saves, and whether the marks and the threshold
// still hold.
//
// Run locally after `npm run build`: node scripts/benchmark-zod-compile.mjs
// To judge a new candidate, mark it with compileWhenHot, run this, and keep the
// mark only if the schema is at least 1.5× faster compiled.
//
// Stage 1 runs the test suite (the suites `npm run test:compiled` runs, one
// file at a time) with benchmark-zod-compile.setup.mjs. That setup names every
// mark by where it is defined, records the inputs the suite passes it, and
// after each file measures each mark on those inputs:
//   - runtime_us / compiled_us: mean time per safeParse, on valid inputs and on
//     invalid ones separately. A compiled invalid input runs the compiled check
//     and then the runtime parser, so it is slower; valid inputs decide.
//   - compile_ms: median time of three z.compile() calls in a warm process.
// A mark gets one row per test file that loads it (inputs: 0 when that file
// never validated it), each with that file's inputs; the report takes the median over files, of the times and of each
// file's ratio. The inputs are whatever the tests pass, so the figures are a
// guide, not a production profile.
//
// Stage 2 times reduceDomainRecords() (the projection rebuild's parse step)
// from dist/, with compileWhenHot off and on, over histories of
// RKM_BENCH_PRS pull requests (default "200,1000") built from the recorded
// observation payloads.
//
// Figures for small schemas move between runs; for a mark near 1.5×, run this
// twice and keep the mark only if both runs clear it.
//
// Output: one JSON object. In `summary`:
//   - below_1_5x: marks whose valid inputs are less than 1.5× faster compiled,
//     or that saw no valid input.
//   - no_inputs: marks the suite never validated, which this cannot measure.
//   - unknown: how many rows (one per mark per test file) could not be named
//     by their definition; they appear as "unknown" in `schemas`.
//   - above_threshold: marks that need more than THRESHOLD_USES uses to pay
//     for the compile. A loss of one compile each, so this is a report, not a
//     failure.
//   - slower_when_invalid: marks whose invalid inputs are slower compiled. A
//     report too: it matters only where most inputs are invalid.
// The process exits with 1 when below_1_5x, no_inputs or unknown is not
// empty, so a run can gate a change to the marks. os.loadavg() is recorded
// before and after, as in benchmark-global-rules.mjs. Intermediate files go
// to node_modules/.cache/benchmark-zod-compile/ (benchmark-zod-compile.paths.mjs)
// and are removed at the end; run one benchmark at a time per checkout.
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm } from "node:fs/promises";
import { cpus, loadavg, release } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { MARKS, WORK } from "./benchmark-zod-compile.paths.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const THRESHOLD_USES = 500;
const MIN_RATIO = 1.5;
const prsList = (process.env.RKM_BENCH_PRS ?? "200,1000")
  .split(",")
  .map(Number)
  .filter((value) => Number.isSafeInteger(value) && value > 0);

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) {
    return (sorted[middle - 1] + sorted[middle]) / 2;
  }
  return sorted[middle];
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
}

const round = (value, digits = 2) =>
  value === null ? null : Number(value.toFixed(digits));

const roundTiming = (timing) =>
  timing === null
    ? null
    : {
        compiled_us: round(timing.compiled_us, 3),
        inputs: timing.inputs,
        ratio: round(timing.ratio),
        runtime_us: round(timing.runtime_us, 3),
      };

const loadBefore = loadavg();
await rm(WORK, { force: true, recursive: true });
await mkdir(WORK, { recursive: true });
try {
  execFileSync(
    process.execPath,
    [
      join(ROOT, "node_modules", "vitest", "vitest.mjs"),
      "run",
      "--config",
      "scripts/benchmark-zod-compile.vitest.config.mjs",
    ],
    {
      cwd: ROOT,
      stdio: ["ignore", "ignore", "inherit"],
    },
  );

  const byName = new Map();
  let unknownMarks = 0;
  for (const line of (await readFile(MARKS, "utf8")).split("\n")) {
    if (line === "") continue;
    const row = JSON.parse(line);
    if (row.name === "unknown") unknownMarks += 1;
    const rows = byName.get(row.name) ?? [];
    rows.push(row);
    byName.set(row.name, rows);
  }

  const timing = (rows, key) => {
    const measured = rows.map((row) => row[key]).filter(Boolean);
    if (measured.length === 0) return null;
    // Unrounded, so the summary compares the real ratio with MIN_RATIO; the
    // output rounds it.
    return {
      compiled_us: median(measured.map((row) => row.compiled_us)),
      inputs: measured.reduce((sum, row) => sum + row.inputs, 0),
      // Inputs differ between files, so the ratio is taken within each file.
      ratio: median(measured.map((row) => row.runtime_us / row.compiled_us)),
      runtime_us: median(measured.map((row) => row.runtime_us)),
    };
  };

  const schemas = [];
  const noInputs = [];
  for (const [name, rows] of byName) {
    const used = rows.filter((row) => row.inputs > 0);
    if (used.length === 0) {
      noInputs.push(name);
      continue;
    }
    const compileMs = median(used.map((row) => row.compile_ms));
    const valid = timing(used, "valid");
    const saveUs =
      valid === null
        ? null
        : median(
            used
              .filter((row) => row.valid)
              .map((row) => row.valid.runtime_us - row.valid.compiled_us),
          );
    schemas.push({
      break_even_uses:
        saveUs !== null && saveUs > 0
          ? Math.round((compileMs * 1000) / saveUs)
          : null,
      compile_ms: round(compileMs, 3),
      files: used.length,
      invalid: timing(used, "invalid"),
      name,
      valid,
    });
  }
  schemas.sort((a, b) => (b.valid?.ratio ?? 0) - (a.valid?.ratio ?? 0));
  const breakEvens = schemas
    .map((schema) => schema.break_even_uses)
    .filter((value) => value !== null);

  const reduce = prsList.flatMap((prs) =>
    ["runtime", "compiled"].map((mode) =>
      JSON.parse(
        execFileSync(
          process.execPath,
          [
            join(ROOT, "scripts", "benchmark-zod-compile.reduce.mjs"),
            String(prs),
            mode,
          ],
          { cwd: ROOT, encoding: "utf8" },
        ),
      ),
    ),
  );

  const summary = {
    above_threshold: schemas
      .filter((schema) => (schema.break_even_uses ?? 0) > THRESHOLD_USES)
      .map((schema) => schema.name),
    below_1_5x: schemas
      .filter((schema) => (schema.valid?.ratio ?? 0) < MIN_RATIO)
      .map((schema) => schema.name),
    break_even_median_uses: breakEvens.length === 0 ? null : median(breakEvens),
    break_even_p75_uses:
      breakEvens.length === 0 ? null : percentile(breakEvens, 0.75),
    marks: byName.size,
    measured: schemas.length,
    no_inputs: noInputs.sort(),
    slower_when_invalid: schemas
      .filter((schema) => schema.invalid !== null && schema.invalid.ratio < 1)
      .map((schema) => schema.name),
    threshold_uses: THRESHOLD_USES,
    unknown: unknownMarks,
  };

  console.log(
    JSON.stringify(
      {
        environment: {
          cpu: cpus()[0]?.model ?? "unknown",
          loadavg_after: loadavg(),
          loadavg_before: loadBefore,
          node: process.version,
          os_release: release(),
        },
        reduce_domain_records: reduce.map((row) => ({
          ...row,
          first_ms: round(row.first_ms),
          steady_median_ms: round(row.steady_median_ms),
        })),
        schemas: schemas.map((schema) => ({
          ...schema,
          invalid: roundTiming(schema.invalid),
          valid: roundTiming(schema.valid),
        })),
        summary,
      },
      null,
      2,
    ),
  );
  if (
    summary.below_1_5x.length > 0 ||
    summary.no_inputs.length > 0 ||
    summary.unknown > 0
  ) {
    process.exitCode = 1;
  }
} finally {
  await rm(WORK, { force: true, recursive: true });
}
