import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  unlink,
} from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { canonicalizeJson, compareCodeUnits } from "./canonical.js";
import { findCanonicalJsonlPaths } from "./canonical-files.js";
import {
  type CanonicalJsonlRecord,
  canonicalJsonlLineSha256,
  parseCanonicalJsonlLine,
  serializeCanonicalJsonlRecord,
} from "./canonical-jsonl.js";
import {
  CanonicalStoreError,
  decodeUtf8,
  dirnameOf,
  formatOrdinal,
  transactionStagedPath,
  validateCanonicalPath,
  validateKnowledgePath,
} from "./canonical-path-validation.js";
import { quarantineIncompleteTail } from "./canonical-log-tail.js";
import {
  type CanonicalTransactionManifest,
  type CommittedMarker,
  type ExistingRecord,
  inspectJsonlTarget,
  type ManifestAppendRecord,
  type ManifestFileWrite,
  type ManifestPrecondition,
  parseCommittedMarker,
  parseManifest,
  validateRequest,
} from "./canonical-transaction-manifest.js";
import {
  appendDurable,
  fsyncDirectory,
  hashFileOrNull,
  pathExists,
  writeDurable,
} from "./durable-fs.js";
import {
  applyKnowledgeDocumentPatch,
  computeByteSha256,
  type KnowledgeDocument,
  type KnowledgeDocumentPatch,
  parseKnowledgeDocument,
} from "./knowledge-document.js";
import type {
  ExhaustiveKnowledgeSearchRequest,
  KnowledgeSearchRequest,
  KnowledgeSearchResult,
} from "./knowledge-search.js";
import { withPosixFileLock } from "./posix-file-lock.js";
import {
  type CanonicalKnowledgeReadView,
  type CanonicalKnowledgeSearchView,
  type CanonicalProjectionSnapshot,
  SqliteCanonicalProjection,
} from "./sqlite-projection.js";

export type { CanonicalStoreErrorCode } from "./canonical-path-validation.js";
export { CanonicalStoreError };

export type CanonicalCommitPoint =
  | "after_staged_payloads"
  | "after_manifest_temp"
  | "after_prepared"
  | "after_file_write"
  | "before_append_write"
  | "after_append_write"
  | "after_committed_marker_temp"
  | "after_committed"
  | "after_projection";

export interface CanonicalFaultContext {
  readonly lineBytes?: Uint8Array;
  readonly repositoryRoot: string;
  readonly targetPath?: string;
  readonly transactionId: string;
}

export type CanonicalFaultInjector = (
  point: CanonicalCommitPoint,
  context: CanonicalFaultContext,
) => Promise<void> | void;

export interface CanonicalFileWriteRequest {
  readonly content: Uint8Array | string;
  readonly expectedSha256: string | null;
  readonly targetPath: string;
}

export interface CanonicalAppendRecordRequest {
  readonly record: CanonicalJsonlRecord;
  readonly targetPath: string;
}

export interface CanonicalTransactionRequest {
  readonly appendRecords: readonly CanonicalAppendRecordRequest[];
  readonly createdAt: string;
  readonly fileWrites: readonly CanonicalFileWriteRequest[];
  readonly transactionId: string;
}

export interface CanonicalLockedMutation<T> {
  readonly transaction: CanonicalTransactionRequest | null;
  readonly value: T;
}

export type CanonicalLockedMutationPlanner<T> = (
  snapshot: CanonicalProjectionSnapshot,
) => CanonicalLockedMutation<T>;

export type CanonicalLockedSearchMutationPlanner<T, P = undefined> = (
  view: CanonicalKnowledgeSearchView,
  preloaded: P,
) => CanonicalLockedMutation<T>;

export interface KnowledgeUpdateRequest {
  readonly expectedEtag: string;
  readonly expectedRevision: number;
  readonly patch: KnowledgeDocumentPatch;
  readonly targetPath: string;
  readonly transactionId: string;
}

interface ExistingRecordLocation extends ExistingRecord {
  readonly targetPath: string;
}

export class KnowledgeConflictError extends Error {
  readonly code = "KNOWLEDGE_CONFLICT";

  constructor(readonly current: KnowledgeDocument) {
    super(`Knowledge document ${current.path} changed since it was read`);
    this.name = "KnowledgeConflictError";
  }
}

