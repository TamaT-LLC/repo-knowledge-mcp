import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp } from "node:fs/promises";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CanonicalCliRepositoryService,
  CanonicalTransactionStore,
  DistillJobCoordinator,
  GitHubIngestService,
  ModelPlaneKnowledgeService,
  RepoKnowledgeConfigSchema,
  computeOutputSchemaDigest,
  computePromptDigest,
  parseKnowledgeBodyCodeExample,
  renderKnowledgeBodyWithCodeExample,
  type CanonicalProjectionSnapshot,
  type CompleteGitHubPullRequestSnapshot,
  type CompleteSnapshotFetcher,
  type GitHubReviewActor,
  type GitHubReviewComment,
  type IngestRepositoryResolver,
  type ProviderPostIngestRunner,
  type RepositoryResolution,
} from "../src/experimental.js";

type Comments = CanonicalProjectionSnapshot["domain"]["comments"];

const REPOSITORY = "owner/repository";
const REPOSITORY_ID = "R_repository";
const SNAPSHOT_ID = "snap_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const OUTPUT_DIGEST = computeOutputSchemaDigest({ type: "object" });
const PROMPT_DIGEST = computePromptDigest("distill-v1\n");
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map(async (root) => rm(root, { force: true, recursive: true })),
  );
});

describe("CanonicalCliRepositoryService", () => {
  it("reindexes only SQLite and exposes canonical read models", async () => {
    const fixture = await createKnowledgeFixture();
    const knowledgePath = join(
      fixture.root,
      "knowledge",
      `${fixture.knowledgeId}.md`,
    );
    const before = await readFile(knowledgePath);

    const result = await fixture.service.reindex();

    expect(result).toMatchObject({
      evidence: 0,
      jobs: 0,
      knowledge: 1,
      repo: REPOSITORY,
      submissions: 0,
    });
    expect(await readFile(knowledgePath)).toEqual(before);
    expect(
      await fixture.service.listKnowledge({ status: "proposed" }),
    ).toMatchObject({
      knowledge: [
        expect.objectContaining({
          id: fixture.knowledgeId,
          status: "proposed",
        }),
      ],
      repo: REPOSITORY,
    });
    await expect(fixture.service.reviewInbox()).resolves.toMatchObject({
      items: [
        expect.objectContaining({
          item_id: fixture.knowledgeId,
          kind: "knowledge",
          status: "proposed",
        }),
      ],
      next_cursor: null,
      repo: REPOSITORY,
      total_count: 1,
    });
    await expect(
      readFile(join(fixture.root, "index.sqlite")),
    ).resolves.not.toHaveLength(0);
  });

  it("reindexes example-bearing documents without losing body, marker, or search hits", async () => {
    const root = await createRoot();
    const store = new CanonicalTransactionStore(root);
    const model = new ModelPlaneKnowledgeService({
      repo: REPOSITORY,
      repoId: REPOSITORY_ID,
      repository: store,
    });
    const example = {
      content: "const result = await invoke();\nnotifyFailure(result);",
      evidence_comment_ids: ["comment-example"],
      generated_example: true as const,
      language: "typescript",
    };
    const added = await model.addKnowledge({
      category: "error-handling",
      detail: renderKnowledgeBodyWithCodeExample(
        "Surface backend errors to the UI layer.",
        example,
      ),
      rule: "Report backend errors",
      scope: ["src/**"],
      severity: "should",
    });
    const knowledgePath = join(root, "knowledge", `${added.id}.md`);
    const before = await readFile(knowledgePath);
    await rm(join(root, "index.sqlite"), { force: true });

    const result = await maintenance(store).reindex();

    expect(result).toMatchObject({ knowledge: 1, repo: REPOSITORY });
    expect(await readFile(knowledgePath)).toEqual(before);
    const document = await store.readKnowledge(`knowledge/${added.id}.md`);
    expect(parseKnowledgeBodyCodeExample(document.body).code_example).toEqual(
      example,
    );
    const search = await store.searchKnowledge({
      query: "notifyFailure",
      repoId: REPOSITORY_ID,
      statuses: ["proposed"],
    });
    expect(search.hits.map((hit) => hit.id)).toEqual([added.id]);
  });

  it("writes derived metadata through one canonical transaction and then no-ops", async () => {
    const fixture = await createKnowledgeFixture();

    const first = await fixture.service.reconcileDerivedMetadata();

    expect(first).toMatchObject({
      repo: REPOSITORY,
      transaction_id: expect.stringMatching(/^txn_/u),
      unchanged: 0,
      written: 1,
    });
    const document = await fixture.store.readKnowledge(
      `knowledge/${fixture.knowledgeId}.md`,
    );
    expect(document.frontmatter).toMatchObject({
      applied_count: 0,
      evidence_count: 0,
      representative_evidence: [],
      revision: 2,
      sources: [],
      violation_count: 0,
    });

    await expect(fixture.service.reconcileDerivedMetadata()).resolves.toEqual({
      repo: REPOSITORY,
      transaction_id: null,
      unchanged: 1,
      written: 0,
    });
  });

  it("reclassifies a configured bot and creates a job without refetching GitHub", async () => {
    const root = await createRoot();
    const fetcher = new OneSnapshotFetcher(botSnapshot());
    const ingester = new GitHubIngestService({
      outputSchemaDigest: OUTPUT_DIGEST,
      promptDigest: PROMPT_DIGEST,
      repositoryContext: {},
      repositoryResolver: new FixedResolver(root),
      snapshotClient: fetcher,
      trust: RepoKnowledgeConfigSchema.parse({}).trust,
    });
    await expect(
      ingester.ingest({ pr_number: 7, repo: REPOSITORY }),
    ).resolves.toMatchObject({ jobs_created: 0, pending: 0 });
    const store = new CanonicalTransactionStore(root);
    const service = maintenance(store, {
      trust: {
        aiReviewers: { "greptile-apps[bot]": "greptile" },
      },
    });

    const result = await service.redistill({
      author: "greptile-apps[bot]",
      selector: "author",
    });

    expect(result).toEqual({
      created_jobs: 1,
      reclassified_comments: 1,
      reset_jobs: 0,
      selected_threads: 1,
      unchanged: 0,
    });
    expect(fetcher.calls).toBe(1);
    const snapshot = await store.readSnapshot();
    expect(snapshot.domain.comments).toEqual([
      expect.objectContaining({
        actor: expect.objectContaining({
          login: "greptile-apps[bot]",
          provider: "greptile",
          trust: "trusted",
        }),
      }),
    ]);
    expect(snapshot.domain.distillJobs).toEqual([
      expect.objectContaining({ state: "pending", thread_id: "thread-1" }),
    ]);
  });

  it("resets a failed provider job selected by --failed", async () => {
    const root = await createRoot();
    const config = RepoKnowledgeConfigSchema.parse({
      trust: {
        aiReviewers: { "greptile-apps[bot]": "greptile" },
      },
    });
    const ingester = new GitHubIngestService({
      outputSchemaDigest: OUTPUT_DIGEST,
      promptDigest: PROMPT_DIGEST,
      repositoryContext: {},
      repositoryResolver: new FixedResolver(root),
      snapshotClient: new OneSnapshotFetcher(botSnapshot()),
      trust: config.trust,
    });
    await ingester.ingest({ pr_number: 7, repo: REPOSITORY });
    const store = new CanonicalTransactionStore(root);
    const initial = await store.readSnapshot();
    const job = initial.domain.distillJobs[0]!;
    const coordinator = new DistillJobCoordinator(store, {
      nextLeaseToken: () => "provider-lease",
    });
    const lease = await coordinator.acquireLease({
      job_id: job.job_id,
      repo_id: REPOSITORY_ID,
    });
    expect(lease).not.toBeNull();
    await coordinator.fail({
      ...lease!,
      failure_kind: "system",
      last_error: "provider unavailable",
    });

    const result = await maintenance(store, config).redistill({
      selector: "failed",
    });

    expect(result).toMatchObject({
      created_jobs: 0,
      reset_jobs: 1,
      selected_threads: 1,
    });
    expect((await store.readSnapshot()).domain.distillJobs[0]).toMatchObject({
      job_id: job.job_id,
      last_error: null,
      state: "pending",
      validation_failures: 0,
    });
    const reacquired = await coordinator.acquireLease({
      job_id: job.job_id,
      repo_id: REPOSITORY_ID,
    });
    expect(reacquired).toMatchObject({
      job: { state: "processing" },
      lease_generation: 2,
    });
  });

  it.each([
    ["was leased", true],
    ["was never leased", false],
  ])(
    "queues the job of a restored text again when it %s",
    async (_, leaseFirst) => {
      const root = await createRoot();
      const config = RepoKnowledgeConfigSchema.parse({
        trust: { aiReviewers: { "greptile-apps[bot]": "greptile" } },
      });
      const ingest = (body: string, minute: number) =>
        new GitHubIngestService({
          outputSchemaDigest: OUTPUT_DIGEST,
          promptDigest: PROMPT_DIGEST,
          repositoryContext: {},
          repositoryResolver: new FixedResolver(root),
          snapshotClient: new OneSnapshotFetcher(botSnapshot(body, minute)),
          trust: config.trust,
        }).ingest({ pr_number: 7, repo: REPOSITORY });
      const store = new CanonicalTransactionStore(root);
      await ingest("First text", 1);
      if (leaseFirst) {
        await new DistillJobCoordinator(store).acquireLease({
          repo_id: REPOSITORY_ID,
        });
      }
      await ingest("Edited text", 2);
      await ingest("First text", 3);
      const before = (await store.readSnapshot()).domain.distillJobs;

      const result = await maintenance(store, config).redistill({
        selector: "all",
      });

      expect(result).toMatchObject({
        created_jobs: 0,
        reset_jobs: 1,
        unchanged: 0,
      });
      expect(before.map((job) => job.skip_reason)).toEqual([
        "superseded_context",
        "superseded_context",
      ]);
      const current = (await store.readSnapshot()).domain;
      const [restored, edited] = before;
      expect(current.distillJobs).toEqual([
        expect.objectContaining({
          distillation_key: restored!.distillation_key,
          job_id: restored!.job_id,
          skip_reason: null,
          state: "pending",
        }),
        edited,
      ]);
    },
  );

  it("queues the job of a thread that was removed and came back", async () => {
    const { config, root, store } = await createIngestedThread();
    const ingest = (snapshot: CompleteGitHubPullRequestSnapshot) =>
      new GitHubIngestService({
        outputSchemaDigest: OUTPUT_DIGEST,
        promptDigest: PROMPT_DIGEST,
        repositoryContext: {},
        repositoryResolver: new FixedResolver(root),
        snapshotClient: new OneSnapshotFetcher(snapshot),
        trust: config.trust,
      }).ingest({ pr_number: 7, repo: REPOSITORY });
    const without = botSnapshot(undefined, 2);
    await ingest({
      ...without,
      snapshot: { ...without.snapshot, thread_ids: [] },
      threads: [],
    });
    await ingest(botSnapshot(undefined, 3));

    await expect(
      maintenance(store, config).redistill({ selector: "all" }),
    ).resolves.toMatchObject({ reset_jobs: 1 });
    expect((await store.readSnapshot()).domain.distillJobs).toMatchObject([
      { skip_reason: null, state: "pending" },
    ]);
  });

  it("queues only threads missing a current-key job with --outdated and never resets", async () => {
    const root = await createRoot();
    const config = RepoKnowledgeConfigSchema.parse({
      trust: {
        aiReviewers: { "greptile-apps[bot]": "greptile" },
      },
    });
    await new GitHubIngestService({
      outputSchemaDigest: OUTPUT_DIGEST,
      promptDigest: PROMPT_DIGEST,
      repositoryContext: {},
      repositoryResolver: new FixedResolver(root),
      snapshotClient: new OneSnapshotFetcher(botSnapshot()),
      trust: config.trust,
    }).ingest({ pr_number: 7, repo: REPOSITORY });
    const store = new CanonicalTransactionStore(root);
    expect((await store.readSnapshot()).domain.distillJobs).toHaveLength(1);

    const m1Current = await maintenance(store, config).redistill({
      selector: "outdated",
    });
    expect(m1Current).toEqual({
      created_jobs: 0,
      reclassified_comments: 0,
      reset_jobs: 0,
      selected_threads: 1,
      unchanged: 1,
    });

    const m2Service = maintenance(store, config, undefined, {
      promptDigest: computePromptDigest("distill-v2\n"),
      promptVersion: "distill-v2",
    });
    const first = await m2Service.redistill({ selector: "outdated" });
    expect(first).toEqual({
      created_jobs: 1,
      reclassified_comments: 0,
      reset_jobs: 0,
      selected_threads: 1,
      unchanged: 0,
    });

    await expect(
      m2Service.redistill({ selector: "outdated" }),
    ).resolves.toEqual({
      created_jobs: 0,
      reclassified_comments: 0,
      reset_jobs: 0,
      selected_threads: 1,
      unchanged: 1,
    });
    const jobs = (await store.readSnapshot()).domain.distillJobs;
    expect(jobs).toHaveLength(2);
    expect(new Set(jobs.map((job) => job.distillation_key)).size).toBe(2);
    expect(jobs.map((job) => job.state)).toEqual(["pending", "pending"]);
  });

  it("does not reset a finished job of the current context with --outdated", async () => {
    const { config, root, store } = await createIngestedThread();
    const coordinator = new DistillJobCoordinator(store);
    const lease = await coordinator.acquireLease({ repo_id: REPOSITORY_ID });
    await coordinator.fail({
      ...lease!,
      failure_kind: "system",
      last_error: "provider unavailable",
    });

    await expect(
      maintenance(new CanonicalTransactionStore(root), config).redistill({
        selector: "outdated",
      }),
    ).resolves.toMatchObject({ created_jobs: 0, reset_jobs: 0, unchanged: 1 });
  });

  it("queues nothing for a thread of only excluded comments", async () => {
    const { config, store } = await createIngestedThread(botSnapshot("👍"));

    await expect(
      maintenance(store, config).redistill({ selector: "all" }),
    ).resolves.toEqual({
      created_jobs: 0,
      reclassified_comments: 0,
      reset_jobs: 0,
      selected_threads: 1,
      unchanged: 1,
    });
  });

  it("leaves excluded comments out of the thread's context", async () => {
    const snapshot = botSnapshot();
    const [thread] = snapshot.threads;
    const [comment] = thread!.comments;
    const { config, store } = await createIngestedThread({
      ...snapshot,
      threads: [
        {
          ...thread!,
          comments: [comment!, { ...comment!, body: "👍", id: "comment-2" }],
        },
      ],
    });

    await expect(
      maintenance(store, config).redistill({ selector: "outdated" }),
    ).resolves.toMatchObject({ created_jobs: 0, unchanged: 1 });
  });

  it.each([
    ["repository", { repo_id: "R_other" }],
    ["thread", { thread_id: "thread-2" }],
  ])(
    "does not take the job of another %s for the thread's own",
    async (_, owner) => {
      const { config, store } = await createIngestedThread();
      readsChanged(store, (snapshot) => ({
        ...snapshot.domain,
        distillJobs: snapshot.domain.distillJobs.map((job) => ({
          ...job,
          ...owner,
        })),
      }));

      await expect(
        maintenance(store, config).redistill({ selector: "all" }),
      ).resolves.toMatchObject({ created_jobs: 1, unchanged: 0 });
    },
  );

  it.each([
    ["is missing", () => []],
    [
      "belongs to another thread",
      (comments: Comments) =>
        comments.map((comment) => ({ ...comment, thread_id: "thread-2" })),
    ],
    [
      "is from another snapshot",
      (comments: Comments) =>
        comments.map((comment) => ({
          ...comment,
          snapshot_id: "snap_01ARZ3NDEKTSV4RRFFQ69G5FAW",
        })),
    ],
  ])("refuses a thread when its comment %s", async (_, change) => {
    const { config, store } = await createIngestedThread();
    readsChanged(store, ({ domain }) => ({
      ...domain,
      comments: change(domain.comments),
    }));

    await expect(
      maintenance(store, config).redistill({ selector: "all" }),
    ).rejects.toMatchObject({
      code: "CLI_REDISTILL_SOURCE_INVALID",
      message: expect.stringContaining(
        "thread thread-1 has an incomplete canonical comment set",
      ),
    });
  });

  it("refuses a thread whose comments no longer match its fingerprint", async () => {
    const { config, store } = await createIngestedThread();
    readsChanged(store, (snapshot) => ({
      ...snapshot.domain,
      comments: snapshot.domain.comments.map((comment) => ({
        ...comment,
        body: "Rewritten outside the store.",
      })),
    }));

    await expect(
      maintenance(store, config).redistill({ selector: "all" }),
    ).rejects.toMatchObject({
      code: "CLI_REDISTILL_SOURCE_INVALID",
      message: expect.stringContaining(
        "thread thread-1 content fingerprint is inconsistent",
      ),
    });
  });

  it("leaves jobs pending and never invokes a provider when transmission is disabled", async () => {
    const root = await createRoot();
    const config = RepoKnowledgeConfigSchema.parse({
      trust: {
        aiReviewers: { "greptile-apps[bot]": "greptile" },
      },
    });
    await new GitHubIngestService({
      outputSchemaDigest: OUTPUT_DIGEST,
      promptDigest: PROMPT_DIGEST,
      repositoryContext: {},
      repositoryResolver: new FixedResolver(root),
      snapshotClient: new OneSnapshotFetcher(botSnapshot()),
      trust: config.trust,
    }).ingest({ pr_number: 7, repo: REPOSITORY });
    const providerRunner: ProviderPostIngestRunner = {
      run: vi.fn(async () => ({ distilled: 0, pending: 0 })),
    };
    const service = maintenance(
      new CanonicalTransactionStore(root),
      config,
      providerRunner,
    );

    await expect(service.distill()).resolves.toMatchObject({
      distilled: 0,
      pending: 1,
      reason: expect.stringContaining("disabled"),
    });
    expect(providerRunner.run).not.toHaveBeenCalled();
  });
});

