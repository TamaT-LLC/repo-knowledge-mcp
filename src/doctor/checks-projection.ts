import { constants, type Stats } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";

import Database from "better-sqlite3";
import { z } from "zod";

import { canonicalizeJson, compareCodeUnits } from "../canonical.js";
import type { DomainProjectionSnapshot } from "../domain-projection.js";
import {
  PROJECTION_SCHEMA_VERSION,
  type ReadOnlyCanonicalStateCapture,
} from "../sqlite-projection.js";
import type { CanonicalInspection } from "./checks-canonical.js";
import type { DoctorCheck } from "./report-builder.js";
import { countFromRow, errorCode, errorMessage, octal } from "./util.js";

interface ProjectionDiagnosticContext {
  readonly canonical: CanonicalInspection | null;
  readonly path: string;
  readonly repoId: string;
  readonly repository: string;
}

interface ProjectionFileInspection {
  readonly databaseBytes: Buffer;
  readonly pendingWalBytes: number;
  readonly permission: number;
  readonly sqliteHeader: boolean;
  readonly walHeader: boolean;
  readonly walInspectionError: string | null;
}

export interface ProjectionMeta {
  readonly canonical_digest: string | null;
  readonly index_dirty: string | null;
  readonly last_committed_transaction_id: string | null;
  readonly schema_version: string | null;
}

export interface ProjectionConsistencyContext {
  readonly canonical: CanonicalInspection | null;
  readonly database: Database.Database;
  readonly meta: ProjectionMeta;
  readonly repoId: string;
}

const ProjectionMetaRowsSchema = z.array(
  z.object({ key: z.string(), value: z.string() }),
);

type ProjectionMismatch = Readonly<Record<string, unknown>>;
type ProjectionMismatchCheckId =
  | "derived_counts"
  | "knowledge_consistency"
  | "repository_identity"
  | "schema_meta";

interface ProjectionMismatchCheck {
  readonly id: ProjectionMismatchCheckId;
  inspect(context: ProjectionConsistencyContext): readonly ProjectionMismatch[];
}

/** What a step reports, with its value unless the inspection ends there. */
type ProjectionStep<Value> =
  | { readonly checks: readonly DoctorCheck[]; readonly kind: "unavailable" }
  | {
      readonly checks: readonly DoctorCheck[];
      readonly kind: "available";
      readonly value: Value;
    };

export const PROJECTION_MISMATCH_CHECKS = [
  { id: "schema_meta", inspect: inspectSchemaAndMeta },
  { id: "repository_identity", inspect: inspectRepositoryIdentity },
  { id: "derived_counts", inspect: inspectDerivedCounts },
  { id: "knowledge_consistency", inspect: inspectKnowledgeConsistency },
] as const satisfies readonly ProjectionMismatchCheck[];

export async function inspectSqliteProjection(
  repositoryRoot: string,
  canonical: CanonicalInspection | null,
  repoId: string,
  repository: string,
): Promise<readonly DoctorCheck[]> {
  const context = Object.freeze({
    canonical,
    path: join(repositoryRoot, "index.sqlite"),
    repoId,
    repository,
  });
  const read = await readProjectionFile(context);
  if (read.kind === "unavailable") return read.checks;
  const opened = openProjectionSnapshot(context, read.value);
  if (opened.kind === "unavailable") return [...read.checks, ...opened.checks];
  try {
    return [
      ...read.checks,
      ...inspectOpenProjection(context, read.value, opened.value),
    ];
  } finally {
    opened.value.close();
  }
}