export interface CanonicalTransactionStoreOptions {
  readonly global?: boolean;
  readonly faultInjector?: CanonicalFaultInjector;
  readonly lockTimeoutMs?: number;
}

/**
 * POSIX local-filesystem canonical writer with a recoverable transaction
 * journal and a derived SQLite projection.
 */
export class CanonicalTransactionStore {
  readonly repositoryRoot: string;

  private readonly faultInjector: CanonicalFaultInjector | undefined;
  private readonly lockTimeoutMs: number;
  private readonly projection: SqliteCanonicalProjection;

  constructor(
    repositoryRoot: string,
    options: CanonicalTransactionStoreOptions = {},
  ) {
    if (process.platform !== "darwin" && process.platform !== "linux") {
      throw new CanonicalStoreError(
        "UNSUPPORTED_PLATFORM",
        `M1 canonical storage supports macOS and Linux, not ${process.platform}`,
      );
    }
    this.repositoryRoot = resolve(repositoryRoot);
    this.faultInjector = options.faultInjector;
    this.lockTimeoutMs = options.lockTimeoutMs ?? 5_000;
    this.projection = new SqliteCanonicalProjection(
      this.repositoryRoot,
      options.global,
    );
  }

  async commit(request: CanonicalTransactionRequest): Promise<void> {
    await this.withRepoLock(async () => {
      await this.recoverLocked();
      await this.projection.ensureCurrent();
      await this.commitLocked(request);
    });
  }

  /**
   * Completes interrupted transactions' canonical files under the
   * repository lock, then runs `read` under the same lock. The projection
   * is neither rebuilt nor refreshed (the next full recovery does that), so
   * a reader of one events file does not parse every knowledge document.
   */
  async readRecovered<T>(read: () => Promise<T>): Promise<T> {
    return this.withRepoLock(async () => {
      await this.recoverLocked({ projection: false });
      return read();
    });
  }

  /**
   * Reads the current projection and conditionally commits one transaction
   * under the same repository lock. Planners must remain short and must not
   * perform provider, network, or other unbounded work.
   */
  async runLockedMutation<T>(
    planner: CanonicalLockedMutationPlanner<T>,
  ): Promise<T> {
    return this.withRepoLock(async () => {
      await this.recoverLocked();
      const snapshot = await this.projection.ensureCurrent();
      const planned: unknown = planner(snapshot);
      if (isPromiseLike(planned)) {
        void Promise.resolve(planned).catch(() => undefined);
        throw new CanonicalStoreError(
          "INVALID_TRANSACTION",
          "Locked mutation planners must be synchronous",
        );
      }
      const mutation = planned as CanonicalLockedMutation<T>;
      if (mutation.transaction !== null) {
        await this.commitLocked(mutation.transaction);
      }
      return mutation.value;
    });
  }

  /**
   * Runs exhaustive FTS searches and a conditional canonical commit under one
   * repository lock. This is the finalize-time counterpart to
   * readKnowledgeSearchView: the match set cannot change between search and
   * commit. Planners must remain synchronous and bounded. `preload` reads
   * other state under the same lock, before planning; it must not take
   * another lock that a holder of this one may wait for.
   */
  async runLockedKnowledgeSearchMutation<T, P = undefined>(
    searchRequests: readonly ExhaustiveKnowledgeSearchRequest[],
    planner: CanonicalLockedSearchMutationPlanner<T, P>,
    preload?: () => Promise<P>,
  ): Promise<T> {
    return this.withRepoLock(async () => {
      await this.recoverLocked();
      const preloaded = (await preload?.()) as P;
      const view =
        await this.projection.readKnowledgeSearchView(searchRequests);
      const planned: unknown = planner(view, preloaded);
      if (isPromiseLike(planned)) {
        void Promise.resolve(planned).catch(() => undefined);
        throw new CanonicalStoreError(
          "INVALID_TRANSACTION",
          "Locked search mutation planners must be synchronous",
        );
      }
      const mutation = planned as CanonicalLockedMutation<T>;
      if (mutation.transaction !== null) {
        await this.commitLocked(mutation.transaction);
      }
      return mutation.value;
    });
  }

  async recover(): Promise<void> {
    await this.withRepoLock(async () => this.recoverLocked());
  }

