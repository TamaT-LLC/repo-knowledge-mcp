import type { Dirent, Stats } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

import { canonicalizeJson, compareCodeUnits } from "../canonical.js";
import { CanonicalJsonlError } from "../canonical-jsonl.js";
import {
  buildDomainProjectionSnapshot,
  DomainProjectionError,
  type DomainProjectionSnapshot,
} from "../domain-projection.js";
import type { KnowledgeEvidence } from "../domain-schemas.js";
import {
  KnowledgeStoreInvalidError,
  type KnowledgeDocument,
} from "../knowledge-document.js";
import {
  captureCanonicalStateReadOnly,
  type ReadOnlyCanonicalStateCapture,
} from "../sqlite-projection.js";
import {
  DoctorReportBuilder,
  type DoctorCheck,
  type DoctorInspection,
} from "./report-builder.js";
import { asOptionalObject, errorCode, errorMessage, octal } from "./util.js";

export interface CanonicalInspection {
  readonly capture: ReadOnlyCanonicalStateCapture;
  readonly domain: DomainProjectionSnapshot;
}

export async function inspectTransactions(
  report: DoctorReportBuilder,
  repositoryRoot: string,
  repository: string,
): Promise<void> {
  const path = join(repositoryRoot, "transactions");
  let entries: Dirent[];
  try {
    entries = await readdir(path, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      report.add({
        id: "canonical.transactions",
        message: "No unresolved canonical transactions exist.",
        path,
        status: "pass",
      });
      return;
    }
    report.add({
      details: { error: errorCode(error) },
      id: "canonical.transactions",
      message: "Transaction journal could not be inspected.",
      path,
      status: "fail",
    });
    return;
  }
  if (entries.length === 0) {
    report.add({
      id: "canonical.transactions",
      message: "No unresolved canonical transactions exist.",
      path,
      status: "pass",
    });
    return;
  }
  const unresolved = entries
    .sort((a, b) => compareCodeUnits(a.name, b.name))
    .map((entry) => ({
      kind: entry.isDirectory() ? "transaction" : "unexpected-entry",
      name: entry.name,
    }));
  report.add({
    details: { unresolved },
    id: "canonical.transactions",
    message: "Unresolved or malformed canonical transaction entries remain.",
    path,
    remedy: `Run repo-knowledge reindex ${repository} to invoke canonical recovery. If it reports RECOVERY_CONFLICT or UNRECOVERABLE_TRANSACTION, restore the affected target or staged payload before retrying.`,
    status: "fail",
  });
}

/** Captures the canonical files, then checks what they say about the domain. */
export async function inspectCanonicalState(
  repositoryRoot: string,
  repoId: string,
  repository: string,
): Promise<DoctorInspection<CanonicalInspection | null>> {
  const files = await inspectCanonicalFiles(repositoryRoot, repository);
  const capture = files.value;
  if (capture === null) return { checks: files.checks, value: null };

  const permissions = await inspectCanonicalFilePermissions(
    repositoryRoot,
    capture,
  );
  const reduction = inspectDomainReduction(repositoryRoot, capture, repository);
  const domain = reduction.value;
  const checks = [...files.checks, permissions, ...reduction.checks];
  if (domain === null) return { checks, value: null };
  return {
    checks: [
      ...checks,
      repoIdentityCheck(repositoryRoot, findForeignRepoIds(capture, repoId)),
      orphanEvidenceCheck(
        repositoryRoot,
        findOrphanEvidence(capture, domain, repoId),
      ),
      derivedCountsCheck(
        repositoryRoot,
        findDerivedMismatches(capture.knowledge, domain),
        repository,
      ),
    ],
    value: { capture, domain },
  };
}

async function inspectCanonicalFiles(
  repositoryRoot: string,
  repository: string,
): Promise<DoctorInspection<ReadOnlyCanonicalStateCapture | null>> {
  try {
    const capture = await captureCanonicalStateReadOnly(repositoryRoot);
    return {
      checks: [
        {
          details: {
            canonical_digest: capture.canonicalDigest,
            knowledge: capture.knowledge.length,
            records: capture.records.length,
          },
          id: "canonical.files",
          message:
            "Canonical Markdown and JSONL are complete, unique, and structurally valid.",
          path: repositoryRoot,
          status: "pass",
        },
      ],
      value: capture,
    };
  } catch (error) {
    const path =
      error instanceof KnowledgeStoreInvalidError ||
      error instanceof CanonicalJsonlError
        ? error.path
        : null;
    return {
      checks: [
        {
          details: { error: errorMessage(error) },
          id: "canonical.files",
          message: "Canonical Markdown or JSONL is invalid.",
          path: path === null ? repositoryRoot : join(repositoryRoot, path),
          remedy: `Restore or repair the reported canonical file, then run repo-knowledge reindex ${repository}.`,
          status: "fail",
        },
        ...skippedChecks(
          [
            "canonical.permissions",
            "canonical.domain",
            "canonical.repo_identity",
            "canonical.orphan_evidence",
            "canonical.derived_counts",
          ],
          "Check was skipped because canonical file capture failed.",
        ),
      ],
      value: null,
    };
  }
}