async function readProjectionFile(
  context: ProjectionDiagnosticContext,
): Promise<ProjectionStep<ProjectionFileInspection>> {
  const opened = await openProjectionFileHandle(context);
  if (opened.kind === "unavailable") return opened;
  let checks: readonly DoctorCheck[] = [];
  let permission: number;
  let databaseBytes: Buffer;
  try {
    const metadata = await opened.value.stat();
    permission = metadata.mode & 0o777;
    checks = projectionFileModeChecks(context, metadata);
    databaseBytes = await opened.value.readFile();
  } catch (error) {
    return {
      checks: [...checks, ...unreadableProjectionChecks(context, error)],
      kind: "unavailable",
    };
  } finally {
    await opened.value.close();
  }
  const sqliteHeader = databaseBytes
    .subarray(0, 16)
    .equals(Buffer.from("SQLite format 3\0", "binary"));
  return {
    checks,
    value: Object.freeze({
      databaseBytes,
      permission,
      sqliteHeader,
      walHeader:
        sqliteHeader && databaseBytes[18] === 2 && databaseBytes[19] === 2,
      ...(await inspectPendingWal(context.path)),
    }),
    kind: "available",
  };
}

async function inspectPendingWal(
  databasePath: string,
): Promise<
  Pick<ProjectionFileInspection, "pendingWalBytes" | "walInspectionError">
> {
  try {
    const { size } = await lstat(`${databasePath}-wal`);
    return { pendingWalBytes: size, walInspectionError: null };
  } catch (error) {
    const code = errorCode(error);
    return {
      pendingWalBytes: 0,
      walInspectionError: code === "ENOENT" ? null : code,
    };
  }
}

async function openProjectionFileHandle(
  context: ProjectionDiagnosticContext,
): Promise<ProjectionStep<FileHandle>> {
  try {
    return {
      checks: [],
      value: await open(
        context.path,
        constants.O_RDONLY | constants.O_NOFOLLOW,
      ),
      kind: "available",
    };
  } catch (error) {
    let metadata: Stats;
    try {
      metadata = await lstat(context.path);
    } catch {
      return { checks: missingProjectionChecks(context), kind: "unavailable" };
    }
    return {
      checks: [
        ...projectionFileModeChecks(context, metadata),
        ...unreadableProjectionChecks(context, error),
      ],
      kind: "unavailable",
    };
  }
}

/** Reports a projection file that is not private; a private one adds nothing. */
function projectionFileModeChecks(
  context: ProjectionDiagnosticContext,
  metadata: Stats,
): readonly DoctorCheck[] {
  const permission = metadata.mode & 0o777;
  if (metadata.isFile() && !metadata.isSymbolicLink() && permission === 0o600) {
    return [];
  }
  return [
    {
      details: { mode: octal(permission) },
      id: "sqlite.journal",
      message: "index.sqlite must be a mode-600 regular file.",
      path: context.path,
      remedy: `Run chmod 600 ${context.path}, then reindex if integrity checks fail.`,
      status: "fail",
    },
  ];
}

function missingProjectionChecks(
  context: ProjectionDiagnosticContext,
): readonly DoctorCheck[] {
  return [
    {
      id: "sqlite.journal",
      message: "SQLite projection does not exist.",
      path: context.path,
      remedy: `Run repo-knowledge reindex ${context.repository}.`,
      status: "fail",
    },
    {
      id: "sqlite.projection",
      message: "Projection metadata could not be checked without index.sqlite.",
      path: context.path,
      status: "warn",
    },
  ];
}

function unreadableProjectionChecks(
  context: ProjectionDiagnosticContext,
  error: unknown,
): readonly DoctorCheck[] {
  return [
    {
      details: { error: errorCode(error) },
      id: "sqlite.journal",
      message: "SQLite projection could not be read without mutation.",
      path: context.path,
      remedy: `Restore access to index.sqlite, then run repo-knowledge reindex ${context.repository}.`,
      status: "fail",
    },
    {
      id: "sqlite.projection",
      message: "Projection metadata could not be read.",
      path: context.path,
      status: "warn",
    },
  ];
}

