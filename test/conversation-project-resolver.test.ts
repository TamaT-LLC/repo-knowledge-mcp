import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { execa } from "execa";
import { afterEach, describe, expect, it } from "vitest";

import { createDefaultConversationIngestService } from "../src/conversation-ingest-runtime.js";
import {
  ConversationProjectResolver,
  createConversationGitReader,
} from "../src/conversation-project-resolver.js";
import { repository, tableGit } from "./support/conversation-ingest-fixture.js";

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { force: true, recursive: true });
  }
});

async function temporary(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "rk-conv-res-")));
  roots.push(root);
  return root;
}

const clock = () => new Date("2026-11-01T00:00:00.000Z");

function resolver(
  overrides: Partial<
    ConstructorParameters<typeof ConversationProjectResolver>[0]
  > = {},
) {
  return new ConversationProjectResolver({
    cache: null,
    clock,
    git: tableGit({}),
    repositories: [],
    workspaceMappings: {},
    ...overrides,
  });
}

describe("conversation project resolver", () => {
  it("uses the longest workspaceMappings prefix and the registry, case-insensitively", async () => {
    const subject = resolver({
      repositories: [repository("R_api", "Octo/API", ["octo/old-api"])],
      workspaceMappings: {
        "/work": "octo/monorepo",
        "/work/api": "octo/old-api",
        "relative/path": "octo/ignored",
      },
    });
    expect(await subject.resolve("/work/api/src")).toEqual({
      kind: "repository",
      name_with_owner: "Octo/API",
      repo_id: "R_api",
    });
    expect(await subject.resolve("/work/web")).toEqual({
      kind: "unregistered",
      name_with_owner: "octo/monorepo",
      repo_id: null,
    });
  });

  it("is unresolved for a vanished cwd and no_repository for an existing one (M4-AC-048)", async () => {
    const root = await temporary();
    const subject = resolver();
    expect(await subject.resolve(join(root, "gone"))).toMatchObject({
      kind: "unresolved",
    });
    expect(await subject.resolve(root)).toMatchObject({
      kind: "no_repository",
    });
    expect(await subject.resolve(null)).toMatchObject({ kind: "unresolved" });
    expect(subject.pendingCwds()).toEqual([join(root, "gone")]);
    expect(subject.cache.entries[root]).toEqual({
      kind: "no_repository",
      name_with_owner: null,
      resolved_at: "2026-11-01T00:00:00.000Z",
    });
  });

  it("falls back to the route cache and re-reads it against today's registry", async () => {
    const subject = resolver({
      cache: {
        entries: {
          "/gone/a": {
            kind: "unregistered",
            name_with_owner: "octo/a",
            resolved_at: "2026-10-01T00:00:00.000Z",
          },
          "/gone/b": {
            kind: "no_repository",
            name_with_owner: null,
            resolved_at: "2026-10-01T00:00:00.000Z",
          },
          "/gone/c": {
            kind: "unresolved",
            name_with_owner: null,
            resolved_at: "2026-10-01T00:00:00.000Z",
          },
        },
        schema_version: 1,
      },
      repositories: [repository("R_a", "octo/a")],
    });
    expect(await subject.resolve("/gone/a")).toMatchObject({
      kind: "repository",
      repo_id: "R_a",
    });
    // No name to re-check, and the directory is gone: held (M4-AC-048).
    expect(await subject.resolve("/gone/b")).toMatchObject({
      kind: "unresolved",
    });
    expect(await subject.resolve("/gone/c")).toMatchObject({
      kind: "unresolved",
    });
  });

  it("holds a cwd git could not answer for, a relative cwd, and an ambiguous name", async () => {
    const root = await temporary();
    const failing = resolver({
      git: {
        readMainWorktree: async () => null,
        readOriginName: async () => {
          throw new Error("timed out");
        },
      },
    });
    // Not knowing whether origin exists is not "no repository".
    expect(await failing.resolve(root)).toMatchObject({ kind: "unresolved" });
    expect(failing.pendingCwds()).toEqual([root]);
    // ...and what the route cache already knew still holds.
    const cached = resolver({
      cache: {
        entries: {
          [root]: {
            kind: "repository",
            name_with_owner: "octo/a",
            resolved_at: "2026-10-01T00:00:00.000Z",
          },
        },
        schema_version: 1,
      },
      git: {
        readMainWorktree: async () => null,
        readOriginName: async () => {
          throw new Error("timed out");
        },
      },
      repositories: [repository("R_a", "octo/a")],
    });
    expect(await cached.resolve(root)).toMatchObject({
      kind: "repository",
      repo_id: "R_a",
    });

    const mapped = resolver({ workspaceMappings: { "/work": "octo/app" } });
    await expect(mapped.resolve("work/app")).resolves.toMatchObject({
      kind: "unresolved",
    });

    const ambiguous = resolver({
      repositories: [
        repository("R_a", "octo/renamed", ["octo/app"]),
        repository("R_b", "octo/app"),
      ],
      workspaceMappings: { "/work": "Octo/App" },
    });
    expect(await ambiguous.resolve("/work/x")).toEqual({
      kind: "unregistered",
      name_with_owner: "Octo/App",
      repo_id: null,
    });
  });

  it("treats a git timeout as unknown and a missing origin as none", async () => {
    const reader = (result: object | Error) =>
      createConversationGitReader(async () => {
        if (result instanceof Error) throw result;
        return result as never;
      });
    await expect(
      reader(new Error("spawn git ENOENT")).readOriginName("/x"),
    ).rejects.toThrow();
    await expect(
      reader({
        failed: true,
        stderr: "",
        stdout: "",
        timedOut: true,
      }).readOriginName("/x"),
    ).rejects.toThrow();
    // A missing git binary is returned, not thrown, with no exit status.
    await expect(
      reader({
        code: "ENOENT",
        failed: true,
        isMaxBuffer: false,
        stderr: "",
        stdout: "",
        timedOut: false,
      }).readOriginName("/x"),
    ).rejects.toThrow();
    // Exit 128 is git's answer only for "not a git repository".
    await expect(
      reader({
        exitCode: 128,
        failed: true,
        isMaxBuffer: false,
        stderr: "fatal: detected dubious ownership in repository at '/x'",
        stdout: "",
        timedOut: false,
      }).readOriginName("/x"),
    ).rejects.toThrow();
    // Not even when the path it names holds git's other message.
    await expect(
      reader({
        exitCode: 128,
        failed: true,
        isMaxBuffer: false,
        stderr:
          "fatal: detected dubious ownership in repository at '/x/not a git repository'\nTo add an exception for this directory, call:\n\n\tgit config --global --add safe.directory '/x/not a git repository'",
        stdout: "",
        timedOut: false,
      }).readOriginName("/x/not a git repository"),
    ).rejects.toThrow();
    await expect(
      reader({
        exitCode: 128,
        failed: true,
        isMaxBuffer: false,
        stderr:
          "fatal: not a git repository (or any of the parent directories): .git",
        stdout: "",
        timedOut: false,
      }).readOriginName("/x"),
    ).resolves.toBeNull();
    await expect(
      reader({
        exitCode: 2,
        failed: true,
        stderr: "error: No such remote 'origin'",
        stdout: "",
        timedOut: false,
      }).readOriginName("/x"),
    ).resolves.toBeNull();
  });

  it("reads origin and the main worktree with local git only (M4-AC-008)", async () => {
    const root = await temporary();
    const main = join(root, "main");
    await mkdir(main);
    const git = (args: string[], cwd = main) =>
      execa("git", args, {
        cwd,
        env: {
          GIT_AUTHOR_EMAIL: "synthetic@example.invalid",
          GIT_AUTHOR_NAME: "synthetic",
          GIT_COMMITTER_EMAIL: "synthetic@example.invalid",
          GIT_COMMITTER_NAME: "synthetic",
        },
      });
    await git(["init", "-q"]);
    await git(["remote", "add", "origin", "git@github.com:octo/app.git"]);
    await writeFile(join(main, "a.txt"), "a");
    await git(["add", "a.txt"]);
    await git(["commit", "-q", "-m", "init"]);
    const linked = join(root, "linked");
    await git(["worktree", "add", "-q", linked]);
    const plain = join(root, "plain");
    await mkdir(plain);
    await execa("git", ["init", "-q"], { cwd: plain });

    const reader = createConversationGitReader();
    expect(await reader.readMainWorktree(linked)).toBe(main);
    expect(await reader.readMainWorktree(join(root, "missing"))).toBeNull();
    expect(await reader.readOriginName(main)).toBe("octo/app");
    expect(await reader.readOriginName(plain)).toBeNull();

    const subject = resolver({
      git: reader,
      repositories: [repository("R_app", "octo/app")],
    });
    expect(await subject.resolve(linked)).toMatchObject({
      kind: "repository",
      repo_id: "R_app",
    });
    // An existing directory without a GitHub origin is not a repository.
    expect(await subject.resolve(plain)).toMatchObject({
      kind: "no_repository",
    });
  });
});

describe("default conversation ingest runtime", () => {
  it("reads workspaceMappings from config.json, or none without it", async () => {
    const root = await temporary();
    const storage = join(root, "storage");
    await mkdir(storage, { mode: 0o700 });
    await writeFile(
      join(storage, "conversation-distillation.json"),
      JSON.stringify({
        enabled: true,
        schemaVersion: 1,
        sources: { claudeCode: { enabled: true, home: join(root, "none") } },
      }),
      { mode: 0o600 },
    );
    const service = createDefaultConversationIngestService(storage);
    expect(await service.ingest({ dryRun: true })).toMatchObject({
      counts: { files_read: 0 },
      state: "completed",
    });
    await writeFile(join(storage, "config.json"), "{", { mode: 0o600 });
    await expect(service.ingest({ dryRun: true })).rejects.toMatchObject({
      code: "CONFIG_INVALID",
    });
  });
});
