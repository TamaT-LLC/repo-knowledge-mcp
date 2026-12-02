import { createHash } from "node:crypto";
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  stat,
  rename,
  unlink,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, parse, resolve } from "node:path";

import { sha256Jcs, sha256NormalizedJcs } from "./canonical.js";
import {
  RepoKnowledgeConfigSchema,
  RepositoryNameSchema,
  TrustConfigSchema,
  type RepoKnowledgeConfig,
  type TrustConfig,
} from "./domain-schemas.js";
import { createDomainId } from "./ids.js";
import { withPosixFileLock } from "./posix-file-lock.js";

export const DEFAULT_CONFIG_FILE_NAME = "config.json";

export type ConfigErrorCode =
  | "CONFIG_CONFLICT"
  | "CONFIG_INVALID"
  | "CONFIG_IO_ERROR"
  | "CONFIG_PATH_UNSAFE"
  | "UNSUPPORTED_PLATFORM";

export class RepoKnowledgeConfigError extends Error {
  constructor(
    readonly code: ConfigErrorCode,
    readonly path: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(`${code}: ${path}: ${message}`, options);
    this.name = "RepoKnowledgeConfigError";
  }
}

export interface EffectiveRepositoryPolicy {
  readonly allowCloudTransmission: boolean;
  readonly allowCloudMergeClassification: boolean;
}

/** Effective route switches plus the raw consent settings that determine them. */
export interface RepositoryTransmissionState {
  readonly host_assisted: boolean;
  readonly merge_classifier: boolean;
  readonly provider: boolean;
  readonly global_defaults: {
    readonly merge_classifier: boolean;
    readonly provider: boolean;
  };
  readonly repository_overrides: {
    readonly merge_classifier: boolean | null;
    readonly provider: boolean | null;
  };
}

export interface InitializedStorage {
  readonly config: RepoKnowledgeConfig;
  readonly configPath: string;
  readonly rootPath: string;
}

export interface UpdateRepoKnowledgeConfigOptions {
  readonly lockTimeoutMs?: number;
}

/** Validates unknown JSON-compatible input and applies all safe defaults. */
export function parseRepoKnowledgeConfig(
  value: unknown,
  path = "<config>",
): RepoKnowledgeConfig {
  const result = RepoKnowledgeConfigSchema.safeParse(value);
  if (result.success) return result.data;

  throw new RepoKnowledgeConfigError(
    "CONFIG_INVALID",
    path,
    formatConfigIssues(result.error.issues),
    { cause: result.error },
  );
}

/**
 * Config validation issues as `location: message` pairs. Only locations and
 * messages are included, never the offending values.
 */
export function formatConfigIssues(
  issues: readonly {
    readonly message: string;
    readonly path: readonly PropertyKey[];
  }[],
): string {
  return issues
    .map((issue) => {
      const location =
        issue.path.length === 0 ? "<root>" : issue.path.map(String).join(".");
      return `${location}: ${issue.message}`;
    })
    .join("; ");
}

/** Loads and strictly validates a UTF-8 JSON config file. */
export async function loadRepoKnowledgeConfig(
  configPath: string,
): Promise<RepoKnowledgeConfig> {
  const absolutePath = resolve(configPath);
  let bytes: Buffer;
  try {
    await assertRegularFile(absolutePath);
    bytes = await readFile(absolutePath);
  } catch (error) {
    if (error instanceof RepoKnowledgeConfigError) throw error;
    throw new RepoKnowledgeConfigError(
      "CONFIG_IO_ERROR",
      absolutePath,
      errorMessage(error),
      { cause: error },
    );
  }

  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    throw new RepoKnowledgeConfigError(
      "CONFIG_INVALID",
      absolutePath,
      "file is not valid UTF-8",
      { cause: error },
    );
  }

  let value: unknown;
  try {
    value = JSON.parse(source) as unknown;
  } catch (error) {
    throw new RepoKnowledgeConfigError(
      "CONFIG_INVALID",
      absolutePath,
      "file is not valid JSON",
      { cause: error },
    );
  }

  return parseRepoKnowledgeConfig(value, absolutePath);
}

/** Like loadRepoKnowledgeConfig, but a missing file reads as no config. */
export async function loadRepoKnowledgeConfigIfPresent(
  configPath: string,
): Promise<RepoKnowledgeConfig | null> {
  try {
    return await loadRepoKnowledgeConfig(configPath);
  } catch (error) {
    if (
      error instanceof RepoKnowledgeConfigError &&
      error.code === "CONFIG_IO_ERROR" &&
      hasErrorCode(error.cause, "ENOENT")
    ) {
      return null;
    }
    throw error;
  }
}

