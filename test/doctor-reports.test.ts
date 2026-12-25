import { skippedRepositoryChecks } from "../src/doctor-service.js";
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";

import { initializeStorage, parseRepoKnowledgeConfig } from "../src/config.js";
import {
  bindLocalRepository,
  inspectGithub,
  inspectGithubRepository,
  inspectRegistry,
  resolveDoctorTarget,
} from "../src/doctor/checks-github.js";
import {
  checkRuntime,
  checkTransmissionConfiguration,
  inspectConfig,
  inspectSqliteFeatures,
  inspectStorage,
} from "../src/doctor/checks-runtime.js";
import { type DoctorCheck } from "../src/doctor/report-builder.js";
import { repositoryStorageId } from "../src/repository-registry.js";

const REPOSITORY = "owner/repository";
const REPO_ID = "R_repository";
const temporaryDirectories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((path) => rm(path, { force: true, recursive: true })),
  );
});

describe("runtime reports", () => {
  it.each([
    ["24.4.0", "linux", ["pass", "pass"]],
    ["22.13.0", "darwin", ["pass", "pass"]],
    ["22.12.9", "win32", ["fail", "fail"]],
  ] as const)("judges Node.js %s on %s", (version, platform, statuses) => {
    expect(checkRuntime(version, platform).map((item) => item.status)).toEqual(
      statuses,
    );
  });

  it("explains an unsupported runtime", () => {
    expect(render(checkRuntime("20.0.0", "win32"))).toMatchInlineSnapshot(`
      "fail runtime.node: Node.js must be 22.13 or newer in the 22 line, or 24+.
        fix: Install a supported Node.js release and rerun doctor.
        {"version":"20.0.0"}
      fail runtime.os: M1 supports only macOS and Linux.
        fix: Use repo-knowledge on macOS or Linux.
        {"platform":"win32"}"
    `);
    expect(render(checkRuntime("24.4.0", "linux"))).toMatchInlineSnapshot(`
      "pass runtime.node: Node.js version is supported.
        {"version":"24.4.0"}
      pass runtime.os: Operating system is supported by the M1 storage model.
        {"platform":"linux"}"
    `);
    expect(render([inspectSqliteFeatures()])).toMatchInlineSnapshot(
      `"pass sqlite.features: SQLite FTS5 and the trigram tokenizer are available."`,
    );
  });

  it("explains a SQLite without a working trigram search", () => {
    vi.spyOn(Database.prototype, "prepare").mockImplementation(
      () => ({ get: () => ({ count: 0 }), run: () => undefined }) as never,
    );

    expect(render([inspectSqliteFeatures()])).toMatchInlineSnapshot(`
      "fail sqlite.features: SQLite FTS5 or the trigram tokenizer is unavailable.
        fix: Use the supported prebuilt better-sqlite3 runtime for this Node.js version.
        {"error":"trigram query returned no row"}"
    `);
  });
});

