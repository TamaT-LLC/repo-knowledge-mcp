import type { Stats } from "node:fs";
import { lstat } from "node:fs/promises";
import { join } from "node:path";

import Database from "better-sqlite3";

import {
  DEFAULT_CONFIG_FILE_NAME,
  loadRepoKnowledgeConfig,
  resolveRepositoryPolicy,
} from "../config.js";
import type { RepoKnowledgeConfig } from "../domain-schemas.js";
import type { ResolvedTypeSafeCredential } from "../jev-client.js";
import { getLlmProviderDefinition } from "../llm-provider-config.js";
import type {
  LlmSubscriptionInspection,
  LlmSubscriptionInspectorLike,
} from "../subscription-cli-provider.js";
import type { DoctorCheck, DoctorInspection } from "./report-builder.js";
import {
  countFromRow,
  errorCode,
  errorMessage,
  isSupportedNodeVersion,
  octal,
  unsignedFilesystemType,
} from "./util.js";

const NETWORK_FILESYSTEM_TYPES = new Map<number, string>([
  [0x0000_6969, "NFS"],
  [0x0000_517b, "SMB"],
  [0xff53_4d42, "CIFS"],
  [0xfe53_4d42, "SMB2"],
  [0x5346_414f, "AFS"],
  [0x0102_1997, "9P"],
]);
const SYNCHRONIZED_PATH =
  /(?:^|[/\\])(?:Dropbox|Google Drive|Mobile Documents|OneDrive)(?:[/\\]|$)/iu;

/** Reports whether the supplied Node.js version and operating system are supported. */
export function checkRuntime(
  nodeVersion: string,
  platform: NodeJS.Platform,
): readonly DoctorCheck[] {
  const supportedPlatform = platform === "darwin" || platform === "linux";
  return [
    isSupportedNodeVersion(nodeVersion)
      ? {
          details: { version: nodeVersion },
          id: "runtime.node",
          message: "Node.js version is supported.",
          status: "pass",
        }
      : {
          details: { version: nodeVersion },
          id: "runtime.node",
          message: "Node.js must be 22.13 or newer in the 22 line, or 24+.",
          remedy: "Install a supported Node.js release and rerun doctor.",
          status: "fail",
        },
    supportedPlatform
      ? {
          details: { platform },
          id: "runtime.os",
          message: "Operating system is supported by the M1 storage model.",
          status: "pass",
        }
      : {
          details: { platform },
          id: "runtime.os",
          message: "M1 supports only macOS and Linux.",
          remedy: "Use repo-knowledge on macOS or Linux.",
          status: "fail",
        },
  ];
}

/** Checks route readiness using repository consent, or explicitly labeled global defaults. */
export async function checkTransmissionConfiguration(
  config: RepoKnowledgeConfig | null,
  subscriptionInspector: LlmSubscriptionInspectorLike,
  typesafeCredential: ResolvedTypeSafeCredential | null = null,
  repository: string | null = null,
): Promise<readonly DoctorCheck[]> {
  if (config === null) {
    return [
      "config.provider_transmission",
      "config.merge_classifier_transmission",
      "config.host_assisted_transmission",
    ].map((id) => ({
      id,
      message:
        "Transmission consent could not be checked without valid config.",
      status: "warn",
    }));
  }
  const consent = transmissionConsent(config, repository);
  return [
    withTransmissionConsent(
      mergeClassifierTransmissionCheck(
        config.mergeClassifier,
        consent.mergeClassifier.effective_consent,
        typesafeCredential,
      ),
      repository,
      consent.mergeClassifier,
    ),
    withTransmissionConsent(
      await providerTransmissionCheck(
        config.llm,
        consent.provider.effective_consent,
        subscriptionInspector,
      ),
      repository,
      consent.provider,
    ),
    withGlobalOnlyConsent(
      hostAssistedTransmissionCheck(config.hostAssistedDistillation),
      config.hostAssistedDistillation,
    ),
  ];
}

/** Where a route's consent comes from and whether it lets the route run. */
export interface TransmissionConsent {
  readonly global_consent: boolean;
  readonly repository_override: boolean | null;
  readonly effective_consent: boolean;
  readonly enabled: boolean;
}