function openProjectionSnapshot(
  context: ProjectionDiagnosticContext,
  file: ProjectionFileInspection,
): ProjectionStep<Database.Database> {
  // A WAL-format database cannot be deserialized directly. Flip only the
  // private in-memory snapshot to rollback format; the on-disk projection is
  // never opened. Pending WAL frames gate projection comparison later.
  const snapshotBytes = Buffer.from(file.databaseBytes);
  if (file.walHeader) {
    snapshotBytes[18] = 1;
    snapshotBytes[19] = 1;
  }
  try {
    return {
      checks: [],
      value: new Database(snapshotBytes, { readonly: true }),
      kind: "available",
    };
  } catch (error) {
    return {
      checks: unopenableProjectionChecks(context, file, error),
      kind: "unavailable",
    };
  }
}

function unopenableProjectionChecks(
  context: ProjectionDiagnosticContext,
  file: ProjectionFileInspection,
  error: unknown,
): readonly DoctorCheck[] {
  const projection: DoctorCheck = {
    details: { error: errorMessage(error) },
    id: "sqlite.projection",
    message: "SQLite projection snapshot could not be opened read-only.",
    path: context.path,
    remedy: `Run repo-knowledge reindex ${context.repository}.`,
    status: "fail",
  };
  if (file.permission !== 0o600) return [projection];
  return [
    {
      details: {
        error: errorMessage(error),
        sqlite_header: file.sqliteHeader,
        ...(file.walInspectionError === null
          ? {}
          : { wal_error: file.walInspectionError }),
      },
      id: "sqlite.journal",
      message: "SQLite journal state or database header is invalid.",
      path: context.path,
      remedy: `Run repo-knowledge reindex ${context.repository}.`,
      status: "fail",
    },
    projection,
  ];
}

function inspectOpenProjection(
  context: ProjectionDiagnosticContext,
  file: ProjectionFileInspection,
  database: Database.Database,
): readonly DoctorCheck[] {
  let journal: readonly DoctorCheck[] = [];
  try {
    const quickCheck = String(
      database.pragma("quick_check", { simple: true }),
    ).toLowerCase();
    journal = inspectProjectionJournal(context, file, quickCheck);
    return [
      ...journal,
      inspectProjectionComparisonGate(context, file) ??
        inspectProjectionConsistency(context, database),
    ];
  } catch (error) {
    return [
      ...journal,
      {
        details: { error: errorMessage(error) },
        id: "sqlite.projection",
        message: "SQLite projection schema or metadata could not be inspected.",
        path: context.path,
        remedy: `Run repo-knowledge reindex ${context.repository}.`,
        status: "fail",
      },
    ];
  }
}

function inspectProjectionJournal(
  context: ProjectionDiagnosticContext,
  file: ProjectionFileInspection,
  quickCheck: string,
): readonly DoctorCheck[] {
  if (file.permission !== 0o600) return [];
  const journalOk =
    file.walHeader &&
    file.pendingWalBytes === 0 &&
    file.walInspectionError === null &&
    quickCheck === "ok";
  return [
    journalOk
      ? {
          details: {
            journal_mode: "wal",
            pending_wal_bytes: file.pendingWalBytes,
            quick_check: quickCheck,
          },
          id: "sqlite.journal",
          message:
            "SQLite is private, WAL-backed, fully checkpointed, and passes quick_check.",
          path: context.path,
          status: "pass",
        }
      : {
          details: {
            journal_mode: file.walHeader ? "wal" : "rollback-or-invalid",
            pending_wal_bytes: file.pendingWalBytes,
            quick_check: quickCheck,
            ...(file.walInspectionError === null
              ? {}
              : { wal_error: file.walInspectionError }),
          },
          id: "sqlite.journal",
          message:
            "SQLite journal mode, checkpoint state, or integrity is invalid.",
          path: context.path,
          remedy: `Run repo-knowledge reindex ${context.repository}.`,
          status: "fail",
        },
  ];
}

