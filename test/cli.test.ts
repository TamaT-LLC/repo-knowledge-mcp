import type { RunRepoKnowledgeCliOptions } from "../src/cli-types.js";
import { describe, expect, it, vi } from "vitest";

import {
  FileLockTimeoutError,
  REPO_KNOWLEDGE_BOOTSTRAP_INSTRUCTION,
  REPO_KNOWLEDGE_CLI_EXIT,
  REPO_KNOWLEDGE_CLI_HELP,
  RepoKnowledgeCliError,
  StatsReadError,
  SyncRepoError,
  parseRepoKnowledgeCliArguments,
  runRepoKnowledgeCli,
  type CliRepositoryOperations,
  type CliRepositoryOperationsResolver,
  type GuidedSetupResult,
  type KnowledgeMutationOperations,
  type KnowledgeMutationServiceResolver,
  type RepoKnowledgeDoctorLike,
  type RepoKnowledgeCliIo,
  type RepositoryStats,
  type ReviewInboxItem,
} from "../src/experimental.js";
import { renderRuleExport } from "../src/cli-render.js";
import { RuleExportError } from "../src/rule-export-service.js";

const REPOSITORY = "owner/repository";
const KNOWLEDGE_ID = "kn_01ARZ3NDEKTSV4RRFFQ69G5FAV";

