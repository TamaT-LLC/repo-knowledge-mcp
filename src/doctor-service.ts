import { GlobalStore } from "./global-store.js";
import { statfs } from "node:fs/promises";
import { resolve } from "node:path";

import {
  bindLocalRepository,
  inspectGithub,
  inspectGithubRepository,
  inspectRegistry,
  inspectRepositoryPermissions,
  resolveDoctorTarget,
  type LocalRepository,
} from "./doctor/checks-github.js";
import {
  checkRuntime,
  checkTransmissionConfiguration,
  inspectConfig,
  inspectSqliteFeatures,
  inspectStorage,
} from "./doctor/checks-runtime.js";
import {
  inspectCanonicalState,
  inspectTransactions,
} from "./doctor/checks-canonical.js";
import { inspectConversationStore } from "./doctor/checks-conversations.js";
import { inspectSqliteProjection } from "./doctor/checks-projection.js";
import {
  DoctorReportBuilder,
  skippedChecks,
  type DoctorCheck,
  type DoctorCheckStatus,
  type DoctorInspection,
  type DoctorReport,
} from "./doctor/report-builder.js";
import { errorMessage } from "./doctor/util.js";
import { ExecaGitRemoteReader, type GitRemoteReader } from "./git-remote.js";
import type { GhRunnerLike } from "./gh-runner.js";
import {
  resolveTypeSafeCredential,
  type ResolvedTypeSafeCredential,
} from "./jev-client.js";
import {
  CliLlmSubscriptionInspector,
  type LlmSubscriptionInspectorLike,
} from "./subscription-cli-provider.js";

export type { DoctorCheck, DoctorCheckStatus, DoctorReport };

export interface DoctorRepositorySelection {
  readonly repo?: string;
  readonly workspacePath?: string;
}

export interface RepoKnowledgeDoctorLike {
  run(selection?: DoctorRepositorySelection): Promise<DoctorReport>;
}

export interface RepoKnowledgeDoctorOptions {
  readonly cwd?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly filesystemTypeReader?: (path: string) => Promise<bigint | number>;
  readonly ghRunner: GhRunnerLike;
  readonly gitRemoteReader?: GitRemoteReader;
  readonly llmSubscriptionInspector?: LlmSubscriptionInspectorLike;
  readonly nodeVersion?: string;
  readonly platform?: NodeJS.Platform;
  readonly storageRoot: string;
  readonly typesafeCredential?: ResolvedTypeSafeCredential | null;
}

/** Runs read-only installation, GitHub, canonical-state, and projection checks. */
export class RepoKnowledgeDoctor implements RepoKnowledgeDoctorLike {
  private readonly cwd: string;
  private readonly environment: Readonly<Record<string, string | undefined>>;
  private readonly filesystemTypeReader: (
    path: string,
  ) => Promise<bigint | number>;
  private readonly ghRunner: GhRunnerLike;
  private readonly gitRemoteReader: GitRemoteReader;
  private readonly llmSubscriptionInspector: LlmSubscriptionInspectorLike;
  private readonly nodeVersion: string;
  private readonly platform: NodeJS.Platform;
  private readonly storageRoot: string;
  private readonly typesafeCredential: ResolvedTypeSafeCredential | null;

  constructor(options: RepoKnowledgeDoctorOptions) {
    this.cwd = resolve(options.cwd ?? process.cwd());
    this.environment = options.environment ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.typesafeCredential =
      options.typesafeCredential !== undefined
        ? options.typesafeCredential
        : resolveTypeSafeCredential({
            environment: this.environment,
            ...(options.environment === undefined
              ? { platform: this.platform }
              : { platform: "linux" }),
          });
    this.filesystemTypeReader =
      options.filesystemTypeReader ??
      (async (path) => (await statfs(path, { bigint: true })).type);
    this.ghRunner = options.ghRunner;
    this.gitRemoteReader =
      options.gitRemoteReader ?? new ExecaGitRemoteReader();
    this.llmSubscriptionInspector =
      options.llmSubscriptionInspector ??
      new CliLlmSubscriptionInspector({
        ...(options.environment === undefined
          ? {}
          : { environment: options.environment }),
      });
    this.nodeVersion = options.nodeVersion ?? process.versions.node;
    this.storageRoot = resolve(options.storageRoot);
  }