/** Computes the repository-specific cloud transmission policy. */
export function resolveRepositoryPolicy(
  config: RepoKnowledgeConfig,
  repository: string,
): EffectiveRepositoryPolicy {
  const normalizedConfig = RepoKnowledgeConfigSchema.parse(config);
  const normalizedRepository = RepositoryNameSchema.parse(repository);
  return {
    allowCloudMergeClassification:
      normalizedConfig.repoPolicies[normalizedRepository]
        ?.allowCloudMergeClassification ??
      normalizedConfig.mergeClassifier.allowCloudTransmission,
    allowCloudTransmission:
      normalizedConfig.repoPolicies[normalizedRepository]
        ?.allowCloudTransmission ?? normalizedConfig.llm.allowCloudTransmission,
  };
}

/** Reports the same repository policy used by provider and Jev execution. */
export function resolveRepositoryTransmissionState(
  config: RepoKnowledgeConfig,
  repository: string,
): RepositoryTransmissionState {
  const policy = resolveRepositoryPolicy(config, repository);
  const override = config.repoPolicies[RepositoryNameSchema.parse(repository)];
  return {
    host_assisted:
      config.hostAssistedDistillation.enabled &&
      config.hostAssistedDistillation.allowReviewContentTransmission,
    merge_classifier:
      config.mergeClassifier.mode === "jev" &&
      policy.allowCloudMergeClassification,
    provider: config.llm.mode !== "disabled" && policy.allowCloudTransmission,
    global_defaults: {
      merge_classifier: config.mergeClassifier.allowCloudTransmission,
      provider: config.llm.allowCloudTransmission,
    },
    repository_overrides: {
      merge_classifier: override?.allowCloudMergeClassification ?? null,
      provider: override?.allowCloudTransmission ?? null,
    },
  };
}

/** Hashes the exact prompt bytes using the persistent hash notation. */
export function computePromptDigest(value: Uint8Array | string): string {
  return prefixedSha256(value);
}

/** Hashes a JSON schema using RFC 8785 canonical JSON. */
export function computeOutputSchemaDigest(value: unknown): string {
  return `sha256:${sha256Jcs(value)}`;
}

/** Hashes a normalized effective trust policy independent of set order. */
export function computeTrustPolicyDigest(value: TrustConfig): string {
  const trust = TrustConfigSchema.parse(value);
  return `sha256:${sha256NormalizedJcs(trust)}`;
}

/**
 * Creates the private storage root and an atomic default config when absent.
 * Existing config bytes are never overwritten; permissions are tightened.
 */
export async function initializeStorage(
  storageRoot: string,
  initialConfig: unknown = {},
): Promise<InitializedStorage> {
  assertSupportedPlatform();
  const rootPath = resolveStorageRoot(storageRoot);
  const configPath = join(rootPath, DEFAULT_CONFIG_FILE_NAME);
  const config = parseRepoKnowledgeConfig(initialConfig, configPath);

  await ensurePrivateDirectory(rootPath);
  await createPrivateFileIfMissing(configPath, serializeConfig(config));
  await assertRegularFile(configPath);
  await chmod(configPath, 0o600);

  return {
    config: await loadRepoKnowledgeConfig(configPath),
    configPath,
    rootPath,
  };
}

/** An empty home would silently resolve to the cwd; reads and writes reject it. */
export function assertExplicitStorageRoot(storageRoot: string): void {
  if (storageRoot.trim().length === 0) {
    throw new RepoKnowledgeConfigError(
      "CONFIG_PATH_UNSAFE",
      storageRoot,
      "storage root must be explicit",
    );
  }
}

/**
 * Validate a configured home before accessing its private stores. The
 * broad-directory guard protects permission changes, so read-only callers
 * use assertExplicitStorageRoot alone.
 */
export function resolveStorageRoot(storageRoot: string): string {
  assertExplicitStorageRoot(storageRoot);
  const rootPath = resolve(storageRoot);
  assertSafeStorageRoot(rootPath);
  return rootPath;
}

/** Atomically updates a validated config while preserving private permissions. */
export async function updateRepoKnowledgeConfig(
  configPath: string,
  update: (current: RepoKnowledgeConfig) => unknown,
  options: UpdateRepoKnowledgeConfigOptions = {},
): Promise<RepoKnowledgeConfig> {
  const absolutePath = resolve(configPath);
  const lockPath = `${absolutePath}.lock`;
  return withPosixFileLock(
    lockPath,
    options.lockTimeoutMs ?? 5_000,
    async () => {
      await assertRegularFile(absolutePath);
      const previousBytes = await readFile(absolutePath);
      const previous = await loadRepoKnowledgeConfig(absolutePath);
      const next = parseRepoKnowledgeConfig(update(previous), absolutePath);
      const nextBytes = serializeConfig(next);
      if (previousBytes.equals(nextBytes)) {
        await chmod(absolutePath, 0o600);
        return next;
      }

      const temporaryPath = join(
        dirname(absolutePath),
        `.${basename(absolutePath)}.${createDomainId("transaction")}.tmp`,
      );
      try {
        await writePrivateFile(temporaryPath, nextBytes);
        const currentBytes = await readFile(absolutePath);
        if (!currentBytes.equals(previousBytes)) {
          throw new RepoKnowledgeConfigError(
            "CONFIG_CONFLICT",
            absolutePath,
            "config changed while setup was preparing an update",
          );
        }
        await rename(temporaryPath, absolutePath);
        await chmod(absolutePath, 0o600);
        await syncDirectory(dirname(absolutePath));
      } catch (error) {
        if (error instanceof RepoKnowledgeConfigError) throw error;
        throw new RepoKnowledgeConfigError(
          "CONFIG_IO_ERROR",
          absolutePath,
          errorMessage(error),
          { cause: error },
        );
      } finally {
        await unlink(temporaryPath).catch((error: unknown) => {
          if (!hasErrorCode(error, "ENOENT")) throw error;
        });
      }
      return loadRepoKnowledgeConfig(absolutePath);
    },
  );
}