  async readSnapshot(): Promise<CanonicalProjectionSnapshot> {
    return this.withRepoLock(async () => {
      await this.recoverLocked();
      return this.projection.ensureCurrent();
    });
  }

  async reindex(): Promise<CanonicalProjectionSnapshot> {
    return this.withRepoLock(async () => {
      await this.recoverLocked();
      return this.projection.rebuild();
    });
  }

  async searchKnowledge(
    request: KnowledgeSearchRequest,
  ): Promise<KnowledgeSearchResult> {
    return this.withRepoLock(async () => {
      await this.recoverLocked();
      return this.projection.searchKnowledge(request);
    });
  }

  async readGlobalRules(task?: string) {
    return this.withRepoLock(async () => {
      await this.recoverLocked();
      return this.projection.readGlobalRules(task);
    });
  }

  async readKnowledgeView(
    searchRequest?: ExhaustiveKnowledgeSearchRequest,
  ): Promise<CanonicalKnowledgeReadView> {
    return this.withRepoLock(async () => {
      await this.recoverLocked();
      return this.projection.readKnowledgeView(searchRequest);
    });
  }

  async readKnowledgeSearchView(
    searchRequests: readonly ExhaustiveKnowledgeSearchRequest[],
  ): Promise<CanonicalKnowledgeSearchView> {
    return this.withRepoLock(async () => {
      await this.recoverLocked();
      return this.projection.readKnowledgeSearchView(searchRequests);
    });
  }

  async readKnowledge(targetPath: string): Promise<KnowledgeDocument> {
    validateKnowledgePath(targetPath);
    return this.withRepoLock(async () => {
      await this.recoverLocked();
      await this.projection.ensureCurrent();
      const absolutePath = await this.resolveCanonicalPath(targetPath);
      const bytes = await readFile(absolutePath);
      return parseKnowledgeDocument(targetPath, bytes);
    });
  }

  async updateKnowledge(
    request: KnowledgeUpdateRequest,
  ): Promise<KnowledgeDocument> {
    validateKnowledgePath(request.targetPath);
    return this.withRepoLock(async () => {
      await this.recoverLocked();
      await this.projection.ensureCurrent();
      const absolutePath = await this.resolveCanonicalPath(request.targetPath);
      const current = parseKnowledgeDocument(
        request.targetPath,
        await readFile(absolutePath),
      );
      if (
        current.revision !== request.expectedRevision ||
        current.etag !== request.expectedEtag
      ) {
        throw new KnowledgeConflictError(current);
      }

      const content = applyKnowledgeDocumentPatch(current, request.patch);
      await this.commitLocked({
        appendRecords: [],
        createdAt: new Date().toISOString(),
        fileWrites: [
          {
            content,
            expectedSha256: current.etag,
            targetPath: request.targetPath,
          },
        ],
        transactionId: request.transactionId,
      });

      return parseKnowledgeDocument(request.targetPath, content);
    });
  }