describe("storage reports", () => {
  it("explains a private storage root", async () => {
    const root = await temporaryDirectory();
    const storage = await inspectStorage(root, async () => 0xef53);

    expect(storage.value).toBe(true);
    expect(render(storage.checks, root)).toMatchInlineSnapshot(`
      "pass storage.permissions: Storage root is a real directory with mode 700.
        at <root>
      pass storage.local_filesystem: Storage is not on a recognized network filesystem or sync path.
        at <root>
        {"filesystem_type":"0xef53"}"
    `);
  });

  it("explains a storage root that is missing or not private", async () => {
    const root = await temporaryDirectory();
    const missing = await inspectStorage(join(root, "none"), async () => 0);
    expect(missing.value).toBe(false);
    expect(render(missing.checks, root)).toMatchInlineSnapshot(`
      "fail storage.permissions: Storage root does not exist or cannot be inspected.
        at <root>/none
        fix: Run a normal repo-knowledge setup command to create private storage, then rerun doctor.
        {"error":"ENOENT"}
      warn storage.local_filesystem: Local-filesystem support could not be checked without storage.
        at <root>/none"
    `);

    await writeFile(join(root, "file"), "", { mode: 0o700 });
    await mkdir(join(root, "open"), { mode: 0o755 });
    const file = await inspectStorage(join(root, "file"), async () => 0x6969);
    expect(render(file.checks, root)).toMatchInlineSnapshot(`
      "fail storage.permissions: Storage root must be a non-symlink directory with mode 700.
        at <root>/file
        fix: Move storage to a private directory and run chmod 700 <root>/file.
        {"mode":"0700"}
      fail storage.local_filesystem: NFS storage is outside the M1 durability guarantee.
        at <root>/file
        fix: Move REPO_KNOWLEDGE_HOME to a local filesystem before writing canonical state.
        {"filesystem":"NFS"}"
    `);
    const open = await inspectStorage(join(root, "open"), async () => {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    });
    expect(render(open.checks, root)).toMatchInlineSnapshot(`
      "fail storage.permissions: Storage root must be a non-symlink directory with mode 700.
        at <root>/open
        fix: Move storage to a private directory and run chmod 700 <root>/open.
        {"mode":"0755"}
      warn storage.local_filesystem: Filesystem type could not be determined.
        at <root>/open
        fix: Confirm manually that storage is local and not NFS, SMB, Dropbox, iCloud, or another sync area.
        {"error":"EACCES"}"
    `);
  });

  it("explains storage in a synchronized directory", async () => {
    const root = await temporaryDirectory();
    const synced = join(root, "Dropbox");
    await mkdir(synced, { mode: 0o700 });

    const storage = await inspectStorage(synced, async () => 0xef53);

    expect(render(storage.checks, root)).toMatchInlineSnapshot(`
      "pass storage.permissions: Storage root is a real directory with mode 700.
        at <root>/Dropbox
      fail storage.local_filesystem: Storage appears to be inside a synchronized filesystem path.
        at <root>/Dropbox
        fix: Move REPO_KNOWLEDGE_HOME to a local, non-synchronized filesystem."
    `);
  });

  it("explains a valid, an exposed, and an unreadable config", async () => {
    const root = await temporaryDirectory();
    await initializeStorage(root);
    const path = join(root, "config.json");

    const valid = await inspectConfig(root);
    expect(valid.value).not.toBeNull();
    expect(render(valid.checks, root)).toMatchInlineSnapshot(`
      "pass config.syntax: Configuration is valid and uses the supported schema.
        at <root>/config.json
      pass config.permissions: Config is a regular file with mode 600.
        at <root>/config.json"
    `);

    await chmod(path, 0o644);
    const exposed = await inspectConfig(root);
    expect(exposed.value).not.toBeNull();
    expect(render(exposed.checks.slice(1), root)).toMatchInlineSnapshot(`
      "fail config.permissions: Config must be a non-symlink regular file with mode 600.
        at <root>/config.json
        fix: Replace any symlink and run chmod 600 <root>/config.json.
        {"mode":"0644"}"
    `);

    await writeFile(path, "{");
    const invalid = await inspectConfig(root);
    expect(invalid.value).toBeNull();
    expect(render(invalid.checks, root)).toMatchInlineSnapshot(`
      "fail config.syntax: Configuration could not be parsed safely.
        at <root>/config.json
        fix: Fix <root>/config.json; doctor does not rewrite invalid configuration.
        {"error":"CONFIG_INVALID: <root>/config.json: file is not valid JSON"}
      warn config.permissions: Config permissions were not trusted because parsing failed.
        at <root>/config.json"
    `);
  });
});