function inspectDomainReduction(
  repositoryRoot: string,
  capture: ReadOnlyCanonicalStateCapture,
  repository: string,
): DoctorInspection<DomainProjectionSnapshot | null> {
  try {
    const domain = buildDomainProjectionSnapshot(
      capture.records.map((entry) => entry.record),
      capture.knowledge,
    );
    return {
      checks: [
        {
          id: "canonical.domain",
          message: "Canonical records reduce to a valid domain state.",
          path: repositoryRoot,
          status: "pass",
        },
      ],
      value: domain,
    };
  } catch (error) {
    const targetPath = domainErrorPath(capture, error);
    return {
      checks: [
        {
          details: { error: errorMessage(error) },
          id: "canonical.domain",
          message: "Canonical records do not reduce to a valid domain state.",
          path:
            targetPath === undefined
              ? repositoryRoot
              : join(repositoryRoot, targetPath),
          remedy: `Repair or restore the reported canonical source, then run repo-knowledge reindex ${repository}.`,
          status: "fail",
        },
        ...skippedChecks(
          [
            "canonical.repo_identity",
            "canonical.orphan_evidence",
            "canonical.derived_counts",
          ],
          "Check was skipped because canonical domain reduction failed.",
        ),
      ],
      value: null,
    };
  }
}

function domainErrorPath(
  capture: ReadOnlyCanonicalStateCapture,
  error: unknown,
): string | undefined {
  if (error instanceof DomainProjectionError) {
    return capture.records.find(
      (entry) => entry.record.record_id === error.recordId,
    )?.targetPath;
  }
  return error instanceof KnowledgeStoreInvalidError ? error.path : undefined;
}

function skippedChecks(
  ids: readonly string[],
  message: string,
): readonly DoctorCheck[] {
  return ids.map((id) => ({ id, message, status: "warn" }));
}

async function inspectCanonicalFilePermissions(
  repositoryRoot: string,
  capture: ReadOnlyCanonicalStateCapture,
): Promise<DoctorCheck> {
  const paths = new Set([
    ...capture.knowledge.map((document) => document.path),
    ...capture.records.map((entry) => entry.targetPath),
  ]);
  const invalid: Array<{ mode: string; path: string }> = [];
  for (const path of [...paths].sort(compareCodeUnits)) {
    let metadata: Stats;
    try {
      metadata = await lstat(join(repositoryRoot, path));
    } catch (error) {
      return {
        details: { error: errorCode(error) },
        id: "canonical.permissions",
        message:
          "A canonical file disappeared or became unreadable during diagnosis.",
        path: join(repositoryRoot, path),
        remedy:
          "Stop concurrent writers, restore the reported canonical file, and rerun doctor.",
        status: "fail",
      };
    }
    const permission = metadata.mode & 0o777;
    if (
      !metadata.isFile() ||
      metadata.isSymbolicLink() ||
      permission !== 0o600
    ) {
      invalid.push({ mode: octal(permission), path });
    }
  }
  const [first] = invalid;
  return first === undefined
    ? {
        id: "canonical.permissions",
        message: "Canonical files are regular mode-600 files.",
        path: repositoryRoot,
        status: "pass",
      }
    : {
        details: { invalid },
        id: "canonical.permissions",
        message: "One or more canonical files have unsafe type or permissions.",
        path: join(repositoryRoot, first.path),
        remedy:
          "Replace symlinks with trusted regular files and set canonical file modes to 600.",
        status: "fail",
      };
}

interface ForeignRepoId {
  readonly actual: string;
  readonly expected: string;
  readonly path: string;
  readonly record_id?: string;
}

/** Documents and records that name a repository other than the bound one. */
export function findForeignRepoIds(
  capture: ReadOnlyCanonicalStateCapture,
  repoId: string,
): readonly ForeignRepoId[] {
  const documents = capture.knowledge
    .filter((document) => document.frontmatter.repo_id !== repoId)
    .map((document) => ({
      actual: document.frontmatter.repo_id,
      expected: repoId,
      path: document.path,
    }));
  const records = capture.records.flatMap((entry) => {
    const actual = asOptionalObject(entry.record.payload)?.repo_id;
    return typeof actual === "string" && actual !== repoId
      ? [
          {
            actual,
            expected: repoId,
            path: entry.targetPath,
            record_id: entry.record.record_id,
          },
        ]
      : [];
  });
  return [...documents, ...records];
}

