import type { Stats } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";

import { compareCodeUnits } from "../canonical.js";
import type { RepoKnowledgeConfig } from "../domain-schemas.js";
import { hasErrorCode } from "../error-code.js";
import { parseGitHubRemoteUrl, type GitRemoteReader } from "../git-remote.js";
import type { GhRunnerLike } from "../gh-runner.js";
import { splitRepositoryName } from "../repository-name.js";
import { repositoryStorageId } from "../repository-registry.js";
import {
  RESOLVE_REPOSITORY_GRAPHQL,
  parseRepositoryName,
  resolveAllowedWorkspacePath,
} from "../repository-resolver.js";
import type { DoctorCheck, DoctorInspection } from "./report-builder.js";
import {
  asObject,
  decodeUtf8,
  errorCode,
  errorMessage,
  ghErrorCode,
  objectProperty,
  octal,
  parseJsonObject,
  stringArrayProperty,
  stringProperty,
} from "./util.js";

const DOCTOR_GRAPHQL_QUERY = "query RepoKnowledgeDoctor { viewer { login } }";

export interface GithubHealth {
  readonly auth: boolean;
  readonly cli: boolean;
  readonly graphql: boolean;
}

export interface GithubRepositoryIdentity {
  readonly currentName: string;
  readonly repoId: string;
}

interface RegistryEntry {
  readonly aliases: readonly string[];
  readonly currentName: string;
  readonly path: string;
}

export interface RegistryInspection {
  readonly entries: ReadonlyMap<string, RegistryEntry>;
  readonly path: string;
}

/** Runs the gh checks in order; a failure makes the later ones skip. */
export async function inspectGithub(
  ghRunner: GhRunnerLike,
): Promise<DoctorInspection<GithubHealth>> {
  const cli = await checkGithubCli(ghRunner);
  if (cli.status !== "pass") {
    return {
      checks: [
        cli,
        {
          id: "github.auth",
          message:
            "Authentication check was skipped because gh is unavailable.",
          status: "warn",
        },
        {
          id: "github.graphql",
          message: "GraphQL check was skipped because gh is unavailable.",
          status: "warn",
        },
      ],
      value: { auth: false, cli: false, graphql: false },
    };
  }
  const auth = await checkGithubAuth(ghRunner);
  if (auth.status !== "pass") {
    return {
      checks: [
        cli,
        auth,
        {
          id: "github.graphql",
          message:
            "GraphQL check was skipped because gh authentication failed.",
          status: "warn",
        },
      ],
      value: { auth: false, cli: true, graphql: false },
    };
  }
  const graphql = await checkGithubGraphql(ghRunner);
  return {
    checks: [cli, auth, graphql],
    value: { auth: true, cli: true, graphql: graphql.status === "pass" },
  };
}

async function checkGithubCli(ghRunner: GhRunnerLike): Promise<DoctorCheck> {
  try {
    await ghRunner.run(["--version"]);
    return {
      id: "github.cli",
      message: "GitHub CLI is installed and executable.",
      status: "pass",
    };
  } catch (error) {
    return {
      details: { error: ghErrorCode(error) },
      id: "github.cli",
      message: "GitHub CLI could not be executed.",
      remedy: "Install gh and ensure it is available on PATH.",
      status: "fail",
    };
  }
}

async function checkGithubAuth(ghRunner: GhRunnerLike): Promise<DoctorCheck> {
  try {
    await ghRunner.run(["auth", "status"]);
    return {
      id: "github.auth",
      message: "GitHub CLI authentication is valid.",
      status: "pass",
    };
  } catch (error) {
    return {
      details: { error: ghErrorCode(error) },
      id: "github.auth",
      message: "GitHub CLI is not authenticated for API access.",
      remedy: "Run gh auth login, then verify with gh auth status.",
      status: "fail",
    };
  }
}

async function checkGithubGraphql(
  ghRunner: GhRunnerLike,
): Promise<DoctorCheck> {
  try {
    const result = await ghRunner.run([
      "api",
      "graphql",
      "-f",
      `query=${DOCTOR_GRAPHQL_QUERY}`,
    ]);
    const data = objectProperty(parseJsonObject(result.stdout), "data");
    const viewer = objectProperty(data, "viewer");
    if (typeof viewer.login !== "string" || viewer.login.length === 0) {
      throw new TypeError("viewer.login was absent");
    }
    return {
      details: { login: viewer.login },
      id: "github.graphql",
      message: "GitHub GraphQL connectivity succeeded.",
      status: "pass",
    };
  } catch (error) {
    return {
      details: { error: ghErrorCode(error) },
      id: "github.graphql",
      message: "GitHub GraphQL could not be queried or returned invalid data.",
      remedy:
        "Check network access and gh token scopes, then run gh api graphql manually.",
      status: "fail",
    };
  }
}