async function createKnowledgeFixture() {
  const root = await createRoot();
  const store = new CanonicalTransactionStore(root);
  const model = new ModelPlaneKnowledgeService({
    repo: REPOSITORY,
    repoId: REPOSITORY_ID,
    repository: store,
  });
  const added = await model.addKnowledge({
    category: "architecture",
    detail: "Canonical CLI fixture detail",
    rule: "Canonical CLI fixture rule",
    scope: ["src/**"],
    severity: "must",
  });
  return {
    knowledgeId: added.id,
    root,
    service: maintenance(store),
    store,
  };
}

/** A store holding one bot review thread and its pending job. */
async function createIngestedThread(snapshot = botSnapshot()) {
  const root = await createRoot();
  const config = RepoKnowledgeConfigSchema.parse({
    trust: { aiReviewers: { "greptile-apps[bot]": "greptile" } },
  });
  await new GitHubIngestService({
    outputSchemaDigest: OUTPUT_DIGEST,
    promptDigest: PROMPT_DIGEST,
    repositoryContext: {},
    repositoryResolver: new FixedResolver(root),
    snapshotClient: new OneSnapshotFetcher(snapshot),
    trust: config.trust,
  }).ingest({ pr_number: 7, repo: REPOSITORY });
  return { config, root, store: new CanonicalTransactionStore(root) };
}