function serializeConfig(config: RepoKnowledgeConfig): Buffer {
  return Buffer.from(`${JSON.stringify(config, null, 2)}\n`, "utf8");
}

function prefixedSha256(value: Uint8Array | string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function assertSupportedPlatform(): void {
  if (process.platform !== "darwin" && process.platform !== "linux") {
    throw new RepoKnowledgeConfigError(
      "UNSUPPORTED_PLATFORM",
      process.platform,
      "M1 storage supports macOS and Linux",
    );
  }
}

/** Compare filesystem identities so aliases of protected directories are rejected. */
export async function assertPrivateDirectoryIdentity(
  path: string,
  directory: { dev: number; ino: number },
) {
  for (const broad of ["/", homedir(), process.cwd()]) {
    const protectedDirectory = await stat(broad).catch((error: unknown) => {
      if (!hasErrorCode(error, "ENOENT")) throw error;
    });
    if (
      protectedDirectory?.dev === directory.dev &&
      protectedDirectory.ino === directory.ino
    )
      throw new RepoKnowledgeConfigError(
        "CONFIG_PATH_UNSAFE",
        path,
        "refusing to change permissions on a broad directory",
      );
  }
}

function assertSafeStorageRoot(path: string): void {
  const forbiddenRoots = new Set([
    parse(path).root,
    resolve(homedir()),
    resolve(process.cwd()),
  ]);
  if (forbiddenRoots.has(path)) {
    throw new RepoKnowledgeConfigError(
      "CONFIG_PATH_UNSAFE",
      path,
      "refusing to change permissions on a broad directory",
    );
  }
}

export async function ensurePrivateDirectory(path: string): Promise<void> {
  try {
    await mkdir(path, { mode: 0o700, recursive: true });
    const status = await lstat(path);
    if (status.isSymbolicLink() || !status.isDirectory()) {
      throw new RepoKnowledgeConfigError(
        "CONFIG_PATH_UNSAFE",
        path,
        "storage root must be a real directory",
      );
    }
    await assertPrivateDirectoryIdentity(path, status);
    await chmod(path, 0o700);
  } catch (error) {
    if (error instanceof RepoKnowledgeConfigError) throw error;
    throw new RepoKnowledgeConfigError(
      "CONFIG_IO_ERROR",
      path,
      errorMessage(error),
      { cause: error },
    );
  }
}

async function assertRegularFile(path: string): Promise<void> {
  const status = await lstat(path);
  if (status.isSymbolicLink() || !status.isFile()) {
    throw new RepoKnowledgeConfigError(
      "CONFIG_PATH_UNSAFE",
      path,
      "config must be a regular file, not a symlink",
    );
  }
}

async function createPrivateFileIfMissing(
  targetPath: string,
  content: Uint8Array,
): Promise<void> {
  const directory = dirname(targetPath);
  const temporaryPath = join(
    directory,
    `.${basename(targetPath)}.${createDomainId("transaction")}.tmp`,
  );
  let handle: Awaited<ReturnType<typeof open>> | undefined;

  try {
    handle = await open(temporaryPath, "wx", 0o600);
    await handle.writeFile(content);
    await handle.sync();
    await handle.close();
    handle = undefined;

    try {
      await link(temporaryPath, targetPath);
    } catch (error) {
      if (!hasErrorCode(error, "EEXIST")) throw error;
    }
    await unlink(temporaryPath);
    await syncDirectory(directory);
  } catch (error) {
    throw new RepoKnowledgeConfigError(
      "CONFIG_IO_ERROR",
      targetPath,
      errorMessage(error),
      { cause: error },
    );
  } finally {
    await handle?.close().catch(() => undefined);
    await unlink(temporaryPath).catch((error: unknown) => {
      if (!hasErrorCode(error, "ENOENT")) throw error;
    });
  }
}

async function writePrivateFile(
  path: string,
  content: Uint8Array,
): Promise<void> {
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function hasErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