export async function inspectRegistry(
  storageRoot: string,
): Promise<DoctorInspection<RegistryInspection | null>> {
  const path = join(storageRoot, "repositories.json");
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (error) {
    return unreadRegistry(path, error);
  }
  try {
    const entries = parseRegistryEntries(bytes);
    assertPrivateRegistryFile(await lstat(path));
    return {
      checks: [
        {
          details: { repositories: entries.size },
          id: "repository.registry",
          message: "Repository registry is valid and private.",
          path,
          status: "pass",
        },
      ],
      value: { entries, path },
    };
  } catch (error) {
    return {
      checks: [
        {
          details: { error: errorMessage(error) },
          id: "repository.registry",
          message: "Repository registry is invalid.",
          path,
          remedy:
            "Restore repositories.json from a trusted backup; doctor will not rewrite registry identity.",
          status: "fail",
        },
      ],
      value: null,
    };
  }
}

/** A registry that does not exist yet is empty; any other failure is unusable. */
function unreadRegistry(
  path: string,
  error: unknown,
): DoctorInspection<RegistryInspection | null> {
  if (hasErrorCode(error, "ENOENT")) {
    return {
      checks: [
        {
          id: "repository.registry",
          message: "Repository registry does not exist yet.",
          path,
          remedy:
            "Run ingest or another repository-bound command to register the first repository.",
          status: "warn",
        },
      ],
      value: { entries: new Map(), path },
    };
  }
  return {
    checks: [
      {
        details: { error: errorCode(error) },
        id: "repository.registry",
        message: "Repository registry could not be read.",
        path,
        status: "fail",
      },
    ],
    value: null,
  };
}

function parseRegistryEntries(
  bytes: Buffer,
): ReadonlyMap<string, RegistryEntry> {
  const value = parseJsonObject(decodeUtf8(bytes));
  return new Map(
    Object.entries(objectProperty(value, "repositories"))
      .sort(([a], [b]) => compareCodeUnits(a, b))
      .map(([repoId, raw]) => [repoId, parseRegistryEntry(repoId, raw)]),
  );
}

function parseRegistryEntry(repoId: string, raw: unknown): RegistryEntry {
  if (repoId.length === 0) throw new TypeError("empty repository ID");
  const entry = asObject(raw);
  const currentName = parseRepositoryName(stringProperty(entry, "currentName"));
  const path = stringProperty(entry, "path");
  const aliases = stringArrayProperty(entry, "aliases").map((alias) =>
    parseRepositoryName(alias),
  );
  if (path !== `repos/${repositoryStorageId(repoId)}`) {
    throw new TypeError(`invalid storage path for ${repoId}`);
  }
  return { aliases, currentName, path };
}

function assertPrivateRegistryFile(metadata: Stats): void {
  const permission = metadata.mode & 0o777;
  if (!metadata.isFile() || metadata.isSymbolicLink() || permission !== 0o600) {
    throw new TypeError(
      `registry must be a mode-600 regular file, got ${octal(permission)}`,
    );
  }
}

interface DoctorTarget {
  readonly repo: string;
  readonly source: string;
}

export async function resolveDoctorTarget(
  selection: DoctorTargetSelection,
  config: RepoKnowledgeConfig | null,
  options: DoctorTargetOptions,
): Promise<DoctorInspection<string | null>> {
  try {
    const target = await selectDoctorTarget(selection, config, options);
    return target === null
      ? {
          checks: [
            {
              id: "repository.target",
              message: "No repository target was selected.",
              remedy:
                "Pass doctor owner/name or --workspace, or set defaultRepo in config.json.",
              status: "warn",
            },
          ],
          value: null,
        }
      : {
          checks: [
            {
              details: { ...target },
              id: "repository.target",
              message:
                "Repository target was resolved without changing registry state.",
              status: "pass",
            },
          ],
          value: target.repo,
        };
  } catch (error) {
    return {
      checks: [
        {
          details: { error: errorMessage(error) },
          id: "repository.target",
          message: "Repository remote or target could not be resolved safely.",
          remedy:
            "Use a configured workspace with a GitHub origin, or pass a strict owner/name repository.",
          status: "fail",
        },
      ],
      value: null,
    };
  }
}

interface DoctorTargetSelection {
  readonly repo?: string;
  readonly workspacePath?: string;
}

interface DoctorTargetOptions {
  readonly cwd: string;
  readonly gitRemoteReader: GitRemoteReader;
}