function inspectProjectionComparisonGate(
  context: ProjectionDiagnosticContext,
  file: ProjectionFileInspection,
): DoctorCheck | null {
  if (file.pendingWalBytes === 0 && file.walInspectionError === null) {
    return null;
  }
  return {
    details: {
      pending_wal_bytes: file.pendingWalBytes,
      ...(file.walInspectionError === null
        ? {}
        : { wal_error: file.walInspectionError }),
    },
    id: "sqlite.projection",
    message:
      "Projection comparison was skipped because the main database snapshot may not include WAL frames.",
    path: context.path,
    remedy:
      "Stop repository writers, allow SQLite to checkpoint, then rerun doctor before deciding whether reindex is necessary.",
    status: "warn",
  };
}

function inspectProjectionConsistency(
  context: ProjectionDiagnosticContext,
  database: Database.Database,
): DoctorCheck {
  const consistency = createProjectionConsistencyContext(
    database,
    context.canonical,
    context.repoId,
  );
  const mismatches = runProjectionMismatchChecks(consistency);
  return mismatches.length === 0
    ? {
        details: {
          canonical_digest: consistency.meta.canonical_digest,
          checkpoint: consistency.meta.last_committed_transaction_id,
        },
        id: "sqlite.projection",
        message:
          "Projection checkpoint, canonical digest, records, and derived counts are current.",
        path: context.path,
        status: "pass",
      }
    : {
        details: { mismatches },
        id: "sqlite.projection",
        message: "SQLite projection is dirty or differs from canonical state.",
        path: context.path,
        remedy: `Run repo-knowledge reindex ${context.repository}; use reconcile only for optional Markdown metadata.`,
        status: "fail",
      };
}

export function createProjectionConsistencyContext(
  database: Database.Database,
  canonical: CanonicalInspection | null,
  repoId: string,
): ProjectionConsistencyContext {
  return Object.freeze({
    canonical,
    database,
    meta: Object.freeze(readProjectionMeta(database)),
    repoId,
  });
}

function runProjectionMismatchChecks(
  context: ProjectionConsistencyContext,
  checks: readonly ProjectionMismatchCheck[] = PROJECTION_MISMATCH_CHECKS,
): readonly ProjectionMismatch[] {
  return checks.flatMap((check) => check.inspect(context));
}

function inspectSchemaAndMeta(
  context: ProjectionConsistencyContext,
): readonly ProjectionMismatch[] {
  return [
    {
      actual: context.meta.schema_version,
      expected: PROJECTION_SCHEMA_VERSION,
      field: "schema_version",
    },
    {
      actual: context.meta.index_dirty,
      expected: "false",
      field: "index_dirty",
    },
  ].filter(({ actual, expected }) => actual !== expected);
}

function inspectRepositoryIdentity(
  context: ProjectionConsistencyContext,
): readonly ProjectionMismatch[] {
  if (context.canonical === null) return [];
  const { capture } = context.canonical;
  const digestMismatch = {
    actual: context.meta.canonical_digest,
    expected: capture.canonicalDigest,
    field: "canonical_digest",
  };
  return [
    ...(digestMismatch.actual === digestMismatch.expected
      ? []
      : [digestMismatch]),
    ...checkpointMismatches(
      capture,
      context.meta.last_committed_transaction_id,
    ),
  ];
}

/** The checkpoint must exist and reach the latest canonical transaction. */
function checkpointMismatches(
  capture: ReadOnlyCanonicalStateCapture,
  checkpoint: string | null,
): readonly ProjectionMismatch[] {
  const floor = latestCanonicalTransactionId(capture);
  const field = "last_committed_transaction_id";
  if (checkpoint === null) {
    const hasCanonicalState =
      capture.knowledge.length > 0 || capture.records.length > 0;
    return hasCanonicalState
      ? [
          {
            actual: null,
            expected:
              floor === null
                ? "a committed transaction id"
                : `at least ${floor}`,
            field,
          },
        ]
      : [];
  }
  return floor !== null && compareCodeUnits(checkpoint, floor) < 0
    ? [{ actual: checkpoint, expected: `at least ${floor}`, field }]
    : [];
}

