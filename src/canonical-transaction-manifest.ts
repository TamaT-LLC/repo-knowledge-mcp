import {
  canonicalJsonlLineSha256,
  parseCanonicalJsonlLine,
} from "./canonical-jsonl.js";
import { LINE_FEED, readFileIfPresent } from "./canonical-log-tail.js";
import { canonicalizeJson } from "./canonical.js";
import {
  CanonicalStoreError,
  decodeUtf8,
  formatOrdinal,
  isSha256,
  transactionStagedPath,
  validateCanonicalPath,
  validateCanonicalTargetPath,
  validateSha256OrNull,
} from "./canonical-path-validation.js";
import type { CanonicalTransactionRequest } from "./canonical-transaction-store.js";
import { isRecord } from "./is-record.js";

export interface ManifestPrecondition {
  readonly expected_sha256: string | null;
  readonly path: string;
}

export interface ManifestFileWrite {
  readonly new_sha256: string;
  readonly ordinal: number;
  readonly staged_path: string;
  readonly target_path: string;
}

export interface ManifestAppendRecord {
  readonly line_sha256: string;
  readonly ordinal: number;
  readonly record_id: string;
  readonly staged_path: string;
  readonly target_path: string;
}

export interface CanonicalTransactionManifest {
  readonly append_records: readonly ManifestAppendRecord[];
  readonly created_at: string;
  readonly file_writes: readonly ManifestFileWrite[];
  readonly preconditions: readonly ManifestPrecondition[];
  readonly schema_version: 1;
  readonly state: "prepared";
  readonly transaction_id: string;
}

export interface CommittedMarker {
  readonly committed_at: string;
  readonly manifest_sha256: string;
  readonly schema_version: 1;
  readonly transaction_id: string;
}

export interface ExistingRecord {
  readonly lineSha256: string;
}

export function validateRequest(request: CanonicalTransactionRequest): void {
  validateRequestEnvelope(request);
  const fileTargets = validateFileWrites(request);
  validateAppendRecords(request, fileTargets);
}

