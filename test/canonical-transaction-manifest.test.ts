import { describe, expect, it } from "vitest";

import { canonicalizeJson } from "../src/canonical.js";
import { transactionStagedPath } from "../src/canonical-path-validation.js";
import {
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
    staged_path: transactionStagedPath(TRANSACTION_ID, "files", "0001.new"),
    target_path: "knowledge/a.md",
  };
  const appendRecord = {
    line_sha256: DIGEST,
    ordinal: 1,
    record_id: "evt_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    staged_path: transactionStagedPath(TRANSACTION_ID, "appends", "0001.jsonl"),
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
      "an append to a written file",
      {
        append_records: [appendRecord],
        file_writes: [{ ...fileWrite, target_path: "events/a.jsonl" }],
        preconditions: [{ ...precondition, path: "events/a.jsonl" }],
      },
      "",
    ],
    ["another transaction's ID", { transaction_id: "txn_other" }, ""],
  ])("rejects %s", (_, change, message) => {
    expect(() =>
      parseManifest(TRANSACTION_ID, bytes({ ...manifest, ...change })),
    ).toThrow(message);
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
