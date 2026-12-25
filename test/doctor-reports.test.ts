import { skippedRepositoryChecks } from "../src/doctor-service.js";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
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
  inspectCanonicalState,
  inspectTransactions,
} from "../src/doctor/checks-canonical.js";
import {
  bindLocalRepository,
  inspectGithub,
  inspectGithubRepository,
  inspectRegistry,
  inspectRepositoryPermissions,
  resolveDoctorTarget,
} from "../src/doctor/checks-github.js";
import {
  inspectSqliteProjection,
  PROJECTION_MISMATCH_CHECKS,
} from "../src/doctor/checks-projection.js";
import {
  checkRuntime,
  checkTransmissionConfiguration,
  inspectConfig,
  inspectSqliteFeatures,
  inspectStorage,
} from "../src/doctor/checks-runtime.js";
import {
  DoctorReportBuilder,
  type DoctorCheck,
} from "../src/doctor/report-builder.js";
import { ModelPlaneKnowledgeService } from "../src/model-plane-knowledge-service.js";
import { PROJECTION_SCHEMA_VERSION } from "../src/sqlite-projection.js";
import { repositoryStorageId } from "../src/repository-registry.js";
import { CanonicalTransactionStore } from "../src/canonical-transaction-store.js";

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

describe("canonical reports", () => {
  it("explains a healthy repository", async () => {
    const { inspect, root } = await repository();
    const { checks, value } = await inspect();

    expect(value).not.toBeNull();
    expect(render(checks.slice(1), root)).toMatchInlineSnapshot(`
      "pass canonical.permissions: Canonical files are regular mode-600 files.
        at <root>
      pass canonical.domain: Canonical records reduce to a valid domain state.
        at <root>
      pass canonical.repo_identity: Canonical repo_id values match the registry binding.
        at <root>
      pass canonical.orphan_evidence: Every evidence item references an existing knowledge document.
        at <root>
      pass canonical.derived_counts: Any explicitly stored derived metadata agrees with canonical events.
        at <root>"
    `);
    expect(checks[0]).toEqual({
      details: {
        canonical_digest: value!.capture.canonicalDigest,
        knowledge: 1,
        records: 0,
      },
      id: "canonical.files",
      message:
        "Canonical Markdown and JSONL are complete, unique, and structurally valid.",
      path: root,
      status: "pass",
    });
    expect(
      render([await inspectRepositoryPermissions(root)], root),
    ).toMatchInlineSnapshot(`
      "pass repository.permissions: Repository storage directory has mode 700.
        at <root>"
    `);
  });

  it("explains a repository directory that is not private", async () => {
    const { root } = await repository();
    await chmod(root, 0o755);
    const checks = [
      await inspectRepositoryPermissions(root),
      await inspectRepositoryPermissions(join(root, "none")),
    ];

    expect(render(checks, root)).toMatchInlineSnapshot(`
      "fail repository.permissions: Repository storage must be a mode-700 real directory.
        at <root>
        fix: Inspect ownership, remove symlinks, and run chmod 700 <root>.
        {"mode":"0755"}
      fail repository.permissions: Repository storage directory is missing or unreadable.
        at <root>/none
        {"error":"ENOENT"}"
    `);
  });

  it("explains a log line that is not a record", async () => {
    const { inspect, root } = await repository();
    await writeLog(root, "events/broken.jsonl", ["not JSON"]);

    const { checks, value } = await inspect();

    expect(value).toBeNull();
    expect(render(checks, root)).toMatchInlineSnapshot(`
      "fail canonical.files: Canonical Markdown or JSONL is invalid.
        at <root>/events/broken.jsonl
        fix: Restore or repair the reported canonical file, then run repo-knowledge reindex owner/repository.
        {"error":"Invalid canonical JSONL at events/broken.jsonl:1: invalid JSON"}
      warn canonical.permissions: Check was skipped because canonical file capture failed.
      warn canonical.domain: Check was skipped because canonical file capture failed.
      warn canonical.repo_identity: Check was skipped because canonical file capture failed.
      warn canonical.orphan_evidence: Check was skipped because canonical file capture failed.
      warn canonical.derived_counts: Check was skipped because canonical file capture failed."
    `);
  });

  it("explains a record that does not fit the domain", async () => {
    const { inspect, root } = await repository();
    await writeLog(root, "events/fine.jsonl", [
      record("evt_fine", "Unknown", {}),
    ]);
    await writeLog(root, "events/jobs.jsonl", [
      record("evt_orphan", "DistillationJobLeased", { job_id: "job_none" }),
    ]);

    const { checks, value } = await inspect();

    expect(value).toBeNull();
    expect(
      render(
        checks.filter((item) => item.id !== "canonical.files"),
        root,
      ),
    ).toMatchInlineSnapshot(`
      "pass canonical.permissions: Canonical files are regular mode-600 files.
        at <root>
      fail canonical.domain: Canonical records do not reduce to a valid domain state.
        at <root>/events/jobs.jsonl
        fix: Repair or restore the reported canonical source, then run repo-knowledge reindex owner/repository.
        {"error":"Invalid DistillationJobLeased projection record evt_orphan: DISTILL_JOB_NOT_FOUND: event references job job_none before creation"}
      warn canonical.repo_identity: Check was skipped because canonical domain reduction failed.
      warn canonical.orphan_evidence: Check was skipped because canonical domain reduction failed.
      warn canonical.derived_counts: Check was skipped because canonical domain reduction failed."
    `);
  });

  it("explains files that are exposed and hold another repository's data", async () => {
    const { inspect, root } = await repository("R_other");
    const path = await writeLog(root, "events/other.jsonl", [
      record("evt_other", "Unknown", { repo_id: "R_third" }),
    ]);
    await chmod(path, 0o644);

    const { checks, value } = await inspect();

    expect(value).not.toBeNull();
    const about = ["canonical.permissions", "canonical.repo_identity"];
    expect(
      render(
        checks.filter((item) => about.includes(item.id)),
        root,
      ).replaceAll(/kn_\w+/gu, "<knowledge>"),
    ).toMatchInlineSnapshot(`
      "fail canonical.permissions: One or more canonical files have unsafe type or permissions.
        at <root>/events/other.jsonl
        fix: Replace symlinks with trusted regular files and set canonical file modes to 600.
        {"invalid":[{"mode":"0644","path":"events/other.jsonl"}]}
      fail canonical.repo_identity: Canonical data contains a different repository ID.
        at <root>/knowledge/<knowledge>.md
        fix: Do not rewrite IDs automatically; restore data into the correct registry-bound store.
        {"mismatches":[{"actual":"R_other","expected":"R_repository","path":"knowledge/<knowledge>.md"},{"actual":"R_third","expected":"R_repository","path":"events/other.jsonl","record_id":"evt_other"}]}"
    `);
  });

  it("explains evidence without knowledge and outdated derived metadata", async () => {
    const { inspect, root } = await repository();
    const [name] = await readdir(join(root, "knowledge"));
    const path = join(root, "knowledge", name!);
    const markdown = await readFile(path, "utf8");
    await writeFile(
      path,
      markdown.replace(/^---\n/u, "---\nevidence_count: 5\n"),
    );
    const originator = {
      actor_kind: "user",
      comment_id: "comment",
      login: "reviewer",
      provider: "human",
      trust: "trusted",
    };
    const orphan = {
      actors: [originator],
      comment_ids: ["comment"],
      content_fingerprint: `sha256:${"a".repeat(64)}`,
      eligible_for_count: true,
      evidence_id: "ev_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      knowledge_id: "kn_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      observed_at: "2026-08-06T00:00:00.000Z",
      occurrence_key: "kn_01ARZ3NDEKTSV4RRFFQ69G5FAV:thread",
      originator,
      pr_number: 7,
      repo_id: REPO_ID,
      sources: ["human"],
      state_fingerprint: `sha256:${"b".repeat(64)}`,
      status: "active",
      thread_id: "thread",
    };
    await writeLog(root, "events/evidence.jsonl", [
      record("evt_1", "EvidenceCreated", orphan),
    ]);

    const { checks } = await inspect();

    const about = ["canonical.orphan_evidence", "canonical.derived_counts"];
    expect(
      render(
        checks.filter((item) => about.includes(item.id)),
        root,
      ).replaceAll(name!, "<knowledge>.md"),
    ).toMatchInlineSnapshot(`
      "fail canonical.orphan_evidence: Evidence references missing knowledge, commonly caused by direct Markdown deletion.
        at <root>/events/evidence.jsonl
        fix: Restore the deleted knowledge Markdown from backup or version control; prefer status transitions over direct deletion.
        {"orphaned":[{"evidence_id":"ev_01ARZ3NDEKTSV4RRFFQ69G5FAV","knowledge_id":"kn_01ARZ3NDEKTSV4RRFFQ69G5FAV","path":"events/evidence.jsonl","thread_id":"thread"}]}
      warn canonical.derived_counts: Stored derived metadata differs from event-derived values.
        at <root>/knowledge/<knowledge>.md
        fix: Run repo-knowledge reconcile owner/repository --write-derived-metadata after reviewing canonical events.
        {"mismatches":[{"actual":5,"expected":0,"field":"evidence_count","path":"knowledge/<knowledge>.md"}]}"
    `);
  });

  it("explains transactions that were left behind", async () => {
    const { root } = await repository();
    const report = async () => {
      const builder = new DoctorReportBuilder();
      await inspectTransactions(builder, root, REPOSITORY);
      return render(builder.build().checks, root);
    };

    expect(await report()).toMatchInlineSnapshot(`
      "pass canonical.transactions: No unresolved canonical transactions exist.
        at <root>/transactions"
    `);
    await mkdir(join(root, "transactions", "txn_b"));
    await writeFile(join(root, "transactions", "txn_a"), "");
    expect(await report()).toMatchInlineSnapshot(`
      "fail canonical.transactions: Unresolved or malformed canonical transaction entries remain.
        at <root>/transactions
        fix: Run repo-knowledge reindex owner/repository to invoke canonical recovery. If it reports RECOVERY_CONFLICT or UNRECOVERABLE_TRANSACTION, restore the affected target or staged payload before retrying.
        {"unresolved":[{"kind":"unexpected-entry","name":"txn_a"},{"kind":"transaction","name":"txn_b"}]}"
    `);
    await rm(join(root, "transactions"), { recursive: true });
    await writeFile(join(root, "transactions"), "");
    expect(await report()).toMatchInlineSnapshot(`
      "fail canonical.transactions: Transaction journal could not be inspected.
        at <root>/transactions
        {"error":"ENOTDIR"}"
    `);
  });
});