/** Has the store plan mutations on a domain it could not have written. */
function readsChanged(
  store: CanonicalTransactionStore,
  change: (
    snapshot: CanonicalProjectionSnapshot,
  ) => CanonicalProjectionSnapshot["domain"],
): void {
  vi.spyOn(store, "runLockedMutation").mockImplementation(async (plan) => {
    const snapshot = await store.readSnapshot();
    return (await plan({ ...snapshot, domain: change(snapshot) })).value;
  });
}

function maintenance(
  store: CanonicalTransactionStore,
  configInput: unknown = {},
  providerRunner?: ProviderPostIngestRunner,
  overrides: {
    readonly promptDigest?: string;
    readonly promptVersion?: string;
  } = {},
): CanonicalCliRepositoryService {
  const config = RepoKnowledgeConfigSchema.parse(configInput);
  return new CanonicalCliRepositoryService({
    config,
    outputSchemaDigest: OUTPUT_DIGEST,
    promptDigest: overrides.promptDigest ?? PROMPT_DIGEST,
    promptVersion: overrides.promptVersion ?? "distill-v1",
    ...(providerRunner === undefined ? {} : { providerRunner }),
    repo: REPOSITORY,
    repoId: REPOSITORY_ID,
    repository: store,
    repositoryContext: {},
  });
}

