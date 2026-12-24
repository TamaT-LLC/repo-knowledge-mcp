import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { canonicalizeJson } from "../src/canonical.js";
import {
  canonicalJsonlLineSha256,
  parseCanonicalJsonlLine,
  serializeCanonicalJsonlRecord,
} from "../src/canonical-jsonl.js";
import { transactionStagedPath } from "../src/canonical-path-validation.js";
import {
  inspectJsonlTarget,
  parseManifest,
  validateRequest,
  type CanonicalTransactionManifest,
} from "../src/canonical-transaction-manifest.js";
import type { CanonicalTransactionRequest } from "../src/canonical-transaction-store.js";

const TRANSACTION_ID = "txn_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const DIGEST = "a".repeat(64);
const NOW = "2026-08-06T12:00:00.000Z";

describe("validateRequest", () => {
  const write = {
    content: "text",
    expectedSha256: null,
    targetPath: "knowledge/a.md",
  };
  const append = {
    record: {
      payload: {},
      record_id: "evt_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      record_type: "Example",
      recorded_at: NOW,
      schema_version: 1 as const,
      transaction_id: TRANSACTION_ID,
    },
    targetPath: "events/a.jsonl",
  };
  const request: CanonicalTransactionRequest = {
    appendRecords: [append],
    createdAt: NOW,
    fileWrites: [write],
    transactionId: TRANSACTION_ID,
  };

  it("accepts file writes and appends to different paths", () => {
    expect(() => validateRequest(request)).not.toThrow();
  });

  it.each([
    ["a bad ID", { transactionId: "nope" }, "Invalid transaction ID"],
    [
      "an ID with a prefix",
      { transactionId: `x${TRANSACTION_ID}` },
      "Invalid transaction ID",
    ],
    [
      "an ID with a suffix",
      { transactionId: `${TRANSACTION_ID}/..` },
      "Invalid transaction ID",
    ],
    [
      "a file write outside the store",
      { fileWrites: [{ ...write, targetPath: "../a.md" }] },
      "Invalid repository-relative path",
    ],
    [
      "a file write that expects a malformed hash",
      { fileWrites: [{ ...write, expectedSha256: "abc" }] },
      "Invalid SHA-256 precondition",
    ],
    [
      "an append outside the store",
      { appendRecords: [{ ...append, targetPath: "../a.jsonl" }] },
      "Invalid repository-relative path",
    ],
    ["a bad time", { createdAt: "soon" }, "createdAt must be"],
    ["no operation", { appendRecords: [], fileWrites: [] }, "at least one"],
    [
      "a JSONL file write",
      { fileWrites: [{ ...write, targetPath: "events/b.jsonl" }] },
      "must use appendRecords",
    ],
    [
      "two writes to one path",
      { fileWrites: [write, write] },
      "Duplicate file write target",
    ],
    [
      "an append outside JSONL",
      { appendRecords: [{ ...append, targetPath: "events/a.txt" }] },
      "must end in .jsonl",
    ],
    [
      "two records with one ID",
      { appendRecords: [append, append] },
      "Duplicate record ID",
    ],
    [
      "a record of another transaction",
      {
        appendRecords: [
          {
            ...append,
            record: { ...append.record, transaction_id: "txn_other" },
          },
        ],
      },
      "bound to a different transaction",
    ],
  ])("rejects %s", (_, change, message) => {
    expect(() => validateRequest({ ...request, ...change })).toThrow(message);
  });
});