describe("projection reports", () => {
  const inspect = (root: string) =>
    inspectSqliteProjection(root, null, REPO_ID, REPOSITORY);
  /** The projection's bytes, changed and put back. */
  const rewrite = async (root: string, change: (bytes: Buffer) => Buffer) => {
    const path = join(root, "index.sqlite");
    await writeFile(path, change(await readFile(path)));
  };

  it("closes the snapshot it compared", async () => {
    const { root } = await repository();
    const close = vi.spyOn(Database.prototype, "close");

    await inspect(root);

    expect(close).toHaveBeenCalledTimes(1);
  });

  it("explains a healthy, a missing, and an exposed projection", async () => {
    const { root } = await repository();
    const [journal, projection] = await inspect(root);
    expect(projection).toMatchObject({ status: "pass" });
    expect(render([journal!], root)).toMatchInlineSnapshot(`
      "pass sqlite.journal: SQLite is private, WAL-backed, fully checkpointed, and passes quick_check.
        at <root>/index.sqlite
        {"journal_mode":"wal","pending_wal_bytes":0,"quick_check":"ok"}"
    `);

    await chmod(join(root, "index.sqlite"), 0o644);
    const exposed = await inspect(root);
    expect(exposed.map((item) => item.status)).toEqual(["fail", "pass"]);
    expect(render(exposed.slice(0, 1), root)).toMatchInlineSnapshot(`
      "fail sqlite.journal: index.sqlite must be a mode-600 regular file.
        at <root>/index.sqlite
        fix: Run chmod 600 <root>/index.sqlite, then reindex if integrity checks fail.
        {"mode":"0644"}"
    `);

    await rm(join(root, "index.sqlite"));
    expect(render(await inspect(root), root)).toMatchInlineSnapshot(`
      "fail sqlite.journal: SQLite projection does not exist.
        at <root>/index.sqlite
        fix: Run repo-knowledge reindex owner/repository.
      warn sqlite.projection: Projection metadata could not be checked without index.sqlite.
        at <root>/index.sqlite"
    `);
  });

  it("explains a projection file it cannot open", async () => {
    const { root } = await repository();
    const path = join(root, "index.sqlite");
    await rename(path, `${path}.real`);
    await symlink(`${path}.real`, path);

    expect(render(await inspect(root), root)).toMatchInlineSnapshot(`
      "fail sqlite.journal: index.sqlite must be a mode-600 regular file.
        at <root>/index.sqlite
        fix: Run chmod 600 <root>/index.sqlite, then reindex if integrity checks fail.
        {"mode":"0777"}
      fail sqlite.journal: SQLite projection could not be read without mutation.
        at <root>/index.sqlite
        fix: Restore access to index.sqlite, then run repo-knowledge reindex owner/repository.
        {"error":"ELOOP"}
      warn sqlite.projection: Projection metadata could not be read.
        at <root>/index.sqlite"
    `);
  });

  it.each([
    ["the write version", 18],
    ["the read version", 19],
  ])("does not take a database for WAL-backed by half: %s", async (_, at) => {
    const { root } = await repository();
    await rewrite(root, (bytes) => {
      bytes[at] = 1;
      return bytes;
    });

    const [first] = await inspect(root);

    expect(first).toMatchObject({ status: "fail" });
  });

  it("explains a rollback-journal projection", async () => {
    const { root } = await repository();
    await rewrite(root, (bytes) => bytes.fill(1, 18, 20));

    const [journal, projection] = await inspect(root);

    expect(projection).toMatchObject({ status: "pass" });
    expect(render([journal!], root)).toMatchInlineSnapshot(`
      "fail sqlite.journal: SQLite journal mode, checkpoint state, or integrity is invalid.
        at <root>/index.sqlite
        fix: Run repo-knowledge reindex owner/repository.
        {"journal_mode":"rollback-or-invalid","pending_wal_bytes":0,"quick_check":"ok"}"
    `);
  });

  it("explains a WAL that is still pending", async () => {
    const { root } = await repository();
    await writeFile(join(root, "index.sqlite-wal"), "frames");
    expect(render(await inspect(root), root)).toMatchInlineSnapshot(`
      "fail sqlite.journal: SQLite journal mode, checkpoint state, or integrity is invalid.
        at <root>/index.sqlite
        fix: Run repo-knowledge reindex owner/repository.
        {"journal_mode":"wal","pending_wal_bytes":6,"quick_check":"ok"}
      warn sqlite.projection: Projection comparison was skipped because the main database snapshot may not include WAL frames.
        at <root>/index.sqlite
        fix: Stop repository writers, allow SQLite to checkpoint, then rerun doctor before deciding whether reindex is necessary.
        {"pending_wal_bytes":6}"
    `);
  });

  it("explains a file that is not a database", async () => {
    const { root } = await repository();
    await rewrite(root, () => Buffer.from("not a database"));
    expect(render(await inspect(root), root)).toMatchInlineSnapshot(`
      "fail sqlite.projection: SQLite projection schema or metadata could not be inspected.
        at <root>/index.sqlite
        fix: Run repo-knowledge reindex owner/repository.
        {"error":"file is not a database"}"
    `);

    await rewrite(root, () => Buffer.alloc(8_192, "SQLite format 3\0"));
    expect(render(await inspect(root), root)).toMatchInlineSnapshot(`
      "fail sqlite.projection: SQLite projection schema or metadata could not be inspected.
        at <root>/index.sqlite
        fix: Run repo-knowledge reindex owner/repository.
        {"error":"file is not a database"}"
    `);
  });

  it("explains a database without the projection's tables", async () => {
    const { root } = await repository();
    const path = join(root, "index.sqlite");
    await rm(path);
    new Database(path).close();
    await chmod(path, 0o600);
    const database = new Database(path);
    database.pragma("journal_mode = WAL");
    database.exec("CREATE TABLE other (id)");
    database.close();

    const checks = await inspect(root);

    expect(checks.map((item) => item.status)).toEqual(["pass", "fail"]);
    expect(render(checks.slice(1), root)).toMatchInlineSnapshot(`
      "fail sqlite.projection: SQLite projection schema or metadata could not be inspected.
        at <root>/index.sqlite
        fix: Run repo-knowledge reindex owner/repository.
        {"error":"no such table: projection_meta"}"
    `);
  });

  it("names what the projection's metadata gets wrong", async () => {
    const { inspect: canonical } = await repository();
    const { value } = await canonical();
    const log = (id: string) => ({
      lineSha256: "",
      record: { ...record("evt_1", "Unknown", {}), transaction_id: id },
      targetPath: "events/a.jsonl",
    });
    const database = new Database(":memory:");
    const mismatches = (
      meta: Record<string, string | null>,
      transactions: readonly string[],
      knowledge = value!.capture.knowledge,
    ) =>
      PROJECTION_MISMATCH_CHECKS.slice(0, 2).flatMap((check) =>
        check.inspect({
          canonical: {
            capture: {
              canonicalDigest: "digest",
              knowledge,
              records: transactions.map(log),
            },
            domain: value!.domain,
          },
          database,
          meta: {
            canonical_digest: "digest",
            index_dirty: "false",
            last_committed_transaction_id: "txn_2",
            schema_version: PROJECTION_SCHEMA_VERSION,
            ...meta,
          },
          repoId: REPO_ID,
        }),
      );
    const unset = { last_committed_transaction_id: null };

    expect(mismatches({}, ["txn_1", "txn_2"])).toEqual([]);
    expect(mismatches({ schema_version: "0" }, [])).toEqual([
      {
        actual: "0",
        expected: PROJECTION_SCHEMA_VERSION,
        field: "schema_version",
      },
    ]);
    const field = "last_committed_transaction_id";
    expect(mismatches({}, ["txn_3", "txn_1"])).toEqual([
      { actual: "txn_2", expected: "at least txn_3", field },
    ]);
    expect(mismatches(unset, ["txn_1"], [])).toEqual([
      { actual: null, expected: "at least txn_1", field },
    ]);
    expect(mismatches(unset, [])).toEqual([
      { actual: null, expected: "a committed transaction id", field },
    ]);
    expect(mismatches(unset, [], [])).toEqual([]);
    database.close();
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

async function writeLog(
  root: string,
  path: string,
  lines: readonly unknown[],
): Promise<string> {
  await mkdir(join(root, path, ".."), { recursive: true });
  const text = lines.map((line) =>
    typeof line === "string" ? line : JSON.stringify(line),
  );
  await writeFile(join(root, path), `${text.join("\n")}\n`, { mode: 0o600 });
  return join(root, path);
}

function record(id: string, type: string, payload: unknown) {
  return {
    payload,
    record_id: id,
    record_type: type,
    recorded_at: "2026-08-06T00:00:00.000Z",
    schema_version: 1 as const,
    transaction_id: "txn_1",
  };
}

/** A repository holding one knowledge document, bound as `REPO_ID`. */
async function repository(repoId = REPO_ID) {
  const root = await temporaryDirectory();
  await new ModelPlaneKnowledgeService({
    repo: REPOSITORY,
    repoId,
    repository: new CanonicalTransactionStore(root),
  }).addKnowledge({
    category: "architecture",
    detail: "Detail",
    rule: "Rule",
    scope: ["src/**"],
    severity: "must",
  });
  return {
    inspect: () => inspectCanonicalState(root, REPO_ID, REPOSITORY),
    root,
  };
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