describe("transmission reports", () => {
  it("explains that nothing can be told without a config", async () => {
    expect(
      render(await checkTransmissionConfiguration(null, subscription({}))),
    ).toMatchInlineSnapshot(`
      "warn config.provider_transmission: Transmission consent could not be checked without valid config.
      warn config.merge_classifier_transmission: Transmission consent could not be checked without valid config.
      warn config.host_assisted_transmission: Transmission consent could not be checked without valid config."
    `);
  });

  it("explains the defaults, which send nothing", async () => {
    expect(await transmission({})).toMatchInlineSnapshot(`
      "pass config.merge_classifier_transmission: Jev merge classification is safely disabled. Global defaults only; no repository policy was evaluated.
        {"mode":"provider","global_consent":false,"repository_override":null,"effective_consent":false,"enabled":false,"repository":null}
      pass config.provider_transmission: Provider transmission is safely disabled. Global defaults only; no repository policy was evaluated.
        {"global_consent":false,"repository_override":null,"effective_consent":false,"enabled":false,"repository":null}
      pass config.host_assisted_transmission: Host-assisted transmission is safely disabled. Host-assisted consent is global-only for all repositories sharing this storage, including future repositories; there is no repository override. External-distillation opt-out does not disable normal approved-rule outputs to a connected MCP client.
        {"global_only":true,"enabled":false}"
    `);
  });

  it("explains consent that no enabled route uses", async () => {
    expect(
      await transmission({
        hostAssistedDistillation: { enabled: true },
        llm: { allowCloudTransmission: true },
        mergeClassifier: { allowCloudTransmission: true, mode: "provider" },
      }),
    ).toMatchInlineSnapshot(`
      "warn config.merge_classifier_transmission: Jev cloud consent is true while the provider merge classifier is selected. Global defaults only; no repository policy was evaluated.
        fix: Set the applicable repoPolicies.<owner/name>.allowCloudMergeClassification or global mergeClassifier.allowCloudTransmission to false, or select Jev intentionally.
        {"global_consent":true,"repository_override":null,"effective_consent":true,"enabled":false,"repository":null}
      warn config.provider_transmission: Cloud transmission consent is true while the provider mode is disabled. Global defaults only; no repository policy was evaluated.
        fix: Set the applicable repoPolicies.<owner/name>.allowCloudTransmission or global llm.allowCloudTransmission to false, or configure mode and model intentionally.
        {"global_consent":true,"repository_override":null,"effective_consent":true,"enabled":false,"repository":null}
      warn config.host_assisted_transmission: Host-assisted mode requires both enabled and allowReviewContentTransmission; review content remains unavailable. Host-assisted consent is global-only for all repositories sharing this storage, including future repositories; there is no repository override. External-distillation opt-out does not disable normal approved-rule outputs to a connected MCP client.
        fix: Set both host-assisted consent fields to false, or intentionally enable both after reviewing disclosure.
        {"global_only":true,"enabled":false}"
    `);
  });

  it("explains routes that are fully enabled", async () => {
    expect(
      await transmission(
        {
          hostAssistedDistillation: {
            allowReviewContentTransmission: true,
            enabled: true,
          },
          llm: {
            allowCloudTransmission: true,
            mode: "anthropic",
            model: "model",
          },
          mergeClassifier: { allowCloudTransmission: true, mode: "jev" },
        },
        REPOSITORY,
      ),
    ).toMatchInlineSnapshot(`
      "pass config.merge_classifier_transmission: Jev merge classification has explicit consent, model, and API credential. Repository owner/repository: global consent true, repository override inherit, effective consent true.
        {"credential":"environment","minimum_same_confidence":0.9,"model":"jev-latest","global_consent":true,"repository_override":null,"effective_consent":true,"enabled":true,"repository":"owner/repository"}
      pass config.provider_transmission: Anthropic (Claude Code) mode, model, consent, and subscription login are coherent. Repository owner/repository: global consent true, repository override inherit, effective consent true.
        {"authentication":"subscription","cli":"claude","global_consent":true,"repository_override":null,"effective_consent":true,"enabled":true,"repository":"owner/repository"}
      pass config.host_assisted_transmission: Host-assisted transmission has both required opt-ins. Host-assisted consent is global-only for all repositories sharing this storage, including future repositories; there is no repository override. External-distillation opt-out does not disable normal approved-rule outputs to a connected MCP client.
        {"global_only":true,"enabled":true}"
    `);
  });

  it("names the login method when the inspector knows it", async () => {
    const config = parseRepoKnowledgeConfig({
      llm: { allowCloudTransmission: true, mode: "anthropic", model: "model" },
    });
    const checks = await checkTransmissionConfiguration(
      config,
      subscription({ method: "claude.ai" }),
    );

    expect(checks[1]!.details).toMatchObject({ authentication: "claude.ai" });
  });

  it("explains a repository that opted out", async () => {
    expect(
      await transmission(
        {
          llm: {
            allowCloudTransmission: true,
            mode: "anthropic",
            model: "model",
          },
          mergeClassifier: { allowCloudTransmission: true, mode: "jev" },
          repoPolicies: {
            [REPOSITORY]: {
              allowCloudMergeClassification: false,
              allowCloudTransmission: false,
            },
          },
        },
        REPOSITORY,
      ),
    ).toMatchInlineSnapshot(`
      "warn config.merge_classifier_transmission: Jev merge classification is configured but cloud transmission consent is false. Repository owner/repository: global consent true, repository override false, effective consent false.
        fix: Use provider mode, or review the applicable repoPolicies.<owner/name>.allowCloudMergeClassification override and global mergeClassifier.allowCloudTransmission consent.
        {"global_consent":true,"repository_override":false,"effective_consent":false,"enabled":false,"repository":"owner/repository"}
      warn config.provider_transmission: Anthropic (Claude Code) mode is configured but cloud transmission consent is false; provider calls remain disabled. Repository owner/repository: global consent true, repository override false, effective consent false.
        fix: Either set mode to disabled, or review the applicable repoPolicies.<owner/name>.allowCloudTransmission override and global llm.allowCloudTransmission consent.
        {"global_consent":true,"repository_override":false,"effective_consent":false,"enabled":false,"repository":"owner/repository"}
      pass config.host_assisted_transmission: Host-assisted transmission is safely disabled. Host-assisted consent is global-only for all repositories sharing this storage, including future repositories; there is no repository override. External-distillation opt-out does not disable normal approved-rule outputs to a connected MCP client.
        {"global_only":true,"enabled":false}"
    `);
  });
});