function inspectDerivedCounts(
  context: ProjectionConsistencyContext,
): readonly ProjectionMismatch[] {
  return context.canonical === null
    ? []
    : findProjectionCountMismatches(context.database, context.canonical);
}

function inspectKnowledgeConsistency(
  context: ProjectionConsistencyContext,
): readonly ProjectionMismatch[] {
  return context.canonical === null
    ? []
    : findProjectedKnowledgeMismatches(
        context.database,
        context.canonical.domain,
        context.repoId,
      );
}

function readProjectionMeta(database: Database.Database): ProjectionMeta {
  const rows = database
    .prepare("SELECT key, value FROM projection_meta ORDER BY key")
    .all();
  const values = new Map(
    ProjectionMetaRowsSchema.parse(rows).map((row) => [row.key, row.value]),
  );
  return {
    canonical_digest: values.get("canonical_digest") ?? null,
    index_dirty: values.get("index_dirty") ?? null,
    last_committed_transaction_id:
      values.get("last_committed_transaction_id") ?? null,
    schema_version: values.get("schema_version") ?? null,
  };
}

function latestCanonicalTransactionId(
  capture: ReadOnlyCanonicalStateCapture,
): string | null {
  return capture.records.reduce<string | null>((latest, entry) => {
    const transactionId = entry.record.transaction_id;
    return latest === null || compareCodeUnits(latest, transactionId) < 0
      ? transactionId
      : latest;
  }, null);
}

function findProjectionCountMismatches(
  database: Database.Database,
  canonical: CanonicalInspection,
): readonly ProjectionMismatch[] {
  const expectedCounts: readonly (readonly [string, number])[] = [
    ["canonical_records", canonical.capture.records.length],
    ["knowledge_documents", canonical.capture.knowledge.length],
    ["knowledge", canonical.domain.knowledge.length],
    ["evidence", canonical.domain.evidence.length],
    ["distill_jobs", canonical.domain.distillJobs.length],
    ["pull_requests", canonical.domain.pullRequests.length],
    ["pull_request_snapshots", canonical.domain.pullRequestSnapshots.length],
    ["review_threads", canonical.domain.threads.length],
    ["review_comments", canonical.domain.comments.length],
    ["revision_proposals", canonical.domain.revisionProposals.length],
    ["submission_receipts", canonical.domain.submissionReceipts.length],
    ["outcomes", canonical.domain.outcomes.length],
  ];
  return expectedCounts
    .map(([table, expected]) => ({
      actual: countFromRow(
        database.prepare(`SELECT count(*) AS count FROM ${table}`).get(),
      ),
      expected,
      table,
    }))
    .filter(({ actual, expected }) => actual !== expected);
}

function findProjectedKnowledgeMismatches(
  database: Database.Database,
  domain: DomainProjectionSnapshot,
  repoId: string,
): readonly ProjectionMismatch[] {
  const rows = database
    .prepare(
      `SELECT id, repo_id, evidence_count, violation_count, applied_count,
              not_applicable_count, false_positive_count
       FROM knowledge WHERE repo_id = ? ORDER BY id`,
    )
    .all(repoId);
  const expected = domain.knowledge
    .filter((item) => item.repoId === repoId)
    .map((item) => ({
      applied_count: item.appliedCount,
      evidence_count: item.evidenceCount,
      false_positive_count: item.falsePositiveCount,
      id: item.id,
      not_applicable_count: item.notApplicableCount,
      repo_id: item.repoId,
      violation_count: item.violationCount,
    }));
  return canonicalizeJson(rows) === canonicalizeJson(expected)
    ? []
    : [{ actual: rows, expected, table: "knowledge counts" }];
}