function repoIdentityCheck(
  repositoryRoot: string,
  mismatches: readonly ForeignRepoId[],
): DoctorCheck {
  const [first] = mismatches;
  return first === undefined
    ? {
        id: "canonical.repo_identity",
        message: "Canonical repo_id values match the registry binding.",
        path: repositoryRoot,
        status: "pass",
      }
    : {
        details: { mismatches },
        id: "canonical.repo_identity",
        message: "Canonical data contains a different repository ID.",
        path: join(repositoryRoot, first.path),
        remedy:
          "Do not rewrite IDs automatically; restore data into the correct registry-bound store.",
        status: "fail",
      };
}

interface OrphanEvidence {
  readonly evidence_id: string;
  readonly knowledge_id: string;
  readonly path: string | undefined;
  readonly thread_id: string;
}

export function findOrphanEvidence(
  capture: ReadOnlyCanonicalStateCapture,
  domain: DomainProjectionSnapshot,
  repoId: string,
): readonly OrphanEvidence[] {
  const knowledgeIds = new Set(
    domain.knowledge
      .filter((item) => item.repoId === repoId)
      .map((item) => item.id),
  );
  return domain.evidence
    .filter(
      (evidence) =>
        evidence.repo_id === repoId && !knowledgeIds.has(evidence.knowledge_id),
    )
    .map((evidence) => ({
      evidence_id: evidence.evidence_id,
      knowledge_id: evidence.knowledge_id,
      path: evidencePath(capture, evidence),
      thread_id: evidence.thread_id,
    }));
}

function orphanEvidenceCheck(
  repositoryRoot: string,
  orphaned: readonly OrphanEvidence[],
): DoctorCheck {
  const [first] = orphaned;
  return first === undefined
    ? {
        id: "canonical.orphan_evidence",
        message:
          "Every evidence item references an existing knowledge document.",
        path: repositoryRoot,
        status: "pass",
      }
    : {
        details: { orphaned },
        id: "canonical.orphan_evidence",
        message:
          "Evidence references missing knowledge, commonly caused by direct Markdown deletion.",
        path:
          first.path === undefined
            ? repositoryRoot
            : join(repositoryRoot, first.path),
        remedy:
          "Restore the deleted knowledge Markdown from backup or version control; prefer status transitions over direct deletion.",
        status: "fail",
      };
}

interface DerivedMismatch {
  readonly actual: unknown;
  readonly expected: unknown;
  readonly field: string;
  readonly path: string;
}

/** Derived metadata written into Markdown that no longer matches the events. */
export function findDerivedMismatches(
  documents: readonly KnowledgeDocument[],
  domain: DomainProjectionSnapshot,
): readonly DerivedMismatch[] {
  const projectedById = new Map(
    domain.knowledge.map((item) => [item.id, item]),
  );
  return documents.flatMap((document) => {
    const projected = projectedById.get(document.frontmatter.id);
    if (projected === undefined) return [];
    return Object.entries({
      evidence_count: projected.evidenceCount,
      violation_count: projected.violationCount,
      applied_count: projected.appliedCount,
      sources: projected.sources,
    }).flatMap(([field, expected]) => {
      if (!Object.hasOwn(document.frontmatter, field)) return [];
      const actual = document.frontmatter[field];
      return canonicalizeJson(actual) === canonicalizeJson(expected)
        ? []
        : [{ actual, expected, field, path: document.path }];
    });
  });
}

function derivedCountsCheck(
  repositoryRoot: string,
  mismatches: readonly DerivedMismatch[],
  repository: string,
): DoctorCheck {
  const [first] = mismatches;
  return first === undefined
    ? {
        id: "canonical.derived_counts",
        message:
          "Any explicitly stored derived metadata agrees with canonical events.",
        path: repositoryRoot,
        status: "pass",
      }
    : {
        details: { mismatches },
        id: "canonical.derived_counts",
        message: "Stored derived metadata differs from event-derived values.",
        path: join(repositoryRoot, first.path),
        remedy: `Run repo-knowledge reconcile ${repository} --write-derived-metadata after reviewing canonical events.`,
        status: "warn",
      };
}

function evidencePath(
  capture: ReadOnlyCanonicalStateCapture,
  evidence: KnowledgeEvidence,
): string | undefined {
  return capture.records.find((entry) => {
    const payload = asOptionalObject(entry.record.payload);
    return payload?.evidence_id === evidence.evidence_id;
  })?.targetPath;
}
