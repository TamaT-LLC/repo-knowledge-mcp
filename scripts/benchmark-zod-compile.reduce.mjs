/* global performance, process */
// Child process for scripts/benchmark-zod-compile.mjs; see that file.
//
// Usage: node benchmark-zod-compile.reduce.mjs <prs> <mode>
// Builds a canonical history of <prs> pull requests (per PR: 1 PR,
// 1 snapshot, 5 threads, 15 comments) from the payloads the suite recorded
// (see benchmark-zod-compile.paths.mjs) and times
// reduceDomainRecords() over it, with compileWhenHot off (`runtime`) or on
// (`compiled`). Prints one JSON line.
import { readFileSync } from "node:fs";

import { reduceDomainRecords } from "../dist/domain-projection.js";
import { enableCompileWhenHot } from "../dist/zod-compile-when-hot.js";
import { PAYLOADS } from "./benchmark-zod-compile.paths.mjs";

const [prsArgument, mode] = process.argv.slice(2);
const prs = Number(prsArgument);
const MIX = [
  ["PullRequestObserved", PAYLOADS.PullRequestObservationSchema, 1],
  ["PullRequestSnapshotCompleted", PAYLOADS.PullRequestSnapshotSchema, 1],
  ["ThreadObserved", PAYLOADS.ThreadObservationSchema, 5],
  ["CommentObserved", PAYLOADS.CommentObservationSchema, 15],
];
const STEADY_RUNS = 15;

const records = [];
for (const [recordType, file, perPr] of MIX) {
  const pool = readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  for (let pr = 0; pr < prs; pr += 1) {
    for (let index = 0; index < perPr; index += 1) {
      records.push({
        payload: pool[(pr * perPr + index) % pool.length],
        record_id: `r${records.length}`,
        record_type: recordType,
        recorded_at: "2026-01-01T00:00:00.000Z",
        schema_version: 1,
        transaction_id: "t",
      });
    }
  }
}

if (mode === "compiled") enableCompileWhenHot();

let start = performance.now();
reduceDomainRecords(records);
const firstMs = performance.now() - start;
const steady = [];
for (let run = 0; run < STEADY_RUNS; run += 1) {
  start = performance.now();
  reduceDomainRecords(records);
  steady.push(performance.now() - start);
}
steady.sort((a, b) => a - b);
console.log(
  JSON.stringify({
    first_ms: firstMs,
    mode,
    prs,
    records: records.length,
    steady_median_ms: steady[Math.floor(STEADY_RUNS / 2)],
  }),
);