describe("GitHub reports", () => {
  it.each([
    ["everything works", {}, { auth: true, cli: true, graphql: true }],
    [
      "gh is missing",
      { "--version": "GH_NOT_FOUND" },
      { auth: false, cli: false, graphql: false },
    ],
    [
      "gh is signed out",
      { auth: "GH_EXIT_NON_ZERO" },
      { auth: false, cli: true, graphql: false },
    ],
    [
      "GraphQL cannot be reached",
      { api: "GH_TIMEOUT" },
      { auth: true, cli: true, graphql: false },
    ],
  ] as const)("tells the later checks when %s", async (_, failures, health) => {
    const github = await inspectGithub(
      runner({ viewer: { login: "alice" } }, failures),
    );

    expect(github.value).toEqual(health);
  });

  it("explains each step gh can fail at", async () => {
    const report = async (data: unknown, failures: GhFailures = {}) =>
      render((await inspectGithub(runner(data, failures))).checks);

    expect(await report({ viewer: { login: "alice" } })).toMatchInlineSnapshot(`
      "pass github.cli: GitHub CLI is installed and executable.
      pass github.auth: GitHub CLI authentication is valid.
      pass github.graphql: GitHub GraphQL connectivity succeeded.
        {"login":"alice"}"
    `);
    expect(
      await report({}, { "--version": "GH_NOT_FOUND" }),
    ).toMatchInlineSnapshot(`
      "fail github.cli: GitHub CLI could not be executed.
        fix: Install gh and ensure it is available on PATH.
        {"error":"GH_NOT_FOUND"}
      warn github.auth: Authentication check was skipped because gh is unavailable.
      warn github.graphql: GraphQL check was skipped because gh is unavailable."
    `);
    expect(
      await report({}, { auth: "GH_EXIT_NON_ZERO" }),
    ).toMatchInlineSnapshot(`
      "pass github.cli: GitHub CLI is installed and executable.
      fail github.auth: GitHub CLI is not authenticated for API access.
        fix: Run gh auth login, then verify with gh auth status.
        {"error":"GH_EXIT_NON_ZERO"}
      warn github.graphql: GraphQL check was skipped because gh authentication failed."
    `);
    expect(await report({ viewer: { login: "" } })).toMatchInlineSnapshot(`
      "pass github.cli: GitHub CLI is installed and executable.
      pass github.auth: GitHub CLI authentication is valid.
      fail github.graphql: GitHub GraphQL could not be queried or returned invalid data.
        fix: Check network access and gh token scopes, then run gh api graphql manually.
        {"error":"UNKNOWN"}"
    `);
  });

  it("asks gh for its version, its login, and the viewer", async () => {
    const calls: (readonly string[])[] = [];

    await inspectGithub(runner({ viewer: { login: "alice" } }, {}, calls));

    expect(calls).toEqual([
      ["--version"],
      ["auth", "status"],
      ["api", "graphql", "-f", expect.stringContaining("viewer")],
    ]);
  });

  it("asks GitHub for the target by owner and name", async () => {
    const calls: (readonly string[])[] = [];
    const repository = { id: REPO_ID, nameWithOwner: "owner/renamed" };
    const identity = await inspectGithubRepository(
      runner({ repository }, {}, calls),
      HEALTHY,
      REPOSITORY,
    );

    expect(identity.value).toEqual({
      currentName: "owner/renamed",
      repoId: REPO_ID,
    });
    expect(render(identity.checks)).toMatchInlineSnapshot(`
      "pass repository.identity: Repository name and stable GitHub node ID resolved.
        {"repo":"owner/renamed","repo_id":"R_repository"}"
    `);
    expect(calls).toEqual([
      [
        "api",
        "graphql",
        "-f",
        expect.stringMatching(/^query=/u),
        "-f",
        "owner=owner",
        "-f",
        "name=repository",
      ],
    ]);
  });

  it("explains why a repository was not identified", async () => {
    const report = async (
      stdout: unknown,
      health = HEALTHY,
      target: string | null = REPOSITORY,
    ) => {
      const run = async () => ({ stderr: "", stdout: JSON.stringify(stdout) });
      const result = await inspectGithubRepository({ run }, health, target);
      expect(result.value).toBeNull();
      return render(result.checks);
    };

    expect(await report({}, HEALTHY, null)).toMatchInlineSnapshot(
      `"warn repository.identity: Repository ID check was skipped because no target was selected."`,
    );
    expect(
      await report({}, { ...HEALTHY, graphql: false }),
    ).toMatchInlineSnapshot(
      `"warn repository.identity: Repository ID check was skipped because GraphQL is unavailable."`,
    );
    expect(
      await report({
        data: { repository: { id: REPO_ID, nameWithOwner: REPOSITORY } },
        errors: [{ message: "forbidden" }],
      }),
    ).toMatchInlineSnapshot(`
      "fail repository.identity: Target repository was not accessible through GraphQL.
        fix: Check repository spelling, access, SSO authorization, and gh token scopes.
        {"error":"UNKNOWN","repo":"owner/repository"}"
    `);
  });

  it("does not take an empty error list for a failure", async () => {
    const repository = { id: REPO_ID, nameWithOwner: REPOSITORY };
    const stdout = JSON.stringify({ data: { repository }, errors: [] });

    await expect(
      inspectGithubRepository(
        { run: async () => ({ stderr: "", stdout }) },
        HEALTHY,
        REPOSITORY,
      ),
    ).resolves.toMatchObject({ value: { repoId: REPO_ID } });
  });
});