async function createRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "rkm-cli-maintenance-"));
  roots.push(root);
  return root;
}

class FixedResolver implements IngestRepositoryResolver {
  constructor(private readonly root: string) {}

  async resolve(): Promise<RepositoryResolution> {
    return {
      absolutePath: this.root,
      aliases: [],
      currentName: REPOSITORY,
      path: "repos/R_repository",
      repoId: REPOSITORY_ID,
      source: "tool-repo",
    };
  }
}

class OneSnapshotFetcher implements CompleteSnapshotFetcher {
  calls = 0;

  constructor(private readonly snapshot: CompleteGitHubPullRequestSnapshot) {}

  async fetchCompleteSnapshot(): Promise<CompleteGitHubPullRequestSnapshot> {
    this.calls += 1;
    return this.snapshot;
  }
}

function botSnapshot(
  body = "Use the canonical repository helper.",
  minute = 1,
): CompleteGitHubPullRequestSnapshot {
  const comment: GitHubReviewComment = {
    author: actor("Bot", "B_greptile", "greptile-apps[bot]"),
    authorAssociation: "NONE",
    body,
    createdAt: "2026-08-06T00:00:00.000Z",
    diffHunk: "@@ -1 +1 @@",
    id: "comment-1",
    updatedAt: "2026-08-06T00:00:01.000Z",
    url: "https://github.com/owner/repository/pull/7#discussion_r1",
  };
  return {
    pullRequest: {
      baseRefOid: "base-oid",
      headRefOid: "head-oid",
      id: "PR_node",
      mergedAt: null,
      number: 7,
      title: "CLI fixture",
    },
    repository: { id: REPOSITORY_ID, nameWithOwner: REPOSITORY },
    reviewSummaries: [],
    snapshot: {
      complete: true,
      observed_at: `2026-08-06T00:0${minute}:00.000Z`,
      pr_number: 7,
      repo_id: REPOSITORY_ID,
      review_summary_ids: [],
      snapshot_id: `${SNAPSHOT_ID.slice(0, -1)}${minute}`,
      thread_ids: ["thread-1"],
    },
    threads: [
      {
        comments: [comment],
        id: "thread-1",
        isOutdated: false,
        isResolved: false,
        path: "src/helper.ts",
      },
    ],
  };
}

function actor(
  type: GitHubReviewActor["__typename"],
  id: string,
  login: string,
): GitHubReviewActor {
  return { __typename: type, id, login };
}