describe("parseManifest", () => {
  const precondition = { expected_sha256: null, path: "knowledge/a.md" };
  const fileWrite = {
    new_sha256: DIGEST,
    ordinal: 1,
    staged_path: staged("files", "0001.new"),
    target_path: "knowledge/a.md",
  };
  const appendRecord = {
    line_sha256: DIGEST,
    ordinal: 1,
    record_id: "evt_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    staged_path: staged("appends", "0001.jsonl"),
    target_path: "events/a.jsonl",
  };
  const manifest: CanonicalTransactionManifest = {
    append_records: [appendRecord],
    created_at: NOW,
    file_writes: [fileWrite],
    preconditions: [precondition],
    schema_version: 1,
    state: "prepared",
    transaction_id: TRANSACTION_ID,
  };

  it("reads back a canonical manifest", () => {
    expect(parseManifest(TRANSACTION_ID, bytes(manifest))).toEqual(manifest);
  });

  it.each([
    [
      "a repeated precondition",
      { preconditions: [precondition, precondition] },
      "duplicate precondition path",
    ],
    [
      "a precondition without a write",
      { file_writes: [] },
      "must be one-to-one",
    ],
    [
      "two writes to one file",
      {
        file_writes: [
          fileWrite,
          {
            ...fileWrite,
            ordinal: 2,
            staged_path: staged("files", "0002.new"),
          },
        ],
      },
      "duplicate file write target",
    ],
    [
      "two appends of one record",
      {
        append_records: [
          appendRecord,
          {
            ...appendRecord,
            ordinal: 2,
            staged_path: staged("appends", "0002.jsonl"),
          },
        ],
      },
      "duplicate append record ID",
    ],
    [
      "another transaction's ID",
      { transaction_id: "txn_other" },
      "invalid manifest envelope",
    ],
  ])("rejects %s", (_, change, message) => {
    expect(() =>
      parseManifest(TRANSACTION_ID, bytes({ ...manifest, ...change })),
    ).toThrow(message);
  });

  it.each([
    ["a numeric path", { path: 1 }, "invalid precondition 1"],
    ["a numeric hash", { expected_sha256: 1 }, "invalid precondition 1"],
    ["a malformed hash", { expected_sha256: "abc" }, "Invalid SHA-256"],
    ["a path outside the store", { path: "../a.md" }, "repository-relative"],
  ])("rejects a precondition with %s", (_, change, message) => {
    const preconditions = [{ ...precondition, ...change }];

    expect(() =>
      parseManifest(TRANSACTION_ID, bytes({ ...manifest, preconditions })),
    ).toThrow(message);
  });

  const JSONL = "events/a.jsonl";
  it.each<[string, Record<string, unknown>, string]>([
    ["a wrong ordinal", { ordinal: 2 }, "invalid file write 1"],
    ["a numeric target", { target_path: 1 }, "invalid file write 1"],
    ["a path outside the store", { target_path: "../a.md" }, "relative path"],
    ["a staged path outside", { staged_path: "../a.new" }, "relative path"],
    [
      "another staged file",
      { staged_path: staged("files", "0002.new") },
      "invalid file write binding 1",
    ],
    ["a malformed hash", { new_sha256: "abc" }, "invalid file write binding 1"],
    ["a JSONL target", { target_path: JSONL }, "invalid file write binding 1"],
    [
      "a target without a precondition",
      { target_path: "knowledge/b.md" },
      "invalid file write binding 1",
    ],
  ])("rejects a file write with %s", (_, change, message) => {
    expect(() =>
      parseManifest(
        TRANSACTION_ID,
        bytes({
          ...manifest,
          file_writes: [{ ...fileWrite, ...change }],
          preconditions:
            change.target_path === JSONL
              ? [{ ...precondition, path: JSONL }]
              : [precondition],
        }),
      ),
    ).toThrow(message);
  });

  it.each([
    ["a wrong ordinal", { ordinal: 2 }, "invalid append record 1"],
    ["a numeric record ID", { record_id: 1 }, "invalid append record 1"],
    ["a path outside", { target_path: "../a.jsonl" }, "relative path"],
    ["a staged path outside", { staged_path: "../a.jsonl" }, "relative path"],
    [
      "another staged file",
      { staged_path: staged("appends", "0002.jsonl") },
      "invalid append binding 1",
    ],
    ["a malformed hash", { line_sha256: "abc" }, "invalid append binding 1"],
    ["an empty record ID", { record_id: "" }, "invalid append binding 1"],
    [
      "a target that is not JSONL",
      { target_path: "events/a.txt" },
      "invalid append binding 1",
    ],
  ])("rejects an append with %s", (_, change, message) => {
    const append_records = [{ ...appendRecord, ...change }];

    expect(() =>
      parseManifest(TRANSACTION_ID, bytes({ ...manifest, append_records })),
    ).toThrow(message);
  });

  it("accepts writes to two files", () => {
    const second = {
      ...fileWrite,
      ordinal: 2,
      staged_path: staged("files", "0002.new"),
      target_path: "knowledge/b.md",
    };
    const twoWrites = {
      ...manifest,
      file_writes: [fileWrite, second],
      preconditions: [
        precondition,
        { ...precondition, path: "knowledge/b.md" },
      ],
    };

    expect(
      parseManifest(TRANSACTION_ID, bytes(twoWrites)).file_writes,
    ).toHaveLength(2);
  });

  it("rejects bytes that are not in canonical form", () => {
    expect(() =>
      parseManifest(
        TRANSACTION_ID,
        Buffer.from(JSON.stringify(manifest, null, 2)),
      ),
    ).toThrow("manifest bytes are not canonical");
  });

  function bytes(value: object): Buffer {
    return Buffer.from(`${canonicalizeJson(value)}\n`);
  }
});

describe("inspectJsonlTarget", () => {
  const LOG = "events/a.jsonl";
  const line = (recordId: string) =>
    serializeCanonicalJsonlRecord({
      payload: {},
      record_id: recordId,
      record_type: "Example",
      recorded_at: NOW,
      schema_version: 1,
      transaction_id: TRANSACTION_ID,
    }).toString();
  const inspect = async (content: string) => {
    const directory = await mkdtemp(join(tmpdir(), "repo-knowledge-log-"));
    try {
      const path = join(directory, "a.jsonl");
      await writeFile(path, content);
      return await inspectJsonlTarget(LOG, path, "evt_b");
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  };

  it("finds the one line that holds the record", async () => {
    expect(await inspect(line("evt_a") + line("evt_b"))).toEqual({
      lineSha256: canonicalJsonlLineSha256(Buffer.from(line("evt_b"))),
    });
    expect(await inspect(line("evt_a"))).toBeNull();
    expect(await inspect("")).toBeNull();
  });

  it.each([
    ["an incomplete last line", line("evt_a").trimEnd(), "incomplete final"],
    ["an empty line", `${line("evt_a")}\n`, `${LOG}:2 is empty`],
    [
      "the record twice",
      line("evt_b") + line("evt_b"),
      "Record evt_b appears more than once",
    ],
  ])("rejects a log with %s", async (_, content, message) => {
    await expect(inspect(content)).rejects.toThrow(message);
  });
});

describe("parseCanonicalJsonlLine", () => {
  const record = {
    payload: {},
    record_id: "evt_a",
    record_type: "Example",
    recorded_at: NOW,
    schema_version: 1,
    transaction_id: TRANSACTION_ID,
  };

  it.each([
    ["another schema version", { schema_version: 2 }, "schema_version must"],
    ["an empty record ID", { record_id: "" }, "record_id must be a non-empty"],
    ["no payload", { payload: undefined }, "payload is required"],
  ])("rejects a line with %s", (_, change, message) => {
    expect(() =>
      parseCanonicalJsonlLine(
        "events/a.jsonl",
        3,
        JSON.stringify({ ...record, ...change }),
      ),
    ).toThrow(message);
  });
});

function staged(kind: "appends" | "files", name: string): string {
  return transactionStagedPath(TRANSACTION_ID, kind, name);
}