export function transmissionConsent(
  config: RepoKnowledgeConfig,
  repository: string | null,
): {
  readonly mergeClassifier: TransmissionConsent;
  readonly provider: TransmissionConsent;
} {
  const policy =
    repository === null
      ? {
          allowCloudTransmission: config.llm.allowCloudTransmission,
          allowCloudMergeClassification:
            config.mergeClassifier.allowCloudTransmission,
        }
      : resolveRepositoryPolicy(config, repository);
  const overrides =
    repository === null ? undefined : config.repoPolicies[repository];
  return {
    mergeClassifier: {
      global_consent: config.mergeClassifier.allowCloudTransmission,
      repository_override: overrides?.allowCloudMergeClassification ?? null,
      effective_consent: policy.allowCloudMergeClassification,
      enabled:
        config.mergeClassifier.mode === "jev" &&
        policy.allowCloudMergeClassification,
    },
    provider: {
      global_consent: config.llm.allowCloudTransmission,
      repository_override: overrides?.allowCloudTransmission ?? null,
      effective_consent: policy.allowCloudTransmission,
      enabled: config.llm.mode !== "disabled" && policy.allowCloudTransmission,
    },
  };
}

function mergeClassifierTransmissionCheck(
  mergeClassifier: RepoKnowledgeConfig["mergeClassifier"],
  allowed: boolean,
  typesafeCredential: ResolvedTypeSafeCredential | null,
): DoctorCheck {
  if (mergeClassifier.mode === "provider" && allowed) {
    return {
      id: "config.merge_classifier_transmission",
      message:
        "Jev cloud consent is true while the provider merge classifier is selected.",
      remedy:
        "Set the applicable repoPolicies.<owner/name>.allowCloudMergeClassification or global mergeClassifier.allowCloudTransmission to false, or select Jev intentionally.",
      status: "warn",
    };
  }
  if (mergeClassifier.mode === "jev" && !allowed) {
    return {
      id: "config.merge_classifier_transmission",
      message:
        "Jev merge classification is configured but cloud transmission consent is false.",
      remedy:
        "Use provider mode, or review the applicable repoPolicies.<owner/name>.allowCloudMergeClassification override and global mergeClassifier.allowCloudTransmission consent.",
      status: "warn",
    };
  }
  if (mergeClassifier.mode === "jev" && typesafeCredential === null) {
    return {
      id: "config.merge_classifier_transmission",
      message: "Jev merge classification has no TypeSafe API credential.",
      remedy:
        "Set TYPESAFE_API_KEY or save the credential in the macOS Keychain, then rerun doctor.",
      status: "fail",
    };
  }
  return {
    details:
      mergeClassifier.mode === "jev"
        ? {
            credential: typesafeCredential?.source,
            minimum_same_confidence: mergeClassifier.minimumSameConfidence,
            model: mergeClassifier.model,
          }
        : { mode: "provider" },
    id: "config.merge_classifier_transmission",
    message:
      mergeClassifier.mode === "jev"
        ? "Jev merge classification has explicit consent, model, and API credential."
        : "Jev merge classification is safely disabled.",
    status: "pass",
  };
}

async function providerTransmissionCheck(
  provider: RepoKnowledgeConfig["llm"],
  allowed: boolean,
  subscriptionInspector: LlmSubscriptionInspectorLike,
): Promise<DoctorCheck> {
  if (provider.mode === "disabled") return disabledTransmissionCheck(allowed);
  const definition = getLlmProviderDefinition(provider.mode);
  if (!allowed) {
    return {
      id: "config.provider_transmission",
      message: `${definition.displayName} mode is configured but cloud transmission consent is false; provider calls remain disabled.`,
      remedy:
        "Either set mode to disabled, or review the applicable repoPolicies.<owner/name>.allowCloudTransmission override and global llm.allowCloudTransmission consent.",
      status: "warn",
    };
  }
  if (provider.model === null) {
    return {
      id: "config.provider_transmission",
      message: `Enabled ${definition.displayName} transmission has no configured model.`,
      remedy: "Set llm.model before running provider distillation.",
      status: "fail",
    };
  }
  return subscriptionLoginCheck(
    definition,
    await subscriptionInspector.inspect(provider.mode),
  );
}

function disabledTransmissionCheck(allowed: boolean): DoctorCheck {
  return allowed
    ? {
        id: "config.provider_transmission",
        message:
          "Cloud transmission consent is true while the provider mode is disabled.",
        remedy:
          "Set the applicable repoPolicies.<owner/name>.allowCloudTransmission or global llm.allowCloudTransmission to false, or configure mode and model intentionally.",
        status: "warn",
      }
    : {
        id: "config.provider_transmission",
        message: "Provider transmission is safely disabled.",
        status: "pass",
      };
}