describe("repo-knowledge CLI", () => {
  it("shows help for an argument-free TTY and serves an argument-free pipe", async () => {
    const tty = fixture([], { stdinIsTTY: true, stdoutIsTTY: true });
    await expect(runRepoKnowledgeCli(tty.options)).resolves.toBe(
      REPO_KNOWLEDGE_CLI_EXIT.success,
    );
    expect(tty.stdout()).toBe(REPO_KNOWLEDGE_CLI_HELP);
    expect(tty.serve).not.toHaveBeenCalled();
    expect(tty.resolveMutation).not.toHaveBeenCalled();

    const pipe = fixture([], { stdinIsTTY: false, stdoutIsTTY: false });
    await expect(runRepoKnowledgeCli(pipe.options)).resolves.toBe(
      REPO_KNOWLEDGE_CLI_EXIT.success,
    );
    expect(pipe.serve).toHaveBeenCalledWith({});
    expect(pipe.stdout()).toBe("");
    expect(pipe.stderr()).toBe("");
  });

  it("keeps successful serve stdout reserved for JSON-RPC", async () => {
    const current = fixture(["serve", "--repo", REPOSITORY], {
      stdinIsTTY: true,
      stdoutIsTTY: true,
    });

    await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(0);

    expect(current.serve).toHaveBeenCalledWith({ startupRepo: REPOSITORY });
    expect(current.stdout()).toBe("");
    expect(current.stderr()).toBe("");
  });

  it("routes personal-store commands and validates selectors", async () => {
    const changed = {
      state: "changed",
      knowledge_id: KNOWLEDGE_ID,
      always_return: true,
      always_return_count: 1,
      reserved_count: 1,
    } as const;
    const globalStore = {
      addActive: vi.fn(async () => ({ confirmed: false as const })),
      setAlwaysReturn: vi.fn(
        async () =>
          changed as import("../src/global-always-return.js").AlwaysReturnResult,
      ),
      listAlwaysReturn: vi.fn(async () => []),
      reindex: vi.fn(async () => ({
        store_id: "rk:global",
        knowledge_count: 0,
        canonical_digest: "digest",
      })),
    };
    const fields = [
      "--category",
      "test",
      "--detail",
      "Check types",
      "--rule",
      "Validate fields",
      "--severity",
      "must",
    ];
    const piped = fixture(["add", "--global", ...fields]);
    expect(await runRepoKnowledgeCli({ ...piped.options, globalStore })).toBe(
      1,
    );
    expect(piped.stderr()).toContain("CLI_TTY_REQUIRED");
    expect(globalStore.addActive).not.toHaveBeenCalled();
    const tty = { stdinIsTTY: true, stdoutIsTTY: true };
    expect(
      await runRepoKnowledgeCli({
        ...fixture(["add", "--global", ...fields], tty).options,
        globalStore,
      }),
    ).toBe(0);
    for (const argv of [
      ["reindex", "--global"],
      ["always-return", "list"],
      ["always-return", "add", KNOWLEDGE_ID],
      ["always-return", "remove", KNOWLEDGE_ID],
    ]) {
      const { options } = fixture(argv);
      expect(await runRepoKnowledgeCli({ ...options, globalStore })).toBe(0);
    }
    expect(globalStore.addActive).toHaveBeenCalledOnce();
    expect(globalStore.setAlwaysReturn).toHaveBeenLastCalledWith(
      KNOWLEDGE_ID,
      false,
      { actor: "cli" },
    );
    globalStore.setAlwaysReturn.mockResolvedValueOnce({
      ...changed,
      state: "rejected",
      reason: "limit_reached",
    });
    expect(
      await runRepoKnowledgeCli({
        ...fixture(["always-return", "add", KNOWLEDGE_ID]).options,
        globalStore,
      }),
    ).toBe(1);
    expect(
      await runRepoKnowledgeCli(fixture(["always-return", "list"]).options),
    ).toBe(1);
    expect(() =>
      parseRepoKnowledgeCliArguments(["add", "--global"], true),
    ).toThrow("add --global requires --category");
    const flagged = fixture(["serve", "--allow-always-return-changes"]);
    expect(await runRepoKnowledgeCli(flagged.options)).toBe(0);
    expect(flagged.serve).toHaveBeenCalledWith({
      allowAlwaysReturnChanges: true,
    });
    for (const argv of [
      ["always-return", "list", KNOWLEDGE_ID],
      ["always-return", "bogus", KNOWLEDGE_ID],
      ["always-return", "remove", "bad-id"],
      ["add", "--global", "--repo", REPOSITORY, ...fields],
      ["add", "--global", "--workspace", "/tmp", ...fields],
      ["reindex", "--global", REPOSITORY],
    ]) {
      expect(() => parseRepoKnowledgeCliArguments(argv, true)).toThrow();
    }
  });
  it("routes ingest through the same mutation service resolver as MCP", async () => {
    const current = fixture(["ingest", REPOSITORY, "42"]);

    await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(0);

    expect(current.resolveMutation).toHaveBeenCalledWith({ repo: REPOSITORY });
    expect(current.ingestPullRequest).toHaveBeenCalledWith({ pr_number: 42 });
    expect(JSON.parse(current.stdout())).toMatchObject({
      jobs_created: 1,
      pending: 1,
      repo_id: "R_repository",
    });
  });

  it("routes maintenance commands and validates their selectors", async () => {
    const distill = fixture(["distill", "--workspace", "/work/repo"]);
    await expect(runRepoKnowledgeCli(distill.options)).resolves.toBe(0);
    expect(distill.resolveOperations).toHaveBeenCalledWith({
      workspacePath: "/work/repo",
    });
    expect(distill.operations.distill).toHaveBeenCalledOnce();

    const list = fixture(["list", REPOSITORY, "--status", "proposed"]);
    await expect(runRepoKnowledgeCli(list.options)).resolves.toBe(0);
    expect(list.operations.listKnowledge).toHaveBeenCalledWith({
      status: "proposed",
    });

    const reindex = fixture(["reindex", REPOSITORY]);
    await expect(runRepoKnowledgeCli(reindex.options)).resolves.toBe(0);
    expect(reindex.operations.reindex).toHaveBeenCalledOnce();

    const redistill = fixture([
      "redistill",
      REPOSITORY,
      "--author",
      "greptile-apps[bot]",
    ]);
    await expect(runRepoKnowledgeCli(redistill.options)).resolves.toBe(0);
    expect(redistill.operations.redistill).toHaveBeenCalledWith({
      author: "greptile-apps[bot]",
      selector: "author",
    });

    const selectorCases = [
      { argv: ["--all"], request: { selector: "all" } },
      { argv: ["--failed"], request: { selector: "failed" } },
      { argv: ["--outdated"], request: { selector: "outdated" } },
      {
        argv: ["--prompt-version", "distill-v2"],
        request: {
          prompt_version: "distill-v2",
          selector: "prompt-version",
        },
      },
    ] as const;
    for (const selectorCase of selectorCases) {
      const current = fixture(["redistill", REPOSITORY, ...selectorCase.argv]);
      await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(0);
      expect(current.operations.redistill).toHaveBeenCalledWith(
        selectorCase.request,
      );
    }

    const reconcile = fixture([
      "reconcile",
      REPOSITORY,
      "--write-derived-metadata",
    ]);
    await expect(runRepoKnowledgeCli(reconcile.options)).resolves.toBe(0);
    expect(
      reconcile.operations.reconcileDerivedMetadata,
    ).toHaveBeenCalledOnce();

    const doctor = fixture(["doctor", REPOSITORY]);
    await expect(runRepoKnowledgeCli(doctor.options)).resolves.toBe(0);
    expect(doctor.doctorRun).toHaveBeenCalledWith({ repo: REPOSITORY });
    expect(JSON.parse(doctor.stdout())).toMatchObject({ ok: true });
  });

  it("routes setup with an explicit repository, workspace, and initial window", async () => {
    const current = fixture(
      [
        "setup",
        REPOSITORY,
        "--workspace",
        "/work/repo",
        "--since",
        "2026-08-01T00:00:00.000Z",
      ],
      { stdinIsTTY: true, stdoutIsTTY: true },
    );

    await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(0);

    expect(current.setup).toHaveBeenCalledWith(
      {
        repo: REPOSITORY,
        since: "2026-08-01T00:00:00.000Z",
        workspacePath: "/work/repo",
      },
      {
        confirm: expect.any(Function),
        input: expect.any(Function),
        notice: expect.any(Function),
      },
    );
    expect(current.stdout()).toContain("Setup complete");
    expect(current.stdout()).toContain(`Repository  ${REPOSITORY}`);
    expect(current.stdout()).toContain(
      "2 found · 2 imported · 0 unchanged · 2 job(s) queued",
    );
    expect(current.stdout()).toContain(
      "provider off · Jev off · host-assisted off",
    );
    expect(current.stdout()).toContain(
      "no external-distillation route is enabled",
    );
    expect(current.stdout()).toContain(
      `repo-knowledge setup ${REPOSITORY} --json`,
    );
  });

  it("forwards setup prompts and progress to the terminal", async () => {
    const current = fixture(["setup", REPOSITORY], {
      stdinIsTTY: true,
      stdoutIsTTY: true,
    });
    const activity = vi.fn();
    current.options.io.activity = activity;
    const confirmation = {
      defaultValue: false,
      id: "trust.reviewer",
      message: "Trust reviewer?",
    };
    const input = { id: "transmission.provider-model", message: "Model ID" };
    const update = {
      id: "setup.sync",
      label: "Syncing",
      state: "started" as const,
    };
    current.setup.mockImplementation(async (_request, prompt) => {
      expect(await prompt.confirm(confirmation)).toBe(false);
      expect(await prompt.input!(input)).toBe("claude-test");
      prompt.progress!(update);
      prompt.notice!("Effective repository routes: provider off");
      return setupResult();
    });
    expect(await runRepoKnowledgeCli(current.options)).toBe(0);
    expect(current.options.io.confirm).toHaveBeenCalledWith(confirmation);
    expect(current.options.io.input).toHaveBeenCalledWith(input);
    expect(activity).toHaveBeenCalledWith(update);
    expect(current.stderr()).toContain(
      "Effective repository routes: provider off",
    );
  });

  it("routes a TTY rejection to the admin service", async () => {
    const current = fixture(["reject", KNOWLEDGE_ID], {
      stdinIsTTY: true,
      stdoutIsTTY: true,
    });
    expect(await runRepoKnowledgeCli(current.options)).toBe(0);
    expect(current.operations.admin.reject).toHaveBeenCalledWith(KNOWLEDGE_ID);
  });

  it("keeps setup machine-readable with explicit --json and no progress events", async () => {
    const current = fixture(["setup", REPOSITORY, "--json"], {
      stdinIsTTY: true,
      stdoutIsTTY: true,
    });
    const activity = vi.fn();
    current.options.io.activity = activity;

    await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(0);

    expect(JSON.parse(current.stdout())).toMatchObject({
      repository: { name: REPOSITORY },
      transmission: { host_assisted: false, provider: false },
    });
    expect(current.stdout().trim().split("\n")).toHaveLength(1);
    expect(current.setup).toHaveBeenCalledWith(
      { repo: REPOSITORY },
      {
        confirm: expect.any(Function),
        input: expect.any(Function),
        notice: expect.any(Function),
      },
    );
    expect(activity).not.toHaveBeenCalled();
  });

  it("parses all-history setup and rejects setup without a real TTY", async () => {
    expect(
      parseRepoKnowledgeCliArguments(
        ["setup", "--repo", REPOSITORY, "--all-history"],
        true,
      ),
    ).toEqual({
      kind: "setup",
      request: { allHistory: true, repo: REPOSITORY },
    });

    const current = fixture(["setup", REPOSITORY]);
    await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(1);
    expect(current.stderr()).toContain("CLI_TTY_REQUIRED");
    expect(current.setup).not.toHaveBeenCalled();
  });

  it("returns failure when doctor reports a failed check", async () => {
    const current = fixture(["doctor", "--workspace", "/work/repo"]);
    current.doctorRun.mockResolvedValueOnce({
      checks: [
        {
          id: "github.auth",
          message: "not authenticated",
          status: "fail",
        },
      ],
      ok: false,
      summary: { fail: 1, pass: 0, warn: 0 },
    });

    await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(1);

    expect(current.doctorRun).toHaveBeenCalledWith({
      workspacePath: "/work/repo",
    });
    expect(JSON.parse(current.stdout())).toMatchObject({ ok: false });
    expect(current.stderr()).toBe("");
  });

  it.each([
    { argv: ["export", "--bootstrap"], selection: undefined },
    {
      argv: ["export", REPOSITORY, "--bootstrap"],
      selection: { repo: REPOSITORY },
    },
    {
      argv: ["export", "--repo", "other/repository", "--bootstrap"],
      selection: { repo: "other/repository" },
    },
    {
      argv: ["export", "--workspace", "/work/repo", "--bootstrap"],
      selection: { workspace_path: "/work/repo" },
    },
  ])(
    "prints a scoped bootstrap line without resolving knowledge %#",
    async ({ argv, selection }) => {
      const current = fixture(argv);

      await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(0);

      expect(current.stdout()).toBe(
        selection === undefined
          ? `${REPO_KNOWLEDGE_BOOTSTRAP_INSTRUCTION}\n`
          : `Before modifying code, call the repo-knowledge MCP \`get_rules\` tool with ${JSON.stringify(selection)} and the files you expect to change.\n`,
      );
      expect(current.resolveMutation).not.toHaveBeenCalled();
      expect(current.resolveOperations).not.toHaveBeenCalled();
      expect(current.setup).not.toHaveBeenCalled();
      expect(current.doctorRun).not.toHaveBeenCalled();
      expect(current.stdout()).not.toContain("canonical fixture rule");
    },
  );

  it.each([
    {
      argv: ["export", "--format", "claude-md"],
      format: "claude-md",
      request: { origin: "all", store: "repository" },
    },
    {
      argv: [
        "export",
        "--format=agents-md",
        "--store",
        "all",
        "--repo",
        REPOSITORY,
        "--origin",
        "conversation",
      ],
      format: "agents-md",
      request: { origin: "conversation", repo: REPOSITORY, store: "all" },
    },
    {
      argv: ["export", REPOSITORY, "--format", "claude-md"],
      format: "claude-md",
      request: { origin: "all", repo: REPOSITORY, store: "repository" },
    },
    {
      argv: ["export", "--store", "global", "--format", "agents-md"],
      format: "agents-md",
      request: { origin: "all", store: "global" },
    },
  ])(
    "parses export --format into a rule export request %#",
    ({ argv, format, request }) => {
      expect(parseRepoKnowledgeCliArguments(argv, false)).toEqual({
        format,
        kind: "export-rules",
        request,
      });
    },
  );

  it.each([
    [["export"], "export requires --format claude-md|agents-md or --bootstrap"],
    [
      ["export", "--bootstrap", "--format", "claude-md"],
      "export accepts only one of --bootstrap or --format",
    ],
    [
      ["export", "--bootstrap", "--store", "global"],
      "--store is only supported with export --format",
    ],
    [
      ["export", "--bootstrap", "--origin", "all"],
      "--origin is only supported with export --format",
    ],
    [
      ["export", "--format", "claude-md", "--workspace", "/work/repo"],
      "export --format selects a repository with --repo, not --workspace",
    ],
    [
      [
        "export",
        "--format",
        "claude-md",
        "--store",
        "global",
        "--repo",
        REPOSITORY,
      ],
      "export --store global cannot be combined with a repository",
    ],
    [
      ["export", REPOSITORY, "--format", "claude-md", "--store", "global"],
      "export --store global cannot be combined with a repository",
    ],
    [["export", "--format", "markdown"], "format is invalid"],
    [
      ["export", "--format", "claude-md", "--store", "everything"],
      "store is invalid",
    ],
    [
      ["export", "--format", "claude-md", "--origin", "review"],
      "origin is invalid",
    ],
    [
      ["export", "--format", "claude-md", "--format", "agents-md"],
      "--format was repeated",
    ],
    [
      [
        "export",
        "--format",
        "claude-md",
        "--repo",
        REPOSITORY,
        "other/repository",
      ],
      "repository must not be supplied both positionally and by --repo",
    ],
    [
      ["export", "--format", "claude-md", "--repo", "bad"],
      "repository must use strict owner/name form",
    ],
  ])("rejects invalid export arguments %#", (argv, message) => {
    expect(() => parseRepoKnowledgeCliArguments(argv, false)).toThrow(
      expect.objectContaining({
        code: "CLI_ARGUMENT_INVALID",
        message: expect.stringContaining(message),
      }),
    );
  });

  it("prints an exported rule block on stdout only and never resolves services", async () => {
    const rules = [
      { hook: false, id: KNOWLEDGE_ID, rule: "Validate fields", scope: [] },
      {
        hook: true,
        id: KNOWLEDGE_ID,
        rule: "Never force-push",
        scope: ["src/**"],
      },
    ];
    const collect = vi.fn(async () => rules);
    const current = fixture([
      "export",
      "--format",
      "agents-md",
      "--store",
      "all",
      "--repo",
      REPOSITORY,
    ]);

    await expect(
      runRepoKnowledgeCli({ ...current.options, ruleExporter: { collect } }),
    ).resolves.toBe(0);

    expect(collect).toHaveBeenCalledWith({
      origin: "all",
      repo: REPOSITORY,
      store: "all",
    });
    expect(current.stdout()).toBe(
      renderRuleExport("agents-md", "all", rules).block,
    );
    expect(current.stderr()).toBe("");
    expect(current.resolveMutation).not.toHaveBeenCalled();
    expect(current.resolveOperations).not.toHaveBeenCalled();
    expect(current.setup).not.toHaveBeenCalled();
    expect(current.doctorRun).not.toHaveBeenCalled();
  });

  const rule = (text: string) => ({
    hook: false,
    id: KNOWLEDGE_ID,
    rule: text,
    scope: [],
  });
  it.each([
    {
      name: "notes an empty export on stderr",
      exporter: { collect: async () => [] },
      exitCode: 0,
      stdout: renderRuleExport("claude-md", "repository", []).block,
      stderr: "No active rules matched; the block has no rules.\n",
    },
    {
      name: "reports an unavailable exporter",
      exporter: undefined,
      exitCode: 1,
      stdout: "",
      stderr:
        "CLI_COMMAND_UNAVAILABLE: export --format is unavailable in this runtime\n",
    },
    {
      name: "notes rules whose marker text was escaped",
      exporter: { collect: async () => [rule("Keep <!-- x -->")] },
      exitCode: 0,
      stdout: renderRuleExport("claude-md", "repository", [
        rule("Keep <!-- x -->"),
      ]).block,
      stderr:
        "1 rule(s) contained HTML comment or block marker text; it was escaped (for example <!-- as &lt;!--) so the pasted block keeps its boundaries.\n",
    },
    {
      name: "reports an exporter error without printing a block",
      exporter: {
        collect: async () => {
          throw new RuleExportError(
            "RULE_EXPORT_REPOSITORY_UNRESOLVED",
            "no repository was selected",
          );
        },
      },
      exitCode: 1,
      stdout: "",
      stderr: "RULE_EXPORT_REPOSITORY_UNRESOLVED: no repository was selected\n",
    },
  ])(
    "export --format $name",
    async ({ exporter, exitCode, stdout, stderr }) => {
      const current = fixture(["export", "--format", "claude-md"]);

      await expect(
        runRepoKnowledgeCli({
          ...current.options,
          ...(exporter === undefined ? {} : { ruleExporter: exporter }),
        }),
      ).resolves.toBe(exitCode);

      expect(current.stdout()).toBe(stdout);
      expect(current.stderr()).toBe(stderr);
    },
  );

  it("rejects admin commands without a real input and output TTY", async () => {
    const current = fixture(["approve", KNOWLEDGE_ID, "--repo", REPOSITORY], {
      stdinIsTTY: false,
      stdoutIsTTY: false,
    });

    await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(1);

    expect(current.stderr()).toContain("CLI_TTY_REQUIRED");
    expect(current.resolveOperations).not.toHaveBeenCalled();
    expect(current.operations.admin.approve).not.toHaveBeenCalled();
  });

  it.each([
    { stdinIsTTY: false, stdoutIsTTY: true },
    { stdinIsTTY: true, stdoutIsTTY: false },
    { stdinIsTTY: false, stdoutIsTTY: false },
  ])("rejects review without real input and output TTY %#", async (tty) => {
    const current = fixture(["review", REPOSITORY], tty);

    await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(1);

    expect(current.stderr()).toContain("CLI_TTY_REQUIRED");
    expect(current.resolveOperations).not.toHaveBeenCalled();
    expect(current.operations.reviewInbox).not.toHaveBeenCalled();
  });

  it("reviews multiple knowledge and revision items in one session", async () => {
    const current = fixture(["review", REPOSITORY], {
      stdinIsTTY: true,
      stdoutIsTTY: true,
    });
    const knowledge = knowledgeInboxItem();
    const revision = revisionInboxItem();
    const skipped = knowledgeInboxItem({
      id: "kn_01ARZ3NDEKTSV4RRFFQ69G5FAW",
      rule: "Leave this item pending",
    });
    vi.mocked(current.operations.reviewInbox)
      .mockResolvedValueOnce(inboxPage([knowledge, revision, skipped]))
      .mockResolvedValueOnce(inboxPage([revision, skipped]))
      .mockResolvedValueOnce(inboxPage([skipped]))
      .mockResolvedValueOnce(inboxPage([skipped]));
    vi.mocked(current.options.io.input!)
      .mockResolvedValueOnce("approve")
      .mockResolvedValueOnce("reject")
      .mockResolvedValueOnce("skip");
    vi.mocked(
      current.operations.admin.approveReviewedKnowledge,
    ).mockResolvedValueOnce(undefined as never);
    vi.mocked(
      current.operations.admin.rejectReviewedRevision,
    ).mockResolvedValueOnce(undefined as never);

    await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(0);

    expect(
      current.operations.admin.approveReviewedKnowledge,
    ).toHaveBeenCalledWith({
      etag: knowledge.etag,
      id: knowledge.knowledge_id,
      revision: knowledge.revision,
    });
    expect(
      current.operations.admin.rejectReviewedRevision,
    ).toHaveBeenCalledWith({
      knowledge: {
        etag: revision.etag,
        id: revision.knowledge_id,
        revision: revision.revision,
      },
      proposalEtag: revision.proposal_etag,
      proposalId: revision.proposal_id,
    });
    expect(current.stdout()).toContain("Review inbox · 3 pending");
    expect(current.stdout()).toContain("Candidate rule");
    expect(current.stdout()).toContain("Revision proposal");
    expect(current.stdout()).toContain("Leave this item pending");
    expect(current.stdout()).toContain("discussion_r1");
    expect(current.stdout()).toContain("trusted");
    expect(current.stdout()).toContain("Possible active match");
    expect(current.stdout()).toContain("1 skipped");
  });

  it("neutralizes terminal controls in review content", async () => {
    const current = fixture(["review", REPOSITORY], {
      stdinIsTTY: true,
      stdoutIsTTY: true,
    });
    vi.mocked(current.operations.reviewInbox).mockResolvedValueOnce(
      inboxPage([
        knowledgeInboxItem({
          rule: "Unsafe\u001b[31m\nInjected\u202e rule",
        }),
      ]),
    );
    vi.mocked(current.options.io.input!).mockResolvedValueOnce("quit");

    await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(0);

    expect(current.stdout()).not.toContain("\u001b");
    expect(current.stdout()).not.toContain("\u202e");
    expect(current.stdout()).toContain(
      String.raw`Unsafe\u001b[31m\nInjected\u202e rule`,
    );
  });

  it("edits a candidate, displays its refreshed generation, and approves it", async () => {
    const current = fixture(["review", REPOSITORY], {
      stdinIsTTY: true,
      stdoutIsTTY: true,
    });
    const initial = knowledgeInboxItem();
    const edited = knowledgeInboxItem({
      etag: "d".repeat(64),
      revision: 2,
      rule: "Human edited rule",
    });
    vi.mocked(current.operations.reviewInbox)
      .mockResolvedValueOnce(inboxPage([initial]))
      .mockResolvedValueOnce(inboxPage([edited]))
      .mockResolvedValueOnce(inboxPage([]));
    vi.mocked(current.options.io.input!)
      .mockResolvedValueOnce("edit")
      .mockResolvedValueOnce("rule")
      .mockResolvedValueOnce("Human edited rule")
      .mockResolvedValueOnce("approve");
    vi.mocked(
      current.operations.admin.editReviewedKnowledge,
    ).mockResolvedValueOnce(undefined as never);
    vi.mocked(
      current.operations.admin.approveReviewedKnowledge,
    ).mockResolvedValueOnce(undefined as never);

    await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(0);

    expect(current.operations.admin.editReviewedKnowledge).toHaveBeenCalledWith(
      {
        etag: initial.etag,
        id: initial.knowledge_id,
        revision: 1,
      },
      { rule: "Human edited rule" },
    );
    expect(
      current.operations.admin.approveReviewedKnowledge,
    ).toHaveBeenLastCalledWith({
      etag: edited.etag,
      id: edited.knowledge_id,
      revision: 2,
    });
    expect(current.stdout()).toContain("Human edited rule");
    expect(current.stdout()).toContain("1 resolved, 1 edit(s)");
  });

  it("reloads only the conflicting item before accepting a later decision", async () => {
    const current = fixture(["review", REPOSITORY], {
      stdinIsTTY: true,
      stdoutIsTTY: true,
    });
    const initial = knowledgeInboxItem();
    const latest = knowledgeInboxItem({
      etag: "e".repeat(64),
      revision: 2,
      rule: "Concurrent human edit",
    });
    const unrelated = knowledgeInboxItem({
      id: "kn_01ARZ3NDEKTSV4RRFFQ69G5FAW",
      rule: "Unrelated newly ordered item",
    });
    vi.mocked(current.operations.reviewInbox)
      .mockResolvedValueOnce(inboxPage([initial]))
      .mockResolvedValueOnce(inboxPage([unrelated, latest]))
      .mockResolvedValueOnce(inboxPage([]));
    vi.mocked(current.options.io.input!)
      .mockResolvedValueOnce("approve")
      .mockResolvedValueOnce("approve");
    vi.mocked(current.operations.admin.approveReviewedKnowledge)
      .mockRejectedValueOnce(
        Object.assign(new Error("knowledge changed"), {
          code: "KNOWLEDGE_CONFLICT",
        }),
      )
      .mockResolvedValueOnce(undefined as never);

    await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(0);

    expect(current.stderr()).toContain("REVIEW_ITEM_CHANGED");
    expect(current.stdout()).toContain("Concurrent human edit");
    expect(current.stdout()).not.toContain("Unrelated newly ordered item");
    expect(
      current.operations.admin.approveReviewedKnowledge,
    ).toHaveBeenLastCalledWith({
      etag: latest.etag,
      id: latest.knowledge_id,
      revision: 2,
    });
  });

  it("handles empty, EOF, interrupt, and mid-session failure safely", async () => {
    const empty = fixture(["review", REPOSITORY], {
      stdinIsTTY: true,
      stdoutIsTTY: true,
    });
    await expect(runRepoKnowledgeCli(empty.options)).resolves.toBe(0);
    expect(empty.stdout()).toBe("Review inbox is empty.\n");
    expect(empty.options.io.input).not.toHaveBeenCalled();

    for (const inputCase of [
      {
        code: "CLI_INPUT_ENDED" as const,
        expectedExit: 0,
        message: "input ended",
      },
      {
        code: "CLI_INPUT_INTERRUPTED" as const,
        expectedExit: 130,
        message: "input interrupted",
      },
    ]) {
      const current = fixture(["review", REPOSITORY], {
        stdinIsTTY: true,
        stdoutIsTTY: true,
      });
      vi.mocked(current.operations.reviewInbox).mockResolvedValueOnce(
        inboxPage([knowledgeInboxItem()]),
      );
      vi.mocked(current.options.io.input!).mockRejectedValueOnce(
        new RepoKnowledgeCliError(
          inputCase.code,
          inputCase.message,
          inputCase.expectedExit,
        ),
      );
      await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(
        inputCase.expectedExit,
      );
      expect(current.stdout()).toContain("Review session paused");
      expect(
        current.operations.admin.approveReviewedKnowledge,
      ).not.toHaveBeenCalled();
    }

    const failed = fixture(["review", REPOSITORY], {
      stdinIsTTY: true,
      stdoutIsTTY: true,
    });
    vi.mocked(failed.operations.reviewInbox).mockResolvedValueOnce(
      inboxPage([knowledgeInboxItem()]),
    );
    vi.mocked(failed.options.io.input!).mockResolvedValueOnce("approve");
    vi.mocked(
      failed.operations.admin.approveReviewedKnowledge,
    ).mockRejectedValueOnce(new Error("disk unavailable"));
    await expect(runRepoKnowledgeCli(failed.options)).resolves.toBe(1);
    expect(failed.stderr()).toContain("disk unavailable");
  });

  it("routes TTY-only approve, edit, approve-revision, and add --active", async () => {
    const approve = fixture(["approve", KNOWLEDGE_ID, "--repo", REPOSITORY], {
      stdinIsTTY: true,
      stdoutIsTTY: true,
    });
    await expect(runRepoKnowledgeCli(approve.options)).resolves.toBe(0);
    expect(approve.operations.admin.approve).toHaveBeenCalledWith(KNOWLEDGE_ID);

    const edit = fixture(
      [
        "edit",
        KNOWLEDGE_ID,
        "--repo",
        REPOSITORY,
        "--rule",
        "Updated rule",
        "--scope",
        "src/**",
        "--scope",
        "test/**",
      ],
      { stdinIsTTY: true, stdoutIsTTY: true },
    );
    await expect(runRepoKnowledgeCli(edit.options)).resolves.toBe(0);
    expect(edit.operations.admin.edit).toHaveBeenCalledWith(KNOWLEDGE_ID, {
      rule: "Updated rule",
      scope: ["src/**", "test/**"],
    });

    const revision = fixture(
      ["approve-revision", "proposal_1", "--repo", REPOSITORY],
      { stdinIsTTY: true, stdoutIsTTY: true },
    );
    await expect(runRepoKnowledgeCli(revision.options)).resolves.toBe(0);
    expect(revision.operations.admin.approveRevision).toHaveBeenCalledWith(
      "proposal_1",
    );

    const add = fixture(
      [
        "add",
        "--active",
        "--repo",
        REPOSITORY,
        "--category",
        "architecture",
        "--detail",
        "Human-authored detail",
        "--rule",
        "Human-authored rule",
        "--severity",
        "must",
        "--scope",
        "src/**",
      ],
      { stdinIsTTY: true, stdoutIsTTY: true },
    );
    await expect(runRepoKnowledgeCli(add.options)).resolves.toBe(0);
    expect(add.operations.admin.addActive).toHaveBeenCalledWith({
      category: "architecture",
      detail: "Human-authored detail",
      rule: "Human-authored rule",
      scope: ["src/**"],
      severity: "must",
    });
  });

  it("parses related knowledge IDs on manual active knowledge", () => {
    expect(
      parseRepoKnowledgeCliArguments(
        [
          "add",
          "--active",
          "--category",
          "architecture",
          "--detail",
          "Detail",
          "--rule",
          "Rule",
          "--severity",
          "must",
          "--related-id",
          KNOWLEDGE_ID,
        ],
        true,
      ),
    ).toMatchObject({
      kind: "add-active",
      input: { related_ids: [KNOWLEDGE_ID] },
    });
  });

  it("preserves equals in values, repeated scopes, and option terminators", () => {
    expect(
      parseRepoKnowledgeCliArguments(
        [
          "edit",
          KNOWLEDGE_ID,
          "--detail=a=b",
          "--scope=src/**",
          "--scope",
          "test/**",
        ],
        true,
      ),
    ).toMatchObject({
      kind: "edit",
      patch: { detail: "a=b", scope: ["src/**", "test/**"] },
    });
    expect(
      parseRepoKnowledgeCliArguments(["list", "--", REPOSITORY], false),
    ).toEqual({
      kind: "list",
      selection: { repo: REPOSITORY },
    });
  });

  it.each([
    [["setup", "--json=false"], "--json does not accept a value"],
    [["setup", "--json", "--json"], "--json was repeated"],
    [
      ["list", "--repo", REPOSITORY, "--repo", REPOSITORY],
      "--repo was repeated",
    ],
    [["list", "--status="], "--status requires a value"],
    [["list", "--status"], "--status requires a value"],
    [["list", "--status", "--repo", REPOSITORY], "--status requires a value"],
    [["list", "--=active"], "empty option name"],
    [["list", "-x"], "unsupported short option -x"],
    [["list", "--", "--status=active"], "repository"],
    [["help", "extra"], "help does not accept arguments"],
    [["unknown-command"], "unknown command unknown-command"],
  ])("rejects invalid option syntax for %j", (argv, message) => {
    expect(() =>
      parseRepoKnowledgeCliArguments(argv as string[], false),
    ).toThrow(message);
  });

  it.each([
    [["record_outcome"], "CLI_COMMAND_UNAVAILABLE"],
    [["stats", REPOSITORY, "--bucket", "hour"], "CLI_ARGUMENT_INVALID"],
    [["stats", REPOSITORY, "--since", "yesterday"], "CLI_ARGUMENT_INVALID"],
    [["stats", REPOSITORY, "--until=2026-08-01"], "CLI_ARGUMENT_INVALID"],
    [["stats", REPOSITORY, "extra"], "CLI_ARGUMENT_INVALID"],
    [
      ["ingest", REPOSITORY, "42", "--since", "yesterday"],
      "CLI_ARGUMENT_INVALID",
    ],
    [["ingest", REPOSITORY, "42", "--since=yesterday"], "CLI_ARGUMENT_INVALID"],
    [["sync", REPOSITORY, "--since", "yesterday"], "CLI_ARGUMENT_INVALID"],
    [["sync", REPOSITORY, "extra"], "CLI_ARGUMENT_INVALID"],
    [
      [
        "setup",
        REPOSITORY,
        "--since",
        "2026-08-01T00:00:00.000Z",
        "--all-history",
      ],
      "CLI_ARGUMENT_INVALID",
    ],
    [["setup", REPOSITORY, "--since", "yesterday"], "CLI_ARGUMENT_INVALID"],
    [["sync", REPOSITORY, "--workspace", "/work/repo"], "CLI_ARGUMENT_INVALID"],
    [["list", REPOSITORY, "--status", "unknown"], "CLI_ARGUMENT_INVALID"],
    [["review", REPOSITORY, "--yes"], "CLI_ARGUMENT_INVALID"],
    [["redistill", REPOSITORY, "--all", "--failed"], "CLI_ARGUMENT_INVALID"],
    [["reconcile", REPOSITORY], "CLI_ARGUMENT_INVALID"],
    [["serve", "--repo", "not-a-repository"], "CLI_ARGUMENT_INVALID"],
  ])("returns a usage error for %j", async (argv, code) => {
    const current = fixture(argv as string[]);

    await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(2);

    expect(current.stderr()).toContain(code);
    expect(current.stdout()).toBe("");
  });

  it("documents sync and stats while keeping deferred commands out of help", () => {
    expect(REPO_KNOWLEDGE_CLI_HELP).toContain(
      "setup [repo] [--json] [--since <iso> | --all-history]",
    );
    expect(REPO_KNOWLEDGE_CLI_HELP).toContain("sync [repo] [--since <iso>]");
    expect(REPO_KNOWLEDGE_CLI_HELP).toContain(
      "stats [repo] [--bucket <mode>] [--since <iso>] [--until <iso>]",
    );
    expect(REPO_KNOWLEDGE_CLI_HELP).toContain("review [repo]");
    expect(REPO_KNOWLEDGE_CLI_HELP).not.toContain("\n  record_outcome");
    expect(parseRepoKnowledgeCliArguments([], false)).toEqual({
      kind: "serve",
      selection: {},
    });
  });

  it("forwards --max-prs to sync and rejects an invalid cap", async () => {
    const current = fixture(["sync", REPOSITORY, "--max-prs", "25"]);

    await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(0);
    expect(current.syncRepo).toHaveBeenCalledWith({ maxPullRequests: 25 });

    for (const value of ["0", "1.5", "10001"]) {
      const invalid = fixture(["sync", REPOSITORY, "--max-prs", value]);
      await expect(runRepoKnowledgeCli(invalid.options)).resolves.toBe(2);
      expect(invalid.syncRepo).not.toHaveBeenCalled();
    }
  });

  it("routes sync through the same mutation service resolver as MCP", async () => {
    const current = fixture([
      "sync",
      REPOSITORY,
      "--since",
      "2026-08-01T00:00:00.000Z",
    ]);

    await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(0);

    expect(current.resolveMutation).toHaveBeenCalledWith({ repo: REPOSITORY });
    expect(current.syncRepo).toHaveBeenCalledWith({
      since: "2026-08-01T00:00:00.000Z",
    });
    expect(JSON.parse(current.stdout())).toEqual({
      deferred: 0,
      discovered: 2,
      failed: 0,
      failures: [],
      has_more: false,
      ingested: 1,
      jobs_created: 1,
      next_cursor: null,
      unchanged: 1,
    });
    expect(current.stderr()).toBe("");
  });

  it("omits since from the sync request when the flag is absent", async () => {
    const current = fixture(["sync", "--workspace", "/work/repo"]);

    await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(0);

    expect(current.resolveMutation).toHaveBeenCalledWith({
      workspacePath: "/work/repo",
    });
    expect(current.syncRepo).toHaveBeenCalledWith({});
  });

  it.each([
    ["sync", ["sync", REPOSITORY]],
    ["stats", ["stats", REPOSITORY]],
    ["doctor", ["doctor", REPOSITORY]],
  ])(
    "keeps %s machine output free of interactive progress",
    async (_name, argv) => {
      const current = fixture(argv);
      const activity = vi.fn();
      current.options.io.activity = activity;

      await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(0);

      expect(() => JSON.parse(current.stdout())).not.toThrow();
      expect(activity).not.toHaveBeenCalled();
    },
  );

  it("exits non-zero with an operator diagnostic on a partial sync failure", async () => {
    const current = fixture(["sync", REPOSITORY]);
    current.syncRepo.mockResolvedValueOnce({
      deferred: 0,
      discovered: 3,
      failed: 1,
      failures: [{ message: "ingest fixture failure", pr_number: 2 }],
      has_more: true,
      ingested: 1,
      jobs_created: 1,
      next_cursor: null,
      unchanged: 0,
    });

    await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(
      REPO_KNOWLEDGE_CLI_EXIT.failure,
    );

    expect(JSON.parse(current.stdout())).toMatchObject({
      failed: 1,
      failures: [{ message: "ingest fixture failure", pr_number: 2 }],
    });
    expect(current.stderr()).toContain("SYNC_PARTIAL_FAILURE");
    expect(current.stderr()).toContain("PR #2");
    expect(current.stderr()).toContain("last contiguous");
  });

  describe("ingest-conversations", () => {
    const completed = {
      counts: {
        by_source: { "claude-code": 1, codex: 0 },
        excluded_by_reason: {},
        files_read: 1,
        lines_read: 2,
        stored: 1,
      },
      dry_run: false,
      state: "completed",
      truncated: false,
    } as const;

    function withIngest(
      argv: readonly string[],
      result: Awaited<
        ReturnType<
          NonNullable<
            RunRepoKnowledgeCliOptions["conversationIngest"]
          >["ingest"]
        >
      > = completed,
    ) {
      const current = fixture(argv);
      const ingest = vi.fn<
        NonNullable<RunRepoKnowledgeCliOptions["conversationIngest"]>["ingest"]
      >(async () => result);
      return {
        ...current,
        ingest,
        options: { ...current.options, conversationIngest: { ingest } },
      };
    }

    it("parses its options and rejects bad ones", () => {
      expect(
        parseRepoKnowledgeCliArguments(["ingest-conversations"], false),
      ).toEqual({ kind: "ingest-conversations", request: {} });
      expect(
        parseRepoKnowledgeCliArguments(
          [
            "ingest-conversations",
            "--dry-run",
            "--json",
            "--source",
            "codex",
            "--since",
            "2026-11-01T00:00:00.000Z",
          ],
          false,
        ),
      ).toEqual({
        kind: "ingest-conversations",
        request: {
          dryRun: true,
          since: "2026-11-01T00:00:00.000Z",
          source: "codex",
        },
      });
      for (const argv of [
        ["ingest-conversations", "--source", "cursor"],
        ["ingest-conversations", "--since", "yesterday"],
        ["ingest-conversations", "extra"],
      ]) {
        expect(() => parseRepoKnowledgeCliArguments(argv, false)).toThrow(
          expect.objectContaining({ code: "CLI_ARGUMENT_INVALID" }),
        );
      }
    });

    it("prints counts as JSON and exits 0 when completed or disabled", async () => {
      const current = withIngest([
        "ingest-conversations",
        "--source",
        "all",
        "--dry-run",
      ]);
      await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(0);
      expect(current.ingest).toHaveBeenCalledWith({
        dryRun: true,
        source: "all",
      });
      expect(JSON.parse(current.stdout())).toEqual(completed);

      const disabled = withIngest(["ingest-conversations"], {
        missing_settings: ["conversation-distillation.json"],
        state: "disabled",
      });
      await expect(runRepoKnowledgeCli(disabled.options)).resolves.toBe(0);
      expect(JSON.parse(disabled.stdout())).toMatchObject({
        state: "disabled",
      });
    });

    it("exits 1 while a key reset is pending", async () => {
      const current = withIngest(["ingest-conversations"], {
        state: "reset_pending",
      });
      await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(
        REPO_KNOWLEDGE_CLI_EXIT.failure,
      );
      expect(current.stderr()).toContain("CONVERSATION_RESET_PENDING");
    });

    it("fails when the runtime has no ingest service", async () => {
      const current = fixture(["ingest-conversations"]);
      await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(
        REPO_KNOWLEDGE_CLI_EXIT.failure,
      );
      expect(current.stderr()).toContain("CLI_COMMAND_UNAVAILABLE");
    });

    it("runs after sync with --ingest-conversations, one JSON line each", async () => {
      expect(
        parseRepoKnowledgeCliArguments(
          ["sync", REPOSITORY, "--ingest-conversations"],
          false,
        ),
      ).toMatchObject({ ingestConversations: true, kind: "sync" });
      const current = withIngest([
        "sync",
        REPOSITORY,
        "--ingest-conversations",
      ]);
      await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(0);
      const lines = current.stdout().trim().split("\n");
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[1]!)).toEqual(completed);
      expect(current.ingest).toHaveBeenCalledWith({});

      const pending = withIngest(
        ["sync", REPOSITORY, "--ingest-conversations"],
        {
          state: "reset_pending",
        },
      );
      await expect(runRepoKnowledgeCli(pending.options)).resolves.toBe(
        REPO_KNOWLEDGE_CLI_EXIT.failure,
      );

      const plain = withIngest(["sync", REPOSITORY]);
      await expect(runRepoKnowledgeCli(plain.options)).resolves.toBe(0);
      expect(plain.ingest).not.toHaveBeenCalled();
    });

    it("skips a busy ingest after sync and keeps the sync exit code", async () => {
      const argv = ["sync", REPOSITORY, "--ingest-conversations"];
      const lockError = new FileLockTimeoutError(
        "/storage/conversations/.lock",
      );
      const current = withIngest(argv);
      current.ingest.mockRejectedValueOnce(lockError);

      await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(0);
      const lines = current.stdout().trim().split("\n");
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[1]!)).toEqual({
        reason: "CONVERSATION_INGEST_ALREADY_RUNNING",
        skipped: true,
      });
      expect(current.stderr()).toBe("");

      const standalone = withIngest(["ingest-conversations"]);
      standalone.ingest.mockRejectedValueOnce(lockError);
      await expect(runRepoKnowledgeCli(standalone.options)).resolves.toBe(
        REPO_KNOWLEDGE_CLI_EXIT.failure,
      );
      expect(standalone.stderr()).toContain("LOCK_TIMEOUT");
    });

    it("reports a busy ingest even when sync throws", async () => {
      const current = withIngest([
        "sync",
        REPOSITORY,
        "--ingest-conversations",
      ]);
      current.syncRepo.mockRejectedValueOnce(
        Object.assign(new Error("GITHUB_UNREACHABLE: offline"), {
          code: "GITHUB_UNREACHABLE",
        }),
      );
      current.ingest.mockRejectedValueOnce(
        new FileLockTimeoutError("/storage/conversations/.lock"),
      );

      await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(
        REPO_KNOWLEDGE_CLI_EXIT.failure,
      );
      expect(JSON.parse(current.stdout())).toEqual({
        reason: "CONVERSATION_INGEST_ALREADY_RUNNING",
        skipped: true,
      });
      expect(current.stderr()).toContain("GITHUB_UNREACHABLE");
      expect(current.stderr()).not.toContain("LOCK_TIMEOUT");
    });

    it("reports other ingest failures after a successful sync", async () => {
      const current = withIngest([
        "sync",
        REPOSITORY,
        "--ingest-conversations",
      ]);
      current.ingest.mockRejectedValueOnce(new Error("ingest broke"));

      await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(
        REPO_KNOWLEDGE_CLI_EXIT.failure,
      );
      expect(current.stderr()).toContain("ingest broke");
    });

    it("ingests even when the sync fails, and keeps the sync's result", async () => {
      const argv = ["sync", REPOSITORY, "--ingest-conversations"];
      const partial = withIngest(argv);
      partial.syncRepo.mockResolvedValueOnce({
        deferred: 0,
        discovered: 1,
        failed: 1,
        failures: [{ message: "fixture failure", pr_number: 2 }],
        has_more: false,
        ingested: 0,
        jobs_created: 0,
        next_cursor: null,
        unchanged: 0,
      });
      await expect(runRepoKnowledgeCli(partial.options)).resolves.toBe(
        REPO_KNOWLEDGE_CLI_EXIT.failure,
      );
      expect(partial.stderr()).toContain("SYNC_PARTIAL_FAILURE");
      expect(partial.ingest).toHaveBeenCalledTimes(1);

      // Offline: the sync throws, the local ingest still runs.
      const offline = withIngest(argv);
      offline.syncRepo.mockRejectedValueOnce(
        Object.assign(new Error("GITHUB_UNREACHABLE: offline"), {
          code: "GITHUB_UNREACHABLE",
        }),
      );
      await expect(runRepoKnowledgeCli(offline.options)).resolves.toBe(
        REPO_KNOWLEDGE_CLI_EXIT.failure,
      );
      expect(offline.ingest).toHaveBeenCalledTimes(1);
      expect(JSON.parse(offline.stdout())).toEqual(completed);
      expect(offline.stderr()).toContain("GITHUB_UNREACHABLE");

      // Both fail: the sync's error is the one reported.
      const both = withIngest(argv);
      both.syncRepo.mockRejectedValueOnce(
        Object.assign(new Error("GITHUB_UNREACHABLE: offline"), {
          code: "GITHUB_UNREACHABLE",
        }),
      );
      both.ingest.mockRejectedValueOnce(new Error("ingest broke"));
      await expect(runRepoKnowledgeCli(both.options)).resolves.toBe(
        REPO_KNOWLEDGE_CLI_EXIT.failure,
      );
      expect(both.stderr()).toContain("GITHUB_UNREACHABLE");
      expect(both.stderr()).not.toContain("ingest broke");
    });

    it("passes --allow-conversation-ingest to serve", async () => {
      const current = fixture(["serve", "--allow-conversation-ingest"]);
      await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(0);
      expect(current.serve).toHaveBeenCalledWith({
        allowConversationIngest: true,
      });
    });
  });

  it("routes stats through the CLI operations resolver with a parsed window", async () => {
    const current = fixture([
      "stats",
      REPOSITORY,
      "--bucket",
      "day",
      "--since",
      "2026-08-01T00:00:00.000Z",
      "--until",
      "2026-08-02T00:00:00.000Z",
    ]);

    await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(0);

    expect(current.resolveOperations).toHaveBeenCalledWith({
      repo: REPOSITORY,
    });
    expect(current.operations.stats).toHaveBeenCalledWith({
      bucket: "day",
      since: "2026-08-01T00:00:00.000Z",
      until: "2026-08-02T00:00:00.000Z",
    });
    expect(JSON.parse(current.stdout())).toEqual(zeroStats());
    expect(current.stderr()).toBe("");
  });

  it("omits absent stats options and accepts a workspace selection", async () => {
    const current = fixture(["stats", "--workspace", "/work/repo"]);

    await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(0);

    expect(current.resolveOperations).toHaveBeenCalledWith({
      workspacePath: "/work/repo",
    });
    expect(current.operations.stats).toHaveBeenCalledWith({});
  });

  it("maps stats window rejections to usage exits", async () => {
    const current = fixture([
      "stats",
      REPOSITORY,
      "--bucket",
      "day",
      "--since",
      "2026-08-01T00:00:00.000Z",
    ]);
    vi.mocked(current.operations.stats).mockRejectedValueOnce(
      new StatsReadError(
        "STATS_WINDOW_REQUIRED",
        'bucket "day" requires both since and until',
      ),
    );

    await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(
      REPO_KNOWLEDGE_CLI_EXIT.usage,
    );

    expect(current.stdout()).toBe("");
    expect(current.stderr()).toContain("STATS_WINDOW_REQUIRED");
  });

  it("keeps stats canonical read failures on the failure exit code", async () => {
    const current = fixture(["stats", REPOSITORY]);
    vi.mocked(current.operations.stats).mockRejectedValueOnce(
      new StatsReadError(
        "STATS_SYNC_CHECKPOINT_REPOSITORY_MISMATCH",
        "stored sync checkpoint belongs to another repository",
      ),
    );

    await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(
      REPO_KNOWLEDGE_CLI_EXIT.failure,
    );

    expect(current.stdout()).toBe("");
    expect(current.stderr()).toContain(
      "STATS_SYNC_CHECKPOINT_REPOSITORY_MISMATCH",
    );
  });

  it("reports an overlapping sync as a structured skip with exit 75", async () => {
    const current = fixture(["sync", REPOSITORY]);
    current.syncRepo.mockRejectedValueOnce(
      new SyncRepoError(
        "SYNC_ALREADY_RUNNING",
        "another sync of owner/repository holds the lock",
      ),
    );

    await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(
      REPO_KNOWLEDGE_CLI_EXIT.alreadyRunning,
    );

    expect(REPO_KNOWLEDGE_CLI_EXIT.alreadyRunning).toBe(75);
    expect(JSON.parse(current.stdout())).toEqual({
      reason: "SYNC_ALREADY_RUNNING",
      skipped: true,
    });
    expect(current.stderr()).toBe(
      "SYNC_ALREADY_RUNNING: another sync of owner/repository holds the lock\n",
    );
  });

  it("propagates sync service error codes to stderr with a failure exit", async () => {
    const current = fixture(["sync", REPOSITORY]);
    current.syncRepo.mockRejectedValueOnce(
      Object.assign(
        new Error(
          "SYNC_SINCE_BEYOND_CHECKPOINT: --since is not strictly older",
        ),
        { code: "SYNC_SINCE_BEYOND_CHECKPOINT" },
      ),
    );

    await expect(runRepoKnowledgeCli(current.options)).resolves.toBe(
      REPO_KNOWLEDGE_CLI_EXIT.failure,
    );

    expect(current.stdout()).toBe("");
    expect(current.stderr()).toContain("SYNC_SINCE_BEYOND_CHECKPOINT");
  });
});