describe("registry reports", () => {
  const entry = {
    aliases: ["owner/old"],
    currentName: REPOSITORY,
    path: `repos/${repositoryStorageId(REPO_ID)}`,
  };

  it("reads the registered repositories in ID order", async () => {
    const root = await temporaryDirectory();
    const other = { ...entry, path: `repos/${repositoryStorageId("R_a")}` };
    await writeRegistry(root, { [REPO_ID]: entry, R_a: other });

    const registry = await inspectRegistry(root);

    expect([...registry.value!.entries]).toEqual([
      ["R_a", other],
      [REPO_ID, entry],
    ]);
    expect(render(registry.checks, root)).toMatchInlineSnapshot(`
      "pass repository.registry: Repository registry is valid and private.
        at <root>/repositories.json
        {"repositories":2}"
    `);
  });

  it("explains a registry that is missing or cannot be read", async () => {
    const root = await temporaryDirectory();
    const missing = await inspectRegistry(root);
    expect(missing.value!.entries.size).toBe(0);
    expect(render(missing.checks, root)).toMatchInlineSnapshot(`
      "warn repository.registry: Repository registry does not exist yet.
        at <root>/repositories.json
        fix: Run ingest or another repository-bound command to register the first repository."
    `);

    await mkdir(join(root, "repositories.json"));
    const unreadable = await inspectRegistry(root);
    expect(unreadable.value).toBeNull();
    expect(render(unreadable.checks, root)).toMatchInlineSnapshot(`
      "fail repository.registry: Repository registry could not be read.
        at <root>/repositories.json
        {"error":"EISDIR"}"
    `);
  });

  it.each([
    [
      "an entry stored elsewhere",
      { [REPO_ID]: { ...entry, path: "repos/x" } },
      `invalid storage path for ${REPO_ID}`,
    ],
    ["an entry without an ID", { "": entry }, "empty repository ID"],
  ])("refuses %s", async (_, repositories, error) => {
    const root = await temporaryDirectory();
    await writeRegistry(root, repositories);

    const registry = await inspectRegistry(root);

    expect(registry.value).toBeNull();
    expect(registry.checks[0]!.details).toEqual({ error });
  });

  it("refuses a registry others can read", async () => {
    const root = await temporaryDirectory();
    await writeRegistry(root, { [REPO_ID]: entry });
    await chmod(join(root, "repositories.json"), 0o644);

    const registry = await inspectRegistry(root);

    expect(registry.value).toBeNull();
    expect(render(registry.checks, root)).toMatchInlineSnapshot(`
      "fail repository.registry: Repository registry is invalid.
        at <root>/repositories.json
        fix: Restore repositories.json from a trusted backup; doctor will not rewrite registry identity.
        {"error":"registry must be a mode-600 regular file, got 0644"}"
    `);
  });

  it("refuses a registry behind a link", async () => {
    const root = await temporaryDirectory();
    await writeRegistry(root, { [REPO_ID]: entry });
    const path = join(root, "repositories.json");
    await rename(path, `${path}.real`);
    await symlink(`${path}.real`, path);

    expect((await inspectRegistry(root)).value).toBeNull();
  });

  it("explains how a repository is bound to local state", () => {
    const entries = new Map([[REPO_ID, entry]]);
    const bind = (
      target: string | null,
      identity: { currentName: string; repoId: string } | null,
      known = entries,
    ) =>
      bindLocalRepository(
        { entries: known, path: "/root/repositories.json" },
        target,
        identity,
        "/root",
      );
    const identity = { currentName: REPOSITORY, repoId: REPO_ID };
    const renamed = { currentName: "owner/new", repoId: REPO_ID };

    expect(bind(REPOSITORY, identity).value).toEqual({
      absolutePath: join("/root", entry.path),
      currentName: REPOSITORY,
      repoId: REPO_ID,
    });
    expect(bind(REPOSITORY, renamed).value).toMatchObject({
      currentName: "owner/new",
    });
    expect(
      render(
        [
          bindLocalRepository(null, REPOSITORY, identity, "/root"),
          bind(REPOSITORY, identity),
          bind(REPOSITORY, renamed),
          bind(REPOSITORY, { ...identity, repoId: "R_other" }),
          bind(REPOSITORY, null, new Map([...entries, ["R_other", entry]])),
          bind("no/entry", null),
        ].flatMap((binding) => binding.checks),
      ),
    ).toMatchInlineSnapshot(`
      "warn repository.local_state: Local repository state could not be bound because registry is invalid.
      pass repository.local_state: Local canonical store is bound to the expected stable repository ID.
        at /root/repos/f5b570212ceafcc53bdf838820f48fcd
        {"repo":"owner/repository","repo_id":"R_repository"}
      warn repository.local_state: Registry uses an older repository name for the same stable ID.
        at /root/repositories.json
        fix: Run a repository-bound ingest after confirming the rename; it will update aliases safely.
        {"github_name":"owner/new","registry_name":"owner/repository"}
      fail repository.local_state: Registry name binding conflicts with GitHub repository ID.
        at /root/repositories.json
        fix: Do not reindex into this store; restore the correct registry or repository backup first.
        {"github_repo_id":"R_other","registry_repo_id":"R_repository"}
      fail repository.local_state: Repository name maps to multiple local repository IDs.
        at /root/repositories.json
        fix: Restore an unambiguous repositories.json from backup.
      warn repository.local_state: Repository has no local canonical store yet.
        at /root/repositories.json
        fix: Run repo-knowledge ingest for this repository, then rerun doctor."
    `);
    expect(render(skippedRepositoryChecks())).toMatchInlineSnapshot(`
      "warn repository.permissions: Check was skipped because no trustworthy local repository store was bound.
      warn canonical.transactions: Check was skipped because no trustworthy local repository store was bound.
      warn canonical.files: Check was skipped because no trustworthy local repository store was bound.
      warn canonical.domain: Check was skipped because no trustworthy local repository store was bound.
      warn canonical.repo_identity: Check was skipped because no trustworthy local repository store was bound.
      warn canonical.orphan_evidence: Check was skipped because no trustworthy local repository store was bound.
      warn canonical.derived_counts: Check was skipped because no trustworthy local repository store was bound.
      warn sqlite.journal: Check was skipped because no trustworthy local repository store was bound.
      warn sqlite.projection: Check was skipped because no trustworthy local repository store was bound."
    `);
  });
});