/** Explicit selections win over the configured default and workspace mapping. */
async function selectDoctorTarget(
  selection: DoctorTargetSelection,
  config: RepoKnowledgeConfig | null,
  options: DoctorTargetOptions,
): Promise<DoctorTarget | null> {
  if (selection.repo !== undefined) {
    return {
      repo: parseRepositoryName(selection.repo),
      source: "explicit repo",
    };
  }
  if (selection.workspacePath !== undefined) {
    if (config === null) {
      throw new TypeError("workspace resolution requires valid config");
    }
    const workspace = await resolveAllowedWorkspacePath(
      selection.workspacePath,
      Object.keys(config.workspaceMappings),
    );
    return {
      repo: parseGitHubRemoteUrl(
        await options.gitRemoteReader.readOrigin(workspace),
      ),
      source: `workspace ${workspace}`,
    };
  }
  if (config?.defaultRepo !== undefined) {
    return { repo: config.defaultRepo, source: "config defaultRepo" };
  }
  const mapped = config?.workspaceMappings[options.cwd];
  return mapped === undefined
    ? null
    : { repo: mapped, source: "current workspace mapping" };
}

export async function inspectGithubRepository(
  ghRunner: GhRunnerLike,
  health: GithubHealth,
  target: string | null,
): Promise<DoctorInspection<GithubRepositoryIdentity | null>> {
  if (target === null) {
    return skippedRepositoryIdentity("no target was selected");
  }
  if (!health.graphql) {
    return skippedRepositoryIdentity("GraphQL is unavailable");
  }
  try {
    const identity = await fetchRepositoryIdentity(ghRunner, target);
    return {
      checks: [
        {
          details: { repo: identity.currentName, repo_id: identity.repoId },
          id: "repository.identity",
          message: "Repository name and stable GitHub node ID resolved.",
          status: "pass",
        },
      ],
      value: identity,
    };
  } catch (error) {
    return {
      checks: [
        {
          details: { error: ghErrorCode(error), repo: target },
          id: "repository.identity",
          message: "Target repository was not accessible through GraphQL.",
          remedy:
            "Check repository spelling, access, SSO authorization, and gh token scopes.",
          status: "fail",
        },
      ],
      value: null,
    };
  }
}

function skippedRepositoryIdentity(reason: string): DoctorInspection<null> {
  return {
    checks: [
      {
        id: "repository.identity",
        message: `Repository ID check was skipped because ${reason}.`,
        status: "warn",
      },
    ],
    value: null,
  };
}

async function fetchRepositoryIdentity(
  ghRunner: GhRunnerLike,
  target: string,
): Promise<GithubRepositoryIdentity> {
  const { name, owner } = splitRepositoryName(target);
  const result = await ghRunner.run([
    "api",
    "graphql",
    "-f",
    `query=${RESOLVE_REPOSITORY_GRAPHQL}`,
    "-f",
    `owner=${owner}`,
    "-f",
    `name=${name}`,
  ]);
  const value = parseJsonObject(result.stdout);
  if (Array.isArray(value.errors) && value.errors.length > 0) {
    throw new TypeError("GitHub returned GraphQL errors");
  }
  const repository = objectProperty(
    objectProperty(value, "data"),
    "repository",
  );
  return {
    currentName: parseRepositoryName(
      stringProperty(repository, "nameWithOwner"),
    ),
    repoId: stringProperty(repository, "id"),
  };
}

export interface LocalRepository {
  readonly absolutePath: string;
  readonly currentName: string;
  readonly repoId: string;
}

/** How the target relates to the repositories that have local state. */
export type LocalRepositoryBinding =
  | { readonly kind: "ambiguous_name" }
  | {
      readonly kind: "bound";
      readonly entry: RegistryEntry;
      readonly repoId: string;
    }
  | {
      readonly githubRepoId: string;
      readonly kind: "identity_conflict";
      readonly registryRepoId: string;
    }
  | {
      readonly entry: RegistryEntry;
      readonly githubName: string;
      readonly kind: "renamed";
      readonly repoId: string;
    }
  | { readonly kind: "unregistered" };

export function resolveLocalBinding(
  entries: ReadonlyMap<string, RegistryEntry>,
  target: string | null,
  identity: GithubRepositoryIdentity | null,
): LocalRepositoryBinding {
  const matchesByName =
    target === null
      ? []
      : [...entries].filter(
          ([, entry]) =>
            entry.currentName === target || entry.aliases.includes(target),
        );
  if (matchesByName.length > 1) return { kind: "ambiguous_name" };
  const [repoIdByName, entryByName] = matchesByName[0] ?? [];
  if (
    identity !== null &&
    repoIdByName !== undefined &&
    repoIdByName !== identity.repoId
  ) {
    return {
      githubRepoId: identity.repoId,
      kind: "identity_conflict",
      registryRepoId: repoIdByName,
    };
  }
  const repoId = identity?.repoId ?? repoIdByName;
  const entry = identity === null ? entryByName : entries.get(identity.repoId);
  if (repoId === undefined || entry === undefined) {
    return { kind: "unregistered" };
  }
  return identity !== null && entry.currentName !== identity.currentName
    ? { entry, githubName: identity.currentName, kind: "renamed", repoId }
    : { entry, kind: "bound", repoId };
}