function subscriptionLoginCheck(
  definition: ReturnType<typeof getLlmProviderDefinition>,
  subscription: LlmSubscriptionInspection,
): DoctorCheck {
  if (!subscription.cliAvailable) {
    return {
      id: "config.provider_transmission",
      message: `Enabled ${definition.displayName} transmission cannot find the ${definition.cliExecutable} CLI.`,
      remedy: `Install ${definition.displayName}, then run ${definition.loginCommand}.`,
      status: "fail",
    };
  }
  if (!subscription.authenticated) {
    return {
      id: "config.provider_transmission",
      message: `Enabled ${definition.displayName} transmission has no usable subscription login.`,
      remedy: `Run ${definition.loginCommand} and choose subscription sign-in, then rerun doctor.`,
      status: "fail",
    };
  }
  return {
    details: {
      authentication: subscription.method ?? "subscription",
      cli: definition.cliExecutable,
    },
    id: "config.provider_transmission",
    message: `${definition.displayName} mode, model, consent, and subscription login are coherent.`,
    status: "pass",
  };
}

function hostAssistedTransmissionCheck(
  host: RepoKnowledgeConfig["hostAssistedDistillation"],
): DoctorCheck {
  if (host.enabled !== host.allowReviewContentTransmission) {
    return {
      id: "config.host_assisted_transmission",
      message:
        "Host-assisted mode requires both enabled and allowReviewContentTransmission; review content remains unavailable.",
      remedy:
        "Set both host-assisted consent fields to false, or intentionally enable both after reviewing disclosure.",
      status: "warn",
    };
  }
  return {
    id: "config.host_assisted_transmission",
    message: host.enabled
      ? "Host-assisted transmission has both required opt-ins."
      : "Host-assisted transmission is safely disabled.",
    status: "pass",
  };
}

/** Adds consent provenance and the evaluated repository scope to a diagnostic check. */
function withTransmissionConsent(
  check: DoctorCheck,
  repository: string | null,
  consent: TransmissionConsent,
): DoctorCheck {
  return {
    ...check,
    details: { ...check.details, ...consent, repository },
    message:
      check.message +
      (repository === null
        ? " Global defaults only; no repository policy was evaluated."
        : ` Repository ${repository}: global consent ${String(consent.global_consent)}, repository override ${consent.repository_override === null ? "inherit" : String(consent.repository_override)}, effective consent ${String(consent.effective_consent)}.`),
  };
}

/** Annotates host-assisted diagnostics with their storage-wide consent scope. */
function withGlobalOnlyConsent(
  check: DoctorCheck,
  host: RepoKnowledgeConfig["hostAssistedDistillation"],
): DoctorCheck {
  return {
    ...check,
    details: {
      global_only: true,
      enabled: host.enabled && host.allowReviewContentTransmission,
    },
    message: `${check.message} Host-assisted consent is global-only for all repositories sharing this storage, including future repositories; there is no repository override. External-distillation opt-out does not disable normal approved-rule outputs to a connected MCP client.`,
  };
}

export function inspectSqliteFeatures(): DoctorCheck {
  const database = new Database(":memory:");
  try {
    database.exec(
      "CREATE VIRTUAL TABLE doctor_fts USING fts5(value, tokenize='trigram')",
    );
    database.prepare("INSERT INTO doctor_fts(value) VALUES (?)").run("doctor");
    const row = database
      .prepare(
        "SELECT count(*) AS count FROM doctor_fts WHERE doctor_fts MATCH ?",
      )
      .get('"doctor"');
    if (countFromRow(row) !== 1)
      throw new Error("trigram query returned no row");
    return {
      id: "sqlite.features",
      message: "SQLite FTS5 and the trigram tokenizer are available.",
      status: "pass",
    };
  } catch (error) {
    return {
      details: { error: errorMessage(error) },
      id: "sqlite.features",
      message: "SQLite FTS5 or the trigram tokenizer is unavailable.",
      remedy:
        "Use the supported prebuilt better-sqlite3 runtime for this Node.js version.",
      status: "fail",
    };
  } finally {
    database.close();
  }
}

/** The value says whether the storage root exists. */
export async function inspectStorage(
  storageRoot: string,
  filesystemTypeReader: (path: string) => Promise<bigint | number>,
): Promise<DoctorInspection<boolean>> {
  let metadata: Stats;
  try {
    metadata = await lstat(storageRoot);
  } catch (error) {
    return {
      checks: [
        {
          id: "storage.permissions",
          message: "Storage root does not exist or cannot be inspected.",
          path: storageRoot,
          remedy:
            "Run a normal repo-knowledge setup command to create private storage, then rerun doctor.",
          status: "fail",
          details: { error: errorCode(error) },
        },
        {
          id: "storage.local_filesystem",
          message:
            "Local-filesystem support could not be checked without storage.",
          path: storageRoot,
          status: "warn",
        },
      ],
      value: false,
    };
  }
  return {
    checks: [
      storagePermissionCheck(storageRoot, metadata),
      await storageFilesystemCheck(storageRoot, filesystemTypeReader),
    ],
    value: true,
  };
}