describe("target reports", () => {
  const gitRemoteReader = {
    readOrigin: async () => "https://github.com/owner/repository.git",
  };

  it("prefers an explicit repository, then a workspace, then the config", async () => {
    const root = await temporaryDirectory();
    const mapped = parseRepoKnowledgeConfig({
      workspaceMappings: { [root]: "owner/mapped" },
    });
    const config = parseRepoKnowledgeConfig({
      defaultRepo: "owner/default",
      workspaceMappings: { [root]: "owner/mapped" },
    });
    const options = { cwd: root, gitRemoteReader };
    const targets = [
      await resolveDoctorTarget({ repo: "owner/asked" }, config, options),
      await resolveDoctorTarget({ workspacePath: root }, config, options),
      await resolveDoctorTarget({}, config, options),
      await resolveDoctorTarget({}, mapped, options),
      await resolveDoctorTarget({}, null, options),
    ];

    expect(targets.map((target) => target.value)).toEqual([
      "owner/asked",
      REPOSITORY,
      "owner/default",
      "owner/mapped",
      null,
    ]);
    expect(
      render(
        targets.flatMap((target) => target.checks),
        root,
      ),
    ).toMatchInlineSnapshot(`
      "pass repository.target: Repository target was resolved without changing registry state.
        {"repo":"owner/asked","source":"explicit repo"}
      pass repository.target: Repository target was resolved without changing registry state.
        {"repo":"owner/repository","source":"workspace <root>"}
      pass repository.target: Repository target was resolved without changing registry state.
        {"repo":"owner/default","source":"config defaultRepo"}
      pass repository.target: Repository target was resolved without changing registry state.
        {"repo":"owner/mapped","source":"current workspace mapping"}
      warn repository.target: No repository target was selected.
        fix: Pass doctor owner/name or --workspace, or set defaultRepo in config.json."
    `);
  });

  it("explains a workspace that cannot be checked against the config", async () => {
    const target = await resolveDoctorTarget({ workspacePath: "/work" }, null, {
      cwd: "/",
      gitRemoteReader,
    });

    expect(target.value).toBeNull();
    expect(render(target.checks)).toMatchInlineSnapshot(`
      "fail repository.target: Repository remote or target could not be resolved safely.
        fix: Use a configured workspace with a GitHub origin, or pass a strict owner/name repository.
        {"error":"workspace resolution requires valid config"}"
    `);
  });
});