type KnowledgeInboxItem = Extract<ReviewInboxItem, { kind: "knowledge" }>;
type RevisionInboxItem = Extract<
  ReviewInboxItem,
  { kind: "revision_proposal" }
>;

function knowledgeInboxItem(
  overrides: {
    readonly etag?: string;
    readonly id?: string;
    readonly revision?: number;
    readonly rule?: string;
  } = {},
): KnowledgeInboxItem {
  const id = overrides.id ?? KNOWLEDGE_ID;
  const actor = {
    actor_id: "U_reviewer",
    actor_kind: "user" as const,
    comment_id: "comment-review-1",
    login: "alice",
    provider: "human" as const,
    trust: "trusted" as const,
  };
  return {
    category: "architecture",
    created_at: "2026-08-09T00:00:00.000Z",
    detail: "Review this candidate detail.",
    etag: overrides.etag ?? "a".repeat(64),
    evidence: [
      {
        actors: [actor],
        comment_ids: [actor.comment_id],
        evidence_id: "ev_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        observed_at: "2026-08-09T00:00:00.000Z",
        originator: actor,
        sources: ["human"],
        status: "active",
        url: "https://github.com/owner/repository/pull/1#discussion_r1",
      },
    ],
    item_id: id,
    kind: "knowledge",
    knowledge_id: id,
    knowledge_status: "proposed",
    origin: { type: "distilled" },
    possible_matches: [
      {
        etag: "f".repeat(64),
        id: "kn_01ARZ3NDEKTSV4RRFFQ69G5FAY",
        revision: 1,
        rule: "Possible active match",
        scope: ["src/**"],
        severity: "should",
        status: "active",
      },
    ],
    proposal_etag: null,
    proposal_id: null,
    proposal_patch: null,
    related_ids: [],
    revision: overrides.revision ?? 1,
    rule: overrides.rule ?? "Review this candidate",
    scope: ["src/**"],
    severity: "should",
    sources: ["human"],
    status: "proposed",
    trust_classes: ["trusted"],
    updated_at: "2026-08-09T00:00:00.000Z",
  };
}

