import { join } from "node:path";

import type { RepoKnowledgeConfig } from "./domain-schemas.js";
import type { GhRunnerLike } from "./gh-runner.js";
import {
  GitRemoteError,
  parseGitHubRemoteUrl,
  type GitRemoteReader,
} from "./git-remote.js";
import {
  RepositoryRegistry,
  repositoryStorageId,
} from "./repository-registry.js";
import {
  RepositoryResolver,
  resolveAllowedWorkspacePath,
  type RepositoryResolution,
} from "./repository-resolver.js";
import { GuidedSetupError, type GuidedSetupRequest } from "./setup-service.js";

/** Registers the repository setup is asked for, or its workspace's origin. */
export async function resolveSetupRepository(
  request: GuidedSetupRequest,
  config: RepoKnowledgeConfig,
  options: {
    readonly cwd: string;
    readonly ghRunner: GhRunnerLike;
    readonly gitRemoteReader: GitRemoteReader;
    readonly storageRoot: string;
  },
): Promise<RepositoryResolution> {
  const registry = new RepositoryRegistry(options.storageRoot);
  const { remoteRepository, workspacePath } = await readSetupWorkspace(
    request,
    options,
  );
  const resolver = new RepositoryResolver({
    allowedWorkspaceRoots: workspacePath === undefined ? [] : [workspacePath],
    config,
    cwd: options.cwd,
    ghRunner: options.ghRunner,
    gitRemoteReader: options.gitRemoteReader,
    registry: unsavedRegistry(options.storageRoot),
  });
  const explicit =
    request.repo === undefined
      ? null
      : await resolver.resolve({ repo: request.repo });
  const remote =
    remoteRepository === undefined
      ? null
      : await resolver.resolve({ repo: remoteRepository });
  const resolved = matchingRepository(explicit, remote);
  const registered = await registry.register({
    aliases: resolved.aliases,
    currentName: resolved.currentName,
    repoId: resolved.repoId,
  });
  return {
    ...registered,
    source: explicit === null ? "tool-workspace" : resolved.source,
    ...(workspacePath === undefined ? {} : { workspacePath }),
  };
}

/** An explicit repository may be set up from a directory with no origin. */
async function readSetupWorkspace(
  request: GuidedSetupRequest,
  options: {
    readonly cwd: string;
    readonly gitRemoteReader: GitRemoteReader;
  },
): Promise<{
  readonly remoteRepository?: string;
  readonly workspacePath?: string;
}> {
  const candidate = request.workspacePath ?? options.cwd;
  try {
    const workspacePath = await resolveAllowedWorkspacePath(candidate, [
      candidate,
    ]);
    const remoteRepository = parseGitHubRemoteUrl(
      await options.gitRemoteReader.readOrigin(workspacePath),
    );
    return { remoteRepository, workspacePath };
  } catch (error) {
    const implicitWorkspaceWithoutRemote =
      request.workspacePath === undefined &&
      request.repo !== undefined &&
      error instanceof GitRemoteError;
    if (!implicitWorkspaceWithoutRemote) throw error;
    return {};
  }
}

/** Resolves identities without storing them until the user's pick is known. */
function unsavedRegistry(
  storageRoot: string,
): Pick<RepositoryRegistry, "register"> {
  return {
    async register(discovered) {
      const path = `repos/${repositoryStorageId(discovered.repoId)}`;
      return {
        absolutePath: join(storageRoot, path),
        aliases: [...(discovered.aliases ?? [])],
        currentName: discovered.currentName,
        path,
        repoId: discovered.repoId,
      };
    },
  };
}

function matchingRepository(
  explicit: RepositoryResolution | null,
  remote: RepositoryResolution | null,
): RepositoryResolution {
  if (
    explicit !== null &&
    remote !== null &&
    explicit.repoId !== remote.repoId
  ) {
    throw new GuidedSetupError(
      "SETUP_REPOSITORY_MISMATCH",
      `requested repository ${explicit.currentName} does not match workspace remote ${remote.currentName}`,
      {
        requested_repo_id: explicit.repoId,
        workspace_repo_id: remote.repoId,
      },
    );
  }
  const resolved = explicit ?? remote;
  if (resolved === null) {
    throw new GuidedSetupError(
      "SETUP_REPOSITORY_MISMATCH",
      "setup requires an owner/name repository or a workspace with a GitHub origin",
    );
  }
  return resolved;
}