const HEALTHY = { auth: true, cli: true, graphql: true };

type GhFailures = Readonly<Record<string, string>>;

/** Answers every API call with `data`, failing where a code is given. */
function runner(
  data: unknown,
  failures: GhFailures = {},
  calls: (readonly string[])[] = [],
) {
  return {
    async run(args: readonly string[]) {
      calls.push(args);
      const code = failures[args[0]!];
      if (code !== undefined) {
        throw Object.assign(new Error(code), { code });
      }
      return { stderr: "", stdout: JSON.stringify({ data }) };
    },
  };
}

function subscription(result: { readonly method?: string }) {
  return {
    inspect: async () => ({
      authenticated: true,
      cliAvailable: true,
      ...result,
    }),
  };
}

/** The transmission report for a config, with every login usable. */
async function transmission(
  config: Record<string, unknown>,
  target: string | null = null,
): Promise<string> {
  return render(
    await checkTransmissionConfiguration(
      parseRepoKnowledgeConfig(config),
      subscription({}),
      { apiKey: "unused", source: "environment" } as never,
      target,
    ),
  );
}

async function temporaryDirectory(): Promise<string> {
  const path = await realpath(await mkdtemp(join(tmpdir(), "rkm-reports-")));
  temporaryDirectories.push(path);
  return path;
}

async function writeRegistry(root: string, repositories: unknown) {
  await writeFile(
    join(root, "repositories.json"),
    JSON.stringify({ repositories, schemaVersion: 1 }),
    { mode: 0o600 },
  );
}

/** One block per check, with the test's own directory left out. */
function render(checks: readonly DoctorCheck[], root = "/unused"): string {
  return checks
    .map(({ details, id, message, path, remedy, status }) =>
      [
        `${status} ${id}: ${message}`,
        ...(path === undefined ? [] : [`  at ${path}`]),
        ...(remedy === undefined ? [] : [`  fix: ${remedy}`]),
        ...(details === undefined ? [] : [`  ${JSON.stringify(details)}`]),
      ].join("\n"),
    )
    .join("\n")
    .replaceAll(root, "<root>");
}