  private async commitLocked(
    request: CanonicalTransactionRequest,
  ): Promise<void> {
    validateRequest(request);
    for (const item of request.appendRecords) {
      const line = serializeCanonicalJsonlRecord(item.record);
      const existing = await this.findCanonicalRecord(item.record.record_id);
      if (
        existing &&
        (existing.targetPath !== item.targetPath ||
          existing.lineSha256 !== canonicalJsonlLineSha256(line))
      ) {
        throw new CanonicalStoreError(
          "RECORD_ID_CONFLICT",
          `Record ${item.record.record_id} already exists at ${existing.targetPath}`,
          request.transactionId,
        );
      }
    }
    const transactionDirectory = join(
      this.repositoryRoot,
      "transactions",
      request.transactionId,
    );
    const stagedFilesDirectory = join(transactionDirectory, "staged", "files");
    const stagedAppendsDirectory = join(
      transactionDirectory,
      "staged",
      "appends",
    );

    try {
      await mkdir(stagedFilesDirectory, { mode: 0o700, recursive: true });
      await mkdir(stagedAppendsDirectory, { mode: 0o700, recursive: true });
    } catch (error) {
      throw new CanonicalStoreError(
        "INVALID_TRANSACTION",
        `Cannot create transaction ${request.transactionId}`,
        request.transactionId,
        { cause: error },
      );
    }

    const preconditions: ManifestPrecondition[] = [];
    const fileWrites: ManifestFileWrite[] = [];
    const appendRecords: ManifestAppendRecord[] = [];

    for (const [index, item] of request.fileWrites.entries()) {
      await this.assertPrecondition(
        item.targetPath,
        item.expectedSha256,
        request.transactionId,
        false,
      );
      const ordinal = index + 1;
      const stagedPath = transactionStagedPath(
        request.transactionId,
        "files",
        `${formatOrdinal(ordinal)}.new`,
      );
      const bytes = toBuffer(item.content);
      await writeDurable(join(this.repositoryRoot, stagedPath), bytes, "wx");
      preconditions.push({
        expected_sha256: item.expectedSha256,
        path: item.targetPath,
      });
      fileWrites.push({
        new_sha256: computeByteSha256(bytes),
        ordinal,
        staged_path: stagedPath,
        target_path: item.targetPath,
      });
    }

    for (const [index, item] of request.appendRecords.entries()) {
      if (item.record.transaction_id !== request.transactionId) {
        throw new CanonicalStoreError(
          "INVALID_TRANSACTION",
          `Record ${item.record.record_id} is bound to a different transaction`,
          request.transactionId,
        );
      }
      const ordinal = index + 1;
      const stagedPath = transactionStagedPath(
        request.transactionId,
        "appends",
        `${formatOrdinal(ordinal)}.jsonl`,
      );
      const line = serializeCanonicalJsonlRecord(item.record);
      await writeDurable(join(this.repositoryRoot, stagedPath), line, "wx");
      appendRecords.push({
        line_sha256: canonicalJsonlLineSha256(line),
        ordinal,
        record_id: item.record.record_id,
        staged_path: stagedPath,
        target_path: item.targetPath,
      });
    }

    await fsyncDirectory(stagedFilesDirectory);
    await fsyncDirectory(stagedAppendsDirectory);

    await this.injectFault("after_staged_payloads", request.transactionId);

    for (const precondition of preconditions) {
      await this.assertPrecondition(
        precondition.path,
        precondition.expected_sha256,
        request.transactionId,
        false,
      );
    }

    const manifest: CanonicalTransactionManifest = {
      append_records: appendRecords,
      created_at: request.createdAt,
      file_writes: fileWrites,
      preconditions,
      schema_version: 1,
      state: "prepared",
      transaction_id: request.transactionId,
    };
    const manifestBytes = Buffer.from(
      `${canonicalizeJson(manifest)}\n`,
      "utf8",
    );
    const manifestTempPath = join(transactionDirectory, "manifest.tmp");
    const manifestPath = join(transactionDirectory, "manifest.json");
    await writeDurable(manifestTempPath, manifestBytes, "wx");
    await this.injectFault("after_manifest_temp", request.transactionId);
    await rename(manifestTempPath, manifestPath);
    await fsyncDirectory(transactionDirectory);
    await this.injectFault("after_prepared", request.transactionId);

    await this.applyPreparedTransaction(manifest, false);
    await this.writeCommittedMarker(manifest, manifestBytes);
    await this.projection.rebuild(request.transactionId);
    await this.injectFault("after_projection", request.transactionId);
    await this.cleanupTransaction(request.transactionId);
  }