export function bindLocalRepository(
  registry: RegistryInspection | null,
  target: string | null,
  identity: GithubRepositoryIdentity | null,
  storageRoot: string,
): DoctorInspection<LocalRepository | null> {
  if (registry === null) {
    return {
      checks: [
        {
          id: "repository.local_state",
          message:
            "Local repository state could not be bound because registry is invalid.",
          status: "warn",
        },
      ],
      value: null,
    };
  }
  const binding = resolveLocalBinding(registry.entries, target, identity);
  const check = localBindingCheck(binding, registry.path, storageRoot);
  switch (binding.kind) {
    case "ambiguous_name":
    case "identity_conflict":
    case "unregistered":
      return { checks: [check], value: null };
    case "bound":
    case "renamed":
      return {
        checks: [check],
        value: {
          absolutePath: join(storageRoot, binding.entry.path),
          currentName: identity?.currentName ?? binding.entry.currentName,
          repoId: binding.repoId,
        },
      };
  }
}

function localBindingCheck(
  binding: LocalRepositoryBinding,
  registryPath: string,
  storageRoot: string,
): DoctorCheck {
  const id = "repository.local_state";
  switch (binding.kind) {
    case "ambiguous_name":
      return {
        id,
        message: "Repository name maps to multiple local repository IDs.",
        path: registryPath,
        remedy: "Restore an unambiguous repositories.json from backup.",
        status: "fail",
      };
    case "identity_conflict":
      return {
        details: {
          github_repo_id: binding.githubRepoId,
          registry_repo_id: binding.registryRepoId,
        },
        id,
        message: "Registry name binding conflicts with GitHub repository ID.",
        path: registryPath,
        remedy:
          "Do not reindex into this store; restore the correct registry or repository backup first.",
        status: "fail",
      };
    case "unregistered":
      return {
        id,
        message: "Repository has no local canonical store yet.",
        path: registryPath,
        remedy:
          "Run repo-knowledge ingest for this repository, then rerun doctor.",
        status: "warn",
      };
    case "renamed":
      return {
        details: {
          github_name: binding.githubName,
          registry_name: binding.entry.currentName,
        },
        id,
        message:
          "Registry uses an older repository name for the same stable ID.",
        path: registryPath,
        remedy:
          "Run a repository-bound ingest after confirming the rename; it will update aliases safely.",
        status: "warn",
      };
    case "bound":
      return {
        details: { repo: binding.entry.currentName, repo_id: binding.repoId },
        id,
        message:
          "Local canonical store is bound to the expected stable repository ID.",
        path: join(storageRoot, binding.entry.path),
        status: "pass",
      };
  }
}

export function skippedRepositoryChecks(): readonly DoctorCheck[] {
  return [
    "repository.permissions",
    "canonical.transactions",
    "canonical.files",
    "canonical.domain",
    "canonical.repo_identity",
    "canonical.orphan_evidence",
    "canonical.derived_counts",
    "sqlite.journal",
    "sqlite.projection",
  ].map((id) => ({
    id,
    message:
      "Check was skipped because no trustworthy local repository store was bound.",
    status: "warn",
  }));
}

export async function inspectRepositoryPermissions(
  repositoryRoot: string,
): Promise<DoctorCheck> {
  try {
    const metadata = await lstat(repositoryRoot);
    const permission = metadata.mode & 0o777;
    const valid =
      metadata.isDirectory() &&
      !metadata.isSymbolicLink() &&
      permission === 0o700;
    return valid
      ? {
          id: "repository.permissions",
          message: "Repository storage directory has mode 700.",
          path: repositoryRoot,
          status: "pass",
        }
      : {
          details: { mode: octal(permission) },
          id: "repository.permissions",
          message: "Repository storage must be a mode-700 real directory.",
          path: repositoryRoot,
          remedy: `Inspect ownership, remove symlinks, and run chmod 700 ${repositoryRoot}.`,
          status: "fail",
        };
  } catch (error) {
    return {
      details: { error: errorCode(error) },
      id: "repository.permissions",
      message: "Repository storage directory is missing or unreadable.",
      path: repositoryRoot,
      status: "fail",
    };
  }
}