  /** Resolves the diagnostic target before checking its effective transmission policy. */
  async run(selection: DoctorRepositorySelection = {}): Promise<DoctorReport> {
    const report = new DoctorReportBuilder();
    /** Records an inspection's checks and hands its value to the next step. */
    const record = <Value>(inspection: DoctorInspection<Value>): Value => {
      report.add(...inspection.checks);
      return inspection.value;
    };
    report.add(...checkRuntime(this.nodeVersion, this.platform));
    const storageExists = record(
      await inspectStorage(this.storageRoot, this.filesystemTypeReader),
    );
    report.add(await inspectGlobalStore(this.storageRoot));
    await inspectConversationStore(report, this.storageRoot);
    const config = storageExists
      ? record(await inspectConfig(this.storageRoot))
      : null;
    report.add(inspectSqliteFeatures());
    const github = record(await inspectGithub(this.ghRunner));
    const registry = storageExists
      ? record(await inspectRegistry(this.storageRoot))
      : null;
    const target = record(
      await resolveDoctorTarget(selection, config, {
        cwd: this.cwd,
        gitRemoteReader: this.gitRemoteReader,
      }),
    );
    const identity = record(
      await inspectGithubRepository(this.ghRunner, github, target),
    );
    const local = record(
      bindLocalRepository(registry, target, identity, this.storageRoot),
    );
    report.add(
      ...(await checkTransmissionConfiguration(
        config,
        this.llmSubscriptionInspector,
        this.typesafeCredential,
        identity?.currentName ?? local?.currentName ?? target,
      )),
    );
    if (local === null) report.add(...skippedRepositoryChecks());
    else await inspectLocalRepository(report, local);
    return report.build();
  }
}

/** Whether the personal global store is usable; its contents are not read. */
async function inspectGlobalStore(storageRoot: string): Promise<DoctorCheck> {
  const global = new GlobalStore(storageRoot);
  const path = global.reference.absolutePath;
  try {
    return {
      id: "global.store",
      status: "pass",
      path,
      message: (await global.exists())
        ? "Personal global store (rk:global) is present."
        : "Personal global store (rk:global) has not been created yet.",
    };
  } catch (error) {
    return {
      id: "global.store",
      status: "fail",
      path,
      message: errorMessage(error),
      remedy:
        "Make the global directory a real directory inside the storage root (not a symbolic link); `repo-knowledge add --global` creates an empty one",
    };
  }
}

/** Stands in for every check of `inspectLocalRepository`. */
export function skippedRepositoryChecks(): readonly DoctorCheck[] {
  return skippedChecks(
    [
      "repository.permissions",
      "canonical.transactions",
      "canonical.files",
      "canonical.domain",
      "canonical.repo_identity",
      "canonical.orphan_evidence",
      "canonical.derived_counts",
      "sqlite.journal",
      "sqlite.projection",
    ],
    "Check was skipped because no trustworthy local repository store was bound.",
  );
}

async function inspectLocalRepository(
  report: DoctorReportBuilder,
  { absolutePath, currentName, repoId }: LocalRepository,
): Promise<void> {
  report.add(await inspectRepositoryPermissions(absolutePath));
  await inspectTransactions(report, absolutePath, currentName);
  const canonical = await inspectCanonicalState(
    absolutePath,
    repoId,
    currentName,
  );
  report.add(
    ...canonical.checks,
    ...(await inspectSqliteProjection(
      absolutePath,
      canonical.value,
      repoId,
      currentName,
    )),
  );
}