function revisionInboxItem(): RevisionInboxItem {
  return {
    category: "architecture",
    created_at: "2026-08-09T00:01:00.000Z",
    detail: "Review this revision detail.",
    etag: "b".repeat(64),
    evidence: [],
    item_id: "proposal-cli-review",
    kind: "revision_proposal",
    knowledge_id: "kn_01ARZ3NDEKTSV4RRFFQ69G5FAX",
    knowledge_status: "active",
    origin: { type: "manual" },
    possible_matches: [],
    proposal_etag: "c".repeat(64),
    proposal_id: "proposal-cli-review",
    proposal_patch: { rule: "Review this revision" },
    related_ids: [],
    revision: 1,
    rule: "Review this revision",
    scope: ["src/**"],
    severity: "should",
    sources: [],
    status: "pending",
    trust_classes: [],
    updated_at: "2026-08-09T00:01:00.000Z",
  };
}

function inboxPage(items: readonly ReviewInboxItem[]) {
  return {
    items: [...items],
    next_cursor: null,
    repo: REPOSITORY,
    total_count: items.length,
  };
}

/** Captures CLI output and supplies isolated, deterministic service doubles. */
function fixture(
  argv: readonly string[],
  tty: { readonly stdinIsTTY: boolean; readonly stdoutIsTTY: boolean } = {
    stdinIsTTY: false,
    stdoutIsTTY: false,
  },
) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: RepoKnowledgeCliIo = {
    ...tty,
    confirm: vi.fn(async () => false),
    input: vi.fn(async () => "claude-test"),
    writeStderr: (value) => stderr.push(value),
    writeStdout: (value) => stdout.push(value),
  };
  const ingestPullRequest = vi.fn<
    KnowledgeMutationOperations["ingestPullRequest"]
  >(async () => ({
    changed_threads: 0,
    distilled: 0,
    jobs_created: 1,
    new_threads: 1,
    pending: 1,
    repo_id: "R_repository",
    snapshot_id: "snap_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    unchanged: 0,
    warnings: [],
  }));
  const syncRepo = vi.fn<KnowledgeMutationOperations["syncRepo"]>(async () => ({
    deferred: 0,
    discovered: 2,
    failed: 0,
    failures: [],
    has_more: false,
    ingested: 1,
    jobs_created: 1,
    next_cursor: null,
    unchanged: 1,
  }));
  const unavailable = async (): Promise<never> => {
    throw new Error("not used by CLI fixture");
  };
  const mutationOperations: KnowledgeMutationOperations = {
    addKnowledge: unavailable,
    ingestPullRequest,
    prepareDistillation: unavailable,
    recordOutcome: unavailable,
    submitExtract: unavailable,
    submitFinalize: unavailable,
    syncRepo,
    updateKnowledge: unavailable,
  };
  const resolveMutation = vi.fn<KnowledgeMutationServiceResolver["resolve"]>(
    async () => mutationOperations,
  );
  const mutationServiceResolver: KnowledgeMutationServiceResolver = {
    resolve: resolveMutation,
  };
  const operations: CliRepositoryOperations = {
    admin: {
      addActive: vi.fn(async () => ({ confirmed: false as const })),
      approve: vi.fn(async () => ({ confirmed: false as const })),
      approveReviewedKnowledge: vi.fn(async () => {
        throw new Error("not used by CLI fixture");
      }),
      approveReviewedRevision: vi.fn(async () => {
        throw new Error("not used by CLI fixture");
      }),
      approveRevision: vi.fn(async () => ({ confirmed: false as const })),
      edit: vi.fn(async () => ({ confirmed: false as const })),
      editReviewedKnowledge: vi.fn(async () => {
        throw new Error("not used by CLI fixture");
      }),
      editReviewedRevision: vi.fn(async () => {
        throw new Error("not used by CLI fixture");
      }),
      reject: vi.fn(async () => ({ confirmed: false as const })),
      rejectReviewedKnowledge: vi.fn(async () => {
        throw new Error("not used by CLI fixture");
      }),
      rejectReviewedRevision: vi.fn(async () => {
        throw new Error("not used by CLI fixture");
      }),
    },
    distill: vi.fn(async () => ({ distilled: 0, pending: 1 })),
    listKnowledge: vi.fn(async () => ({
      knowledge: [
        {
          applied_count: 0,
          evidence_count: 0,
          id: KNOWLEDGE_ID,
          revision: 1,
          rule: "canonical fixture rule",
          severity: "must",
          status: "proposed" as const,
          violation_count: 0,
        },
      ],
      repo: REPOSITORY,
      revision_proposals: [],
    })),
    reconcileDerivedMetadata: vi.fn(async () => ({
      repo: REPOSITORY,
      transaction_id: null,
      unchanged: 0,
      written: 0,
    })),
    redistill: vi.fn(async () => ({
      created_jobs: 0,
      reclassified_comments: 0,
      reset_jobs: 0,
      selected_threads: 0,
      unchanged: 0,
    })),
    reviewInbox: vi.fn(async () => ({
      items: [],
      next_cursor: null,
      repo: REPOSITORY,
      total_count: 0,
    })),
    reindex: vi.fn(async () => ({
      evidence: 0,
      jobs: 0,
      knowledge: 0,
      repo: REPOSITORY,
      submissions: 0,
    })),
    stats: vi.fn(async () => zeroStats()),
  };
  const resolveOperations = vi.fn<CliRepositoryOperationsResolver["resolve"]>(
    async () => operations,
  );
  const operationsResolver: CliRepositoryOperationsResolver = {
    resolve: resolveOperations,
  };
  const serve = vi.fn(async () => undefined);
  const doctorRun = vi.fn<RepoKnowledgeDoctorLike["run"]>(async () => ({
    checks: [],
    ok: true,
    summary: { fail: 0, pass: 0, warn: 0 },
  }));
  const setup = vi.fn<RunRepoKnowledgeCliOptions["setup"]>(async () =>
    setupResult(),
  );
  return {
    doctorRun,
    ingestPullRequest,
    operations,
    options: {
      argv,
      doctor: { run: doctorRun },
      io,
      mutationServiceResolver,
      operationsResolver,
      serve,
      setup,
    },
    resolveMutation,
    resolveOperations,
    serve,
    setup,
    stderr: () => stderr.join(""),
    stdout: () => stdout.join(""),
    syncRepo,
  };
}

