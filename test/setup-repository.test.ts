import { access, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { RepoKnowledgeConfigSchema } from "../src/domain-schemas.js";
import type { GhRunnerLike } from "../src/gh-runner.js";
import { GitRemoteError } from "../src/git-remote.js";
import { repositoryStorageId } from "../src/repository-registry.js";
import { RepositoryResolver } from "../src/repository-resolver.js";
import { resolveSetupRepository } from "../src/setup-repository.js";
import type { GuidedSetupRequest } from "../src/setup-service.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { force: true, recursive: true })),
  );
});

describe("resolveSetupRepository", () => {
  it("takes the workspace's origin and keeps the workspace path", async () => {
    const { root, resolve, workspacePath } = await setup("owner/repository");

    await expect(resolve({ workspacePath })).resolves.toEqual({
      absolutePath: storedAt(root, "R_owner/repository"),
      aliases: [],
      currentName: "owner/repository",
      path: `repos/${repositoryStorageId("R_owner/repository")}`,
      repoId: "R_owner/repository",
      source: "tool-workspace",
      workspacePath,
    });
  });

  it("names the request as the source when it matches the origin", async () => {
    const { resolve, workspacePath } = await setup("owner/repository");

    await expect(
      resolve({ repo: "owner/repository", workspacePath }),
    ).resolves.toMatchObject({ source: "tool-repo", workspacePath });
  });

  it("records the asked-for name as an alias of a renamed repository", async () => {
    const { resolve } = await setup(null, { "old/name": "new/name" });

    await expect(resolve({ repo: "old/name" })).resolves.toMatchObject({
      aliases: ["old/name"],
      currentName: "new/name",
    });
  });

  it("sets up a named repository from a directory with no origin", async () => {
    const { resolve } = await setup(null);

    const resolved = await resolve({ repo: "owner/repository" });

    expect(resolved).toMatchObject({
      currentName: "owner/repository",
      source: "tool-repo",
    });
    expect(resolved).not.toHaveProperty("workspacePath");
  });

  it("requires an origin when only the directory says what to set up", async () => {
    const { resolve } = await setup(null);

    await expect(resolve({})).rejects.toBeInstanceOf(GitRemoteError);
  });

  it("requires an origin in a workspace that was asked for", async () => {
    const { resolve, workspacePath } = await setup(null);

    await expect(
      resolve({ repo: "owner/repository", workspacePath }),
    ).rejects.toBeInstanceOf(GitRemoteError);
  });

  it("does not hide a failure other than a missing origin", async () => {
    const { resolve } = await setup(new Error("disk failure"));

    await expect(resolve({ repo: "owner/repository" })).rejects.toThrow(
      "disk failure",
    );
  });

  it("stores neither repository when the request and origin differ", async () => {
    const { root, resolve, workspacePath } = await setup("owner/repository");

    await expect(
      resolve({ repo: "other/repository", workspacePath }),
    ).rejects.toMatchObject({
      code: "SETUP_REPOSITORY_MISMATCH",
      details: {
        requested_repo_id: "R_other/repository",
        workspace_repo_id: "R_owner/repository",
      },
      message: expect.stringContaining(
        "requested repository other/repository does not match workspace remote owner/repository",
      ),
    });
    await expect(access(join(root, "repositories.json"))).rejects.toMatchObject(
      { code: "ENOENT" },
    );
  });
});

/** `origin` is the workspace's repository, or why it cannot be read. */
async function setup(
  origin: Error | string | null,
  renames: Readonly<Record<string, string>> = {},
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "rkm-setup-repo-")));
  roots.push(root);
  const workspacePath = join(root, "workspace");
  await mkdir(workspacePath, { mode: 0o700 });
  return {
    resolve: (request: GuidedSetupRequest) =>
      resolveSetupRepository(request, {
        createResolver: (registry) =>
          new RepositoryResolver({
            config: RepoKnowledgeConfigSchema.parse({}),
            cwd: workspacePath,
            ghRunner: namingRunner(renames),
            registry,
          }),
        cwd: workspacePath,
        gitRemoteReader: {
          async readOrigin() {
            if (origin === null)
              throw new GitRemoteError("GIT_REMOTE_UNAVAILABLE", "no origin");
            if (origin instanceof Error) throw origin;
            return `https://github.com/${origin}.git`;
          },
        },
        storageRoot: root,
      }),
    root,
    workspacePath,
  };
}

function storedAt(root: string, repoId: string): string {
  return join(root, "repos", repositoryStorageId(repoId));
}

/** Answers every repository lookup, following the given renames. */
function namingRunner(renames: Readonly<Record<string, string>>): GhRunnerLike {
  return {
    async run(args) {
      const value = (name: string) =>
        args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
      const asked = `${value("owner")}/${value("name")}`;
      const nameWithOwner = renames[asked] ?? asked;
      const repository = { id: `R_${nameWithOwner}`, nameWithOwner };
      return { stderr: "", stdout: JSON.stringify({ data: { repository } }) };
    },
  };
}