  /**
   * Finishes interrupted transactions. With `projection: false` the
   * canonical files are completed and the transaction is marked committed,
   * but the projection rebuild and the cleanup are left to the next full
   * recovery (which only rebuilds a committed transaction), so a damaged
   * knowledge document does not stop a reader of one events file.
   */
  private async recoverLocked(
    options: { readonly projection?: boolean } = {},
  ): Promise<void> {
    const transactionsDirectory = join(this.repositoryRoot, "transactions");
    const entries = await readdir(transactionsDirectory, {
      withFileTypes: true,
    });

    for (const entry of entries.sort((a, b) =>
      compareCodeUnits(a.name, b.name),
    )) {
      if (!entry.isDirectory()) {
        throw new CanonicalStoreError(
          "UNRECOVERABLE_TRANSACTION",
          `Unexpected entry in transactions/: ${entry.name}`,
        );
      }
      const transactionId = entry.name;
      const transactionDirectory = join(transactionsDirectory, transactionId);
      const manifestPath = join(transactionDirectory, "manifest.json");
      let manifestBytes: Buffer;
      try {
        manifestBytes = await readFile(manifestPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        if (await pathExists(join(transactionDirectory, "COMMITTED"))) {
          throw new CanonicalStoreError(
            "UNRECOVERABLE_TRANSACTION",
            `Transaction ${transactionId} has COMMITTED but no manifest`,
            transactionId,
          );
        }
        await rm(transactionDirectory, { force: true, recursive: true });
        await fsyncDirectory(transactionsDirectory);
        continue;
      }

      const manifest = parseManifest(transactionId, manifestBytes);
      const committedPath = join(transactionDirectory, "COMMITTED");
      if (await pathExists(committedPath)) {
        const marker = parseCommittedMarker(
          transactionId,
          await readFile(committedPath),
        );
        const expectedManifestHash = `sha256:${computeByteSha256(manifestBytes)}`;
        if (marker.manifest_sha256 !== expectedManifestHash) {
          throw new CanonicalStoreError(
            "UNRECOVERABLE_TRANSACTION",
            `COMMITTED marker for ${transactionId} does not match manifest bytes`,
            transactionId,
          );
        }
      } else {
        await this.applyPreparedTransaction(manifest, true);
        await this.writeCommittedMarker(manifest, manifestBytes, false);
      }

      if (options.projection === false) continue;
      await this.projection.rebuild(transactionId);
      await this.cleanupTransaction(transactionId);
    }
  }

  private async applyPreparedTransaction(
    manifest: CanonicalTransactionManifest,
    recovery: boolean,
  ): Promise<void> {
    const preconditions = new Map(
      manifest.preconditions.map((item) => [item.path, item.expected_sha256]),
    );
    for (const fileWrite of [...manifest.file_writes].sort(
      (a, b) => a.ordinal - b.ordinal,
    )) {
      await this.applyFileWrite(
        manifest.transaction_id,
        fileWrite,
        preconditions.get(fileWrite.target_path) ?? null,
        recovery,
      );
      if (!recovery) {
        await this.injectFault("after_file_write", manifest.transaction_id, {
          targetPath: fileWrite.target_path,
        });
      }
    }

    for (const appendRecord of [...manifest.append_records].sort(
      (a, b) => a.ordinal - b.ordinal,
    )) {
      await this.applyAppendRecord(
        manifest.transaction_id,
        appendRecord,
        recovery,
      );
    }
  }

  private async applyFileWrite(
    transactionId: string,
    item: ManifestFileWrite,
    expectedSha256: string | null,
    recovery: boolean,
  ): Promise<void> {
    const targetPath = await this.resolveCanonicalPath(item.target_path, true);
    const currentSha256 = await hashFileOrNull(targetPath);
    if (currentSha256 === item.new_sha256) return;
    if (currentSha256 !== expectedSha256) {
      throw new CanonicalStoreError(
        recovery ? "RECOVERY_CONFLICT" : "CONFLICT",
        `Precondition failed for ${item.target_path}`,
        transactionId,
      );
    }

    const stagedPath = await this.resolveCanonicalPath(item.staged_path, true);
    let stagedBytes: Buffer;
    try {
      stagedBytes = await readFile(stagedPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new CanonicalStoreError(
          "UNRECOVERABLE_TRANSACTION",
          `Staged file is missing for ${item.target_path}`,
          transactionId,
          { cause: error },
        );
      }
      throw error;
    }
    if (computeByteSha256(stagedBytes) !== item.new_sha256) {
      throw new CanonicalStoreError(
        "UNRECOVERABLE_TRANSACTION",
        `Staged file hash is invalid for ${item.target_path}`,
        transactionId,
      );
    }

    await mkdir(dirnameOf(targetPath), { mode: 0o700, recursive: true });
    await this.assertNoSymlinkComponents(item.target_path, true);
    await rename(stagedPath, targetPath);
    await fsyncDirectory(dirnameOf(targetPath));
  }

  private async applyAppendRecord(
    transactionId: string,
    item: ManifestAppendRecord,
    recovery: boolean,
  ): Promise<void> {
    const targetPath = await this.resolveCanonicalPath(item.target_path, true);
    await mkdir(dirnameOf(targetPath), { mode: 0o700, recursive: true });
    await this.assertNoSymlinkComponents(item.target_path, true);
    const existing = await this.findCanonicalRecord(
      item.record_id,
      recovery ? item.target_path : undefined,
    );
    if (existing) {
      if (
        existing.targetPath !== item.target_path ||
        existing.lineSha256 !== item.line_sha256
      ) {
        throw new CanonicalStoreError(
          "RECORD_ID_CONFLICT",
          `Record ${item.record_id} already exists at ${existing.targetPath} with incompatible bytes or path`,
          transactionId,
        );
      }
      return;
    }

    const lineBytes = await this.readStagedAppend(transactionId, item);
    if (!recovery) {
      await this.injectFault("before_append_write", transactionId, {
        lineBytes,
        targetPath: item.target_path,
      });
    }
    await appendDurable(targetPath, lineBytes);
    if (!recovery) {
      await this.injectFault("after_append_write", transactionId, {
        targetPath: item.target_path,
      });
    }
  }

  /** Rechecks the staged line against the manifest before it is appended. */
  private async readStagedAppend(
    transactionId: string,
    item: ManifestAppendRecord,
  ): Promise<Buffer> {
    const stagedPath = await this.resolveCanonicalPath(item.staged_path, true);
    let lineBytes: Buffer;
    try {
      lineBytes = await readFile(stagedPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new CanonicalStoreError(
          "UNRECOVERABLE_TRANSACTION",
          `Staged append is missing for ${item.record_id}`,
          transactionId,
          { cause: error },
        );
      }
      throw error;
    }
    if (canonicalJsonlLineSha256(lineBytes) !== item.line_sha256) {
      throw new CanonicalStoreError(
        "UNRECOVERABLE_TRANSACTION",
        `Staged append hash is invalid for ${item.record_id}`,
        transactionId,
      );
    }
    if (lineBytes.at(-1) !== 0x0a || lineBytes.subarray(0, -1).includes(0x0a)) {
      throw new CanonicalStoreError(
        "UNRECOVERABLE_TRANSACTION",
        `Staged append for ${item.record_id} is not exactly one complete line`,
        transactionId,
      );
    }
    const stagedRecord = parseCanonicalJsonlLine(
      item.staged_path,
      1,
      decodeUtf8(item.staged_path, lineBytes.subarray(0, -1)),
    );
    if (
      stagedRecord.record_id !== item.record_id ||
      stagedRecord.transaction_id !== transactionId
    ) {
      throw new CanonicalStoreError(
        "UNRECOVERABLE_TRANSACTION",
        `Staged append identity is invalid for ${item.record_id}`,
        transactionId,
      );
    }
    return lineBytes;
  }

  private async findCanonicalRecord(
    recordId: string,
    repairIncompleteTargetPath?: string,
  ): Promise<ExistingRecordLocation | null> {
    let found: ExistingRecordLocation | null = null;
    for (const targetPath of await findCanonicalJsonlPaths(
      this.repositoryRoot,
    )) {
      const absolutePath = join(this.repositoryRoot, targetPath);
      if (targetPath === repairIncompleteTargetPath) {
        await quarantineIncompleteTail(targetPath, absolutePath);
      }
      const existing = await inspectJsonlTarget(
        targetPath,
        absolutePath,
        recordId,
      );
      if (!existing) continue;
      if (found) {
        throw new CanonicalStoreError(
          "RECORD_ID_CONFLICT",
          `Record ${recordId} appears in both ${found.targetPath} and ${targetPath}`,
        );
      }
      found = { ...existing, targetPath };
    }
    return found;
  }

  private async writeCommittedMarker(
    manifest: CanonicalTransactionManifest,
    manifestBytes: Buffer,
    injectFault = true,
  ): Promise<void> {
    const transactionDirectory = join(
      this.repositoryRoot,
      "transactions",
      manifest.transaction_id,
    );
    const marker: CommittedMarker = {
      committed_at: new Date().toISOString(),
      manifest_sha256: `sha256:${computeByteSha256(manifestBytes)}`,
      schema_version: 1,
      transaction_id: manifest.transaction_id,
    };
    const markerBytes = Buffer.from(`${canonicalizeJson(marker)}\n`, "utf8");
    const temporaryPath = join(transactionDirectory, "COMMITTED.tmp");
    const markerPath = join(transactionDirectory, "COMMITTED");
    await removeRegularTransactionTemp(temporaryPath, manifest.transaction_id);
    await writeDurable(temporaryPath, markerBytes, "wx");
    if (injectFault) {
      await this.injectFault(
        "after_committed_marker_temp",
        manifest.transaction_id,
      );
    }
    await rename(temporaryPath, markerPath);
    await fsyncDirectory(transactionDirectory);
    if (injectFault) {
      await this.injectFault("after_committed", manifest.transaction_id);
    }
  }

  private async assertPrecondition(
    targetPath: string,
    expectedSha256: string | null,
    transactionId: string,
    recovery: boolean,
  ): Promise<void> {
    const absolutePath = await this.resolveCanonicalPath(targetPath, true);
    const currentSha256 = await hashFileOrNull(absolutePath);
    if (currentSha256 !== expectedSha256) {
      throw new CanonicalStoreError(
        recovery ? "RECOVERY_CONFLICT" : "CONFLICT",
        `Precondition failed for ${targetPath}`,
        transactionId,
      );
    }
  }

  private async cleanupTransaction(transactionId: string): Promise<void> {
    const transactionsDirectory = join(this.repositoryRoot, "transactions");
    await rm(join(transactionsDirectory, transactionId), {
      force: true,
      recursive: true,
    });
    await fsyncDirectory(transactionsDirectory);
  }

  private async withRepoLock<T>(callback: () => Promise<T>): Promise<T> {
    await this.ensureLayout();
    return withPosixFileLock(
      join(this.repositoryRoot, ".write.lock"),
      this.lockTimeoutMs,
      callback,
    );
  }

  private async ensureLayout(): Promise<void> {
    await mkdir(this.repositoryRoot, { mode: 0o700, recursive: true });
    await chmod(this.repositoryRoot, 0o700);
    await mkdir(join(this.repositoryRoot, "transactions"), {
      mode: 0o700,
      recursive: true,
    });
  }

  private async resolveCanonicalPath(
    path: string,
    allowMissing = false,
  ): Promise<string> {
    validateCanonicalPath(path);
    await this.assertNoSymlinkComponents(path, allowMissing);
    const absolutePath = resolve(this.repositoryRoot, path);
    const rootPrefix = `${this.repositoryRoot}${sep}`;
    if (!absolutePath.startsWith(rootPrefix)) {
      throw new CanonicalStoreError(
        "INVALID_CANONICAL_PATH",
        `Path escapes repository root: ${path}`,
      );
    }
    return absolutePath;
  }

  private async assertNoSymlinkComponents(
    path: string,
    allowMissing = false,
  ): Promise<void> {
    const segments = path.split("/");
    let current = this.repositoryRoot;
    for (const segment of segments) {
      current = join(current, segment);
      try {
        const metadata = await lstat(current);
        if (metadata.isSymbolicLink()) {
          throw new CanonicalStoreError(
            "INVALID_CANONICAL_PATH",
            `Symlink components are not allowed: ${path}`,
          );
        }
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code === "ENOENT" &&
          allowMissing
        ) {
          return;
        }
        throw error;
      }
    }
  }

  private async injectFault(
    point: CanonicalCommitPoint,
    transactionId: string,
    extra: Pick<CanonicalFaultContext, "lineBytes" | "targetPath"> = {},
  ): Promise<void> {
    if (!this.faultInjector) return;
    await this.faultInjector(point, {
      ...extra,
      repositoryRoot: this.repositoryRoot,
      transactionId,
    });
  }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    "then" in value &&
    typeof value.then === "function"
  );
}

async function removeRegularTransactionTemp(
  path: string,
  transactionId: string,
): Promise<void> {
  try {
    const metadata = await lstat(path);
    if (!metadata.isFile()) {
      throw new CanonicalStoreError(
        "UNRECOVERABLE_TRANSACTION",
        `${path} must be a regular temporary file`,
        transactionId,
      );
    }
    await unlink(path);
    await fsyncDirectory(dirnameOf(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

function toBuffer(value: Uint8Array | string): Buffer {
  return typeof value === "string"
    ? Buffer.from(value, "utf8")
    : Buffer.from(value);
}