function storagePermissionCheck(
  storageRoot: string,
  metadata: Stats,
): DoctorCheck {
  const permission = metadata.mode & 0o777;
  const privateDirectory =
    metadata.isDirectory() &&
    !metadata.isSymbolicLink() &&
    permission === 0o700;
  return privateDirectory
    ? {
        id: "storage.permissions",
        message: "Storage root is a real directory with mode 700.",
        path: storageRoot,
        status: "pass",
      }
    : {
        details: { mode: octal(permission) },
        id: "storage.permissions",
        message: "Storage root must be a non-symlink directory with mode 700.",
        path: storageRoot,
        remedy: `Move storage to a private directory and run chmod 700 ${storageRoot}.`,
        status: "fail",
      };
}

async function storageFilesystemCheck(
  storageRoot: string,
  filesystemTypeReader: (path: string) => Promise<bigint | number>,
): Promise<DoctorCheck> {
  if (SYNCHRONIZED_PATH.test(storageRoot)) {
    return {
      id: "storage.local_filesystem",
      message: "Storage appears to be inside a synchronized filesystem path.",
      path: storageRoot,
      remedy:
        "Move REPO_KNOWLEDGE_HOME to a local, non-synchronized filesystem.",
      status: "fail",
    };
  }
  try {
    const type = unsignedFilesystemType(
      await filesystemTypeReader(storageRoot),
    );
    const networkName = NETWORK_FILESYSTEM_TYPES.get(type);
    return networkName === undefined
      ? {
          details: { filesystem_type: `0x${type.toString(16)}` },
          id: "storage.local_filesystem",
          message:
            "Storage is not on a recognized network filesystem or sync path.",
          path: storageRoot,
          status: "pass",
        }
      : {
          details: { filesystem: networkName },
          id: "storage.local_filesystem",
          message: `${networkName} storage is outside the M1 durability guarantee.`,
          path: storageRoot,
          remedy:
            "Move REPO_KNOWLEDGE_HOME to a local filesystem before writing canonical state.",
          status: "fail",
        };
  } catch (error) {
    return {
      details: { error: errorCode(error) },
      id: "storage.local_filesystem",
      message: "Filesystem type could not be determined.",
      path: storageRoot,
      remedy:
        "Confirm manually that storage is local and not NFS, SMB, Dropbox, iCloud, or another sync area.",
      status: "warn",
    };
  }
}

export async function inspectConfig(
  storageRoot: string,
): Promise<DoctorInspection<RepoKnowledgeConfig | null>> {
  const configPath = join(storageRoot, DEFAULT_CONFIG_FILE_NAME);
  let config: RepoKnowledgeConfig;
  try {
    config = await loadRepoKnowledgeConfig(configPath);
  } catch (error) {
    return {
      checks: [
        {
          details: { error: errorMessage(error) },
          id: "config.syntax",
          message: "Configuration could not be parsed safely.",
          path: configPath,
          remedy: `Fix ${configPath}; doctor does not rewrite invalid configuration.`,
          status: "fail",
        },
        {
          id: "config.permissions",
          message:
            "Config permissions were not trusted because parsing failed.",
          path: configPath,
          status: "warn",
        },
      ],
      value: null,
    };
  }
  return {
    checks: [
      {
        id: "config.syntax",
        message: "Configuration is valid and uses the supported schema.",
        path: configPath,
        status: "pass",
      },
      await configPermissionCheck(configPath),
    ],
    value: config,
  };
}

async function configPermissionCheck(configPath: string): Promise<DoctorCheck> {
  try {
    const metadata = await lstat(configPath);
    const permission = metadata.mode & 0o777;
    const valid =
      metadata.isFile() && !metadata.isSymbolicLink() && permission === 0o600;
    return valid
      ? {
          id: "config.permissions",
          message: "Config is a regular file with mode 600.",
          path: configPath,
          status: "pass",
        }
      : {
          details: { mode: octal(permission) },
          id: "config.permissions",
          message: "Config must be a non-symlink regular file with mode 600.",
          path: configPath,
          remedy: `Replace any symlink and run chmod 600 ${configPath}.`,
          status: "fail",
        };
  } catch (error) {
    return {
      details: { error: errorCode(error) },
      id: "config.permissions",
      message: "Config permissions could not be inspected.",
      path: configPath,
      status: "fail",
    };
  }
}