function validateRequestEnvelope(request: CanonicalTransactionRequest): void {
  if (!/^txn_[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(request.transactionId)) {
    throw invalidTransaction(
      request,
      `Invalid transaction ID: ${request.transactionId}`,
    );
  }
  if (
    typeof request.createdAt !== "string" ||
    request.createdAt.length === 0 ||
    Number.isNaN(Date.parse(request.createdAt))
  ) {
    throw invalidTransaction(request, "createdAt must be a valid timestamp");
  }
  if (request.fileWrites.length === 0 && request.appendRecords.length === 0) {
    throw invalidTransaction(
      request,
      "A canonical transaction must contain at least one operation",
    );
  }
}

/** Validates the file writes and returns the paths they replace. */
function validateFileWrites(
  request: CanonicalTransactionRequest,
): ReadonlySet<string> {
  const fileTargets = new Set<string>();
  for (const { expectedSha256, targetPath } of request.fileWrites) {
    validateCanonicalTargetPath(targetPath);
    if (targetPath.endsWith(".jsonl")) {
      throw invalidTransaction(
        request,
        `Canonical JSONL must use appendRecords: ${targetPath}`,
      );
    }
    validateSha256OrNull(expectedSha256, request.transactionId);
    if (fileTargets.has(targetPath)) {
      throw invalidTransaction(
        request,
        `Duplicate file write target: ${targetPath}`,
      );
    }
    fileTargets.add(targetPath);
  }
  return fileTargets;
}

function validateAppendRecords(
  request: CanonicalTransactionRequest,
  fileTargets: ReadonlySet<string>,
): void {
  const recordIds = new Set<string>();
  for (const { record, targetPath } of request.appendRecords) {
    validateCanonicalTargetPath(targetPath);
    if (record.transaction_id !== request.transactionId) {
      throw invalidTransaction(
        request,
        `Record ${record.record_id} is bound to a different transaction`,
      );
    }
    if (!targetPath.endsWith(".jsonl")) {
      throw invalidTransaction(
        request,
        `Append target must end in .jsonl: ${targetPath}`,
      );
    }
    if (fileTargets.has(targetPath)) {
      throw invalidTransaction(
        request,
        `A path cannot be both a file write and append target: ${targetPath}`,
      );
    }
    if (recordIds.has(record.record_id)) {
      throw invalidTransaction(
        request,
        `Duplicate record ID: ${record.record_id}`,
      );
    }
    recordIds.add(record.record_id);
  }
}

function invalidTransaction(
  request: CanonicalTransactionRequest,
  message: string,
): CanonicalStoreError {
  return new CanonicalStoreError(
    "INVALID_TRANSACTION",
    message,
    request.transactionId,
  );
}

export function parseManifest(
  directoryTransactionId: string,
  bytes: Buffer,
): CanonicalTransactionManifest {
  const envelope = parseManifestEnvelope(directoryTransactionId, bytes);
  const preconditions = envelope.preconditions.map((item, index) =>
    parsePrecondition(directoryTransactionId, item, index + 1),
  );
  const preconditionPaths = new Set(preconditions.map((item) => item.path));
  if (preconditionPaths.size !== preconditions.length) {
    throw invalidManifest(
      directoryTransactionId,
      "duplicate precondition path",
    );
  }
  const fileWrites = envelope.fileWrites.map((item, index) =>
    parseFileWrite(directoryTransactionId, item, index + 1, preconditionPaths),
  );
  const fileTargets = new Set(fileWrites.map((item) => item.target_path));
  if (fileTargets.size !== fileWrites.length) {
    throw invalidManifest(
      directoryTransactionId,
      "duplicate file write target",
    );
  }
  if (fileWrites.length !== preconditions.length) {
    throw invalidManifest(
      directoryTransactionId,
      "file writes and preconditions must be one-to-one",
    );
  }
  const appendRecords = envelope.appendRecords.map((item, index) =>
    parseAppendRecord(directoryTransactionId, item, index + 1),
  );
  if (
    new Set(appendRecords.map((item) => item.record_id)).size !==
    appendRecords.length
  ) {
    throw invalidManifest(directoryTransactionId, "duplicate append record ID");
  }
  if (appendRecords.some((item) => fileTargets.has(item.target_path))) {
    throw invalidManifest(
      directoryTransactionId,
      "a path cannot be both a file write and append target",
    );
  }

  const manifest: CanonicalTransactionManifest = {
    append_records: appendRecords,
    created_at: envelope.createdAt,
    file_writes: fileWrites,
    preconditions,
    schema_version: 1,
    state: "prepared",
    transaction_id: directoryTransactionId,
  };
  const canonicalBytes = Buffer.from(`${canonicalizeJson(manifest)}\n`, "utf8");
  if (!bytes.equals(canonicalBytes)) {
    throw invalidManifest(
      directoryTransactionId,
      "manifest bytes are not canonical",
    );
  }
  return manifest;
}

/** A manifest whose own fields are valid but whose items are not yet read. */
interface ManifestEnvelope {
  readonly appendRecords: readonly unknown[];
  readonly createdAt: string;
  readonly fileWrites: readonly unknown[];
  readonly preconditions: readonly unknown[];
}

function parseManifestEnvelope(
  directoryTransactionId: string,
  bytes: Buffer,
): ManifestEnvelope {
  let value: unknown;
  try {
    value = JSON.parse(decodeUtf8("manifest.json", bytes)) as unknown;
  } catch (error) {
    throw new CanonicalStoreError(
      "UNRECOVERABLE_TRANSACTION",
      `Manifest for ${directoryTransactionId} is not valid JSON`,
      directoryTransactionId,
      { cause: error },
    );
  }
  if (!isRecord(value)) {
    throw invalidManifest(directoryTransactionId, "manifest must be an object");
  }
  if (
    value.schema_version !== 1 ||
    value.state !== "prepared" ||
    value.transaction_id !== directoryTransactionId ||
    typeof value.created_at !== "string" ||
    !Array.isArray(value.preconditions) ||
    !Array.isArray(value.file_writes) ||
    !Array.isArray(value.append_records)
  ) {
    throw invalidManifest(directoryTransactionId, "invalid manifest envelope");
  }
  return {
    appendRecords: value.append_records,
    createdAt: value.created_at,
    fileWrites: value.file_writes,
    preconditions: value.preconditions,
  };
}

function parsePrecondition(
  directoryTransactionId: string,
  item: unknown,
  ordinal: number,
): ManifestPrecondition {
  if (
    !isRecord(item) ||
    typeof item.path !== "string" ||
    !(item.expected_sha256 === null || typeof item.expected_sha256 === "string")
  ) {
    throw invalidManifest(
      directoryTransactionId,
      `invalid precondition ${ordinal}`,
    );
  }
  validateCanonicalTargetPath(item.path);
  validateSha256OrNull(item.expected_sha256, directoryTransactionId);
  return {
    expected_sha256: item.expected_sha256,
    path: item.path,
  };
}

function parseFileWrite(
  directoryTransactionId: string,
  item: unknown,
  ordinal: number,
  preconditionPaths: ReadonlySet<string>,
): ManifestFileWrite {
  if (
    !isRecord(item) ||
    typeof item.target_path !== "string" ||
    typeof item.staged_path !== "string" ||
    typeof item.new_sha256 !== "string" ||
    item.ordinal !== ordinal
  ) {
    throw invalidManifest(
      directoryTransactionId,
      `invalid file write ${ordinal}`,
    );
  }
  validateCanonicalTargetPath(item.target_path);
  validateCanonicalPath(item.staged_path);
  if (
    item.staged_path !==
      transactionStagedPath(
        directoryTransactionId,
        "files",
        `${formatOrdinal(ordinal)}.new`,
      ) ||
    !isSha256(item.new_sha256) ||
    item.target_path.endsWith(".jsonl") ||
    !preconditionPaths.has(item.target_path)
  ) {
    throw invalidManifest(
      directoryTransactionId,
      `invalid file write binding ${ordinal}`,
    );
  }
  return {
    new_sha256: item.new_sha256,
    ordinal,
    staged_path: item.staged_path,
    target_path: item.target_path,
  };
}

function parseAppendRecord(
  directoryTransactionId: string,
  item: unknown,
  ordinal: number,
): ManifestAppendRecord {
  if (
    !isRecord(item) ||
    typeof item.target_path !== "string" ||
    typeof item.staged_path !== "string" ||
    typeof item.record_id !== "string" ||
    typeof item.line_sha256 !== "string" ||
    item.ordinal !== ordinal
  ) {
    throw invalidManifest(
      directoryTransactionId,
      `invalid append record ${ordinal}`,
    );
  }
  validateCanonicalTargetPath(item.target_path);
  validateCanonicalPath(item.staged_path);
  if (
    item.staged_path !==
      transactionStagedPath(
        directoryTransactionId,
        "appends",
        `${formatOrdinal(ordinal)}.jsonl`,
      ) ||
    !item.target_path.endsWith(".jsonl") ||
    !isSha256(item.line_sha256) ||
    item.record_id.length === 0
  ) {
    throw invalidManifest(
      directoryTransactionId,
      `invalid append binding ${ordinal}`,
    );
  }
  return {
    line_sha256: item.line_sha256,
    ordinal,
    record_id: item.record_id,
    staged_path: item.staged_path,
    target_path: item.target_path,
  };
}

export function parseCommittedMarker(
  transactionId: string,
  bytes: Buffer,
): CommittedMarker {
  let value: unknown;
  try {
    value = JSON.parse(decodeUtf8("COMMITTED", bytes)) as unknown;
  } catch (error) {
    throw new CanonicalStoreError(
      "UNRECOVERABLE_TRANSACTION",
      `COMMITTED marker for ${transactionId} is invalid JSON`,
      transactionId,
      { cause: error },
    );
  }
  if (
    !isRecord(value) ||
    value.schema_version !== 1 ||
    value.transaction_id !== transactionId ||
    typeof value.manifest_sha256 !== "string" ||
    typeof value.committed_at !== "string"
  ) {
    throw new CanonicalStoreError(
      "UNRECOVERABLE_TRANSACTION",
      `COMMITTED marker for ${transactionId} is invalid`,
      transactionId,
    );
  }
  // Unknown fields are kept, so the byte comparison below covers them too.
  const marker: CommittedMarker = {
    ...value,
    committed_at: value.committed_at,
    manifest_sha256: value.manifest_sha256,
    schema_version: 1,
    transaction_id: transactionId,
  };
  const canonicalBytes = Buffer.from(`${canonicalizeJson(marker)}\n`, "utf8");
  if (!bytes.equals(canonicalBytes)) {
    throw new CanonicalStoreError(
      "UNRECOVERABLE_TRANSACTION",
      `COMMITTED marker for ${transactionId} is not canonical`,
      transactionId,
    );
  }
  return marker;
}

/** Finds a record in one canonical log without changing the file. */
export async function inspectJsonlTarget(
  displayPath: string,
  absolutePath: string,
  recordId: string,
): Promise<ExistingRecord | null> {
  const bytes = await readFileIfPresent(absolutePath);
  if (bytes === null || bytes.length === 0) return null;
  if (bytes.at(-1) !== LINE_FEED) {
    throw new CanonicalStoreError(
      "CANONICAL_LOG_CORRUPT",
      `${displayPath} has an incomplete final line`,
    );
  }
  return findRecordInLines(displayPath, bytes, recordId);
}

function findRecordInLines(
  displayPath: string,
  bytes: Buffer,
  recordId: string,
): ExistingRecord | null {
  let start = 0;
  let lineNumber = 1;
  let found: ExistingRecord | null = null;
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] !== LINE_FEED) continue;
    const lineBytes = bytes.subarray(start, index);
    if (lineBytes.length === 0) {
      throw new CanonicalStoreError(
        "CANONICAL_LOG_CORRUPT",
        `${displayPath}:${lineNumber} is empty`,
      );
    }
    const record = parseCanonicalJsonlLine(
      displayPath,
      lineNumber,
      decodeUtf8(displayPath, lineBytes),
    );
    if (record.record_id === recordId) {
      if (found !== null) {
        throw new CanonicalStoreError(
          "RECORD_ID_CONFLICT",
          `Record ${recordId} appears more than once in ${displayPath}`,
        );
      }
      found = {
        lineSha256: canonicalJsonlLineSha256(bytes.subarray(start, index + 1)),
      };
    }
    lineNumber += 1;
    start = index + 1;
  }
  return found;
}

function invalidManifest(
  transactionId: string,
  reason: string,
): CanonicalStoreError {
  return new CanonicalStoreError(
    "UNRECOVERABLE_TRANSACTION",
    `Invalid manifest for ${transactionId}: ${reason}`,
    transactionId,
  );
}