/** Supplies a safe-default setup result with explicit global and repository consent fields. */
function setupResult(): GuidedSetupResult {
  return {
    config_path: "/storage/config.json",
    doctor: { fail: 0, pass: 6, warn: 0 },
    initial_sync: {
      scope: { mode: "since", since: "2026-05-11T00:00:00.000Z" },
      summary: {
        deferred: 0,
        discovered: 2,
        failed: 0,
        failures: [],
        has_more: false,
        ingested: 2,
        jobs_created: 2,
        next_cursor: null,
        unchanged: 0,
      },
    },
    repository: {
      id: "R_repository",
      name: REPOSITORY,
      storage_path: "/storage/repos/R_repository",
      workspace_path: "/work/repo",
    },
    resumed: false,
    state_path: "/storage/repos/R_repository/setup-state.json",
    storage_root: "/storage",
    transmission: {
      host_assisted: false,
      merge_classifier: false,
      provider: false,
      global_defaults: { provider: false, merge_classifier: false },
      repository_overrides: { provider: null, merge_classifier: null },
    },
    trust: { candidates: 0, selected: [] },
  };
}

function zeroStats(): RepositoryStats {
  return {
    buckets: null,
    canonical_digest: "a".repeat(64),
    evidence: {
      by_source: { bugbot: 0, devin: 0, greptile: 0, human: 0, other: 0 },
      by_status: { active: 0, superseded: 0, withdrawn: 0 },
      eligible_for_count: 0,
      total: 0,
    },
    jobs: {
      by_state: {
        awaiting_finalize: 0,
        done: 0,
        failed: 0,
        pending: 0,
        processing: 0,
        skipped: 0,
      },
      total: 0,
    },
    knowledge: {
      by_category: {
        architecture: 0,
        docs: 0,
        "error-handling": 0,
        naming: 0,
        other: 0,
        perf: 0,
        security: 0,
        style: 0,
        test: 0,
      },
      by_severity: { consider: 0, must: 0, should: 0 },
      by_status: {
        active: 0,
        deprecated: 0,
        proposed: 0,
        rejected: 0,
        stale: 0,
      },
      total: 0,
    },
    operations: {
      failed_jobs: 0,
      last_sync_checkpoint_at: null,
      last_sync_success_at: null,
      pending_jobs: 0,
    },
    outcomes: {
      by_type: {
        applied: 0,
        false_positive: 0,
        not_applicable: 0,
        violated: 0,
      },
      total: 0,
    },
    repo: REPOSITORY,
    stats_schema_version: 1,
    sync: { last_checkpoint: null, last_run: null, last_success_at: null },
    window: { bucket: "total", since: null, timezone: "UTC", until: null },
  };
}
