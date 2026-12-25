import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  CanonicalTransactionStore,
  GitHubIngestService,
  IngestPrMutationService,
  RepoKnowledgeConfigSchema,
  SYNC_CHECKPOINT_SCHEMA_VERSION,
  SYNC_CURSOR_VERSION,
  SYNC_LOCK_FILE_NAME,
  SYNC_STATUS_SCHEMA_VERSION,
  SyncCheckpointStore,
  SyncRepoService,
  SyncStatusStore,
  compareSyncOrder,
  computeOutputSchemaDigest,
  computePromptDigest,
  isAfterSyncBoundary,
  nextSyncCursor,
  parseIsoTimestampMs,
  resolveSyncBoundary,
  type CompleteGitHubPullRequestSnapshot,
  type CompleteSnapshotFetcher,
  type EnumerateUpdatedPullRequestsRequest,
  type EnumerateUpdatedPullRequestsResult,
  type GitHubReviewActor,
  type GitHubReviewComment,
  type GitHubReviewThread,
  type IngestPullRequestResult,
  type IngestRepositoryResolver,
  type RepositoryResolution,
  type RepositoryResolutionInput,
  type SyncCursor,
  type SyncPullRequestEnumerator,
  type SyncPullRequestIngester,
  type SyncRepoServiceOptions,
  type TrustConfig,
  type UpdatedPullRequestRef,
} from "../src/experimental.js";

const REPO_ID = "R_repo_node";
const REPOSITORY = "owner/repository";
const BASE_MS = Date.parse("2026-08-01T00:00:00.000Z");
const ONE_MINUTE_MS = 60_000;
const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const TRUST: TrustConfig = {
  aiReviewers: {},
  autoActivateTrustedHuman: false,
  externalContributors: "raw-only",
  sourceAliases: {},
  trustedActorIds: ["U_trusted"],
  trustedLogins: [],
};
const PULL_REQUESTS = [pullRequestRef(1), pullRequestRef(2), pullRequestRef(3)];

let snapshotSequence = 0;
const temporaryRepositories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryRepositories
      .splice(0)
      .map((path) => rm(path, { force: true, recursive: true })),
  );
});

describe("SyncRepoService", () => {
  it("syncs discovered PRs through ingest and persists a versioned checkpoint", async () => {
    const repository = await createRepository();
    const service = syncService(repository);

    const summary = await service.sync();
    const snapshot = await new CanonicalTransactionStore(
      repository,
    ).readSnapshot();
    const checkpoint = await new SyncCheckpointStore(repository).read();

    expect(summary).toEqual({
      deferred: 0,
      discovered: 3,
      failed: 0,
      failures: [],
      has_more: false,
      ingested: 3,
      jobs_created: 3,
      next_cursor: cursorAt(3),
      unchanged: 0,
    });
    // Provider stays disabled by default: raw observations are canonical and
    // every discovered thread becomes a pending job, nothing is distilled.
    expect(snapshot.domain.comments).toHaveLength(3);
    expect(snapshot.domain.pullRequestSnapshots).toHaveLength(3);
    expect(snapshot.domain.distillJobs.map((job) => job.state)).toEqual([
      "pending",
      "pending",
      "pending",
    ]);
    expect(snapshot.domain.evidence).toHaveLength(0);
    expect(checkpoint).toEqual({
      cursor: cursorAt(3),
      schema_version: SYNC_CHECKPOINT_SCHEMA_VERSION,
      updated_at: expect.stringContaining("T"),
    });
  });

  it("does not grow canonical state when re-run from the same boundary", async () => {
    const repository = await createRepository();
    const service = syncService(repository);
    await service.sync();
    const before = await new CanonicalTransactionStore(
      repository,
    ).readSnapshot();

    const resumed = await service.sync();
    const replayed = await service.sync({
      since: new Date(BASE_MS - ONE_MINUTE_MS).toISOString(),
    });
    const after = await new CanonicalTransactionStore(
      repository,
    ).readSnapshot();

    expect(resumed).toMatchObject({
      discovered: 0,
      failed: 0,
      ingested: 0,
      jobs_created: 0,
      next_cursor: cursorAt(3),
      unchanged: 0,
    });
    // A --since replay revisits every PR but ingest is idempotent and the
    // durable checkpoint never regresses.
    expect(replayed).toMatchObject({
      discovered: 3,
      failed: 0,
      ingested: 0,
      jobs_created: 0,
      next_cursor: cursorAt(3),
      unchanged: 3,
    });
    expect(after.canonicalDigest).toBe(before.canonicalDigest);
    expect(after.domain.evidence).toHaveLength(0);
    expect(after.domain.distillJobs).toHaveLength(3);
    await expect(
      new SyncCheckpointStore(repository).read(),
    ).resolves.toMatchObject({ cursor: cursorAt(3) });
  });

  it("does not skip PRs when a crash lands between ingest and checkpoint advancement", async () => {
    const repository = await createRepository();
    const crashing = new CrashAfterIngestIngester(buildIngester(repository), 2);
    const firstRun = syncService(repository, { ingester: crashing });

    const crashed = await firstRun.sync();
    const checkpointAfterCrash = await new SyncCheckpointStore(
      repository,
    ).read();

    // PR 2 reached canonical storage, but the run reports it as failed and
    // the checkpoint still names PR 1 as the boundary.
    expect(crashed).toMatchObject({
      discovered: 3,
      failed: 1,
      failures: [expect.objectContaining({ pr_number: 2 })],
      ingested: 1,
      next_cursor: cursorAt(1),
    });
    expect(checkpointAfterCrash).toMatchObject({ cursor: cursorAt(1) });

    const resumed = await syncService(repository).sync();
    const snapshot = await new CanonicalTransactionStore(
      repository,
    ).readSnapshot();

    expect(resumed).toEqual({
      deferred: 0,
      discovered: 2,
      failed: 0,
      failures: [],
      has_more: false,
      ingested: 1,
      jobs_created: 1,
      next_cursor: cursorAt(3),
      unchanged: 1,
    });
    expect(snapshot.domain.distillJobs).toHaveLength(3);
    expect(snapshot.domain.comments).toHaveLength(3);
  });

  it("stops at the first failed PR with a deterministic checkpoint", async () => {
    const repository = await createRepository();
    const flaky = new FlakyIngester(buildIngester(repository), new Set([2]));
    const service = syncService(repository, { ingester: flaky });

    const failedRun = await service.sync();

    expect(failedRun).toEqual({
      deferred: 0,
      discovered: 3,
      failed: 1,
      failures: [{ message: "ingest fixture failure", pr_number: 2 }],
      has_more: true,
      ingested: 1,
      jobs_created: 1,
      next_cursor: cursorAt(1),
      unchanged: 0,
    });
    // PR 3 is never attempted once PR 2 fails.
    expect(flaky.calls).toEqual([1, 2]);
    await expect(
      new SyncCheckpointStore(repository).read(),
    ).resolves.toMatchObject({ cursor: cursorAt(1) });

    const healed = await syncService(repository).sync();

    expect(healed).toEqual({
      deferred: 0,
      discovered: 2,
      failed: 0,
      failures: [],
      has_more: false,
      ingested: 2,
      jobs_created: 2,
      next_cursor: cursorAt(3),
      unchanged: 0,
    });
  });

  it("converges on a backlog over bounded runs without gaps or duplicates", async () => {
    const repository = await createRepository();
    // #3, #4 and #5 share one updatedAt, so a run boundary splits the tie.
    const tiedAt = isoAt(3);
    const backlog = [
      pullRequestRef(1),
      pullRequestRef(2),
      { ...pullRequestRef(5), updatedAt: tiedAt },
      { ...pullRequestRef(4), updatedAt: tiedAt },
      pullRequestRef(3),
      pullRequestRef(6),
      pullRequestRef(7),
    ];
    const recorder = new FlakyIngester(buildIngester(repository), new Set());
    const service = syncService(repository, {
      enumerator: new FixtureEnumerator(backlog),
      ingester: recorder,
    });

    const runs = [];
    for (let run = 0; run < 5; run += 1) {
      runs.push(await service.sync({ maxPullRequests: 2 }));
    }

    expect(
      runs.map(({ discovered, has_more, ingested, next_cursor }) => ({
        discovered,
        has_more,
        ingested,
        last: next_cursor?.last_pr_number,
      })),
    ).toEqual([
      { discovered: 7, has_more: true, ingested: 2, last: 2 },
      { discovered: 5, has_more: true, ingested: 2, last: 4 },
      { discovered: 3, has_more: true, ingested: 2, last: 6 },
      { discovered: 1, has_more: false, ingested: 1, last: 7 },
      { discovered: 0, has_more: false, ingested: 0, last: 7 },
    ]);
    expect(runs[1]?.next_cursor).toMatchObject({ last_updated_at: tiedAt });
    // Every PR is ingested exactly once, in (updatedAt, number) order.
    expect(recorder.calls).toEqual([1, 2, 3, 4, 5, 6, 7]);
    await expect(
      new SyncCheckpointStore(repository).read(),
    ).resolves.toMatchObject({ cursor: cursorAt(7) });
  });

  it("resumes an interrupted bounded run from the last committed PR", async () => {
    const repository = await createRepository();
    const crashing = new CrashAfterIngestIngester(buildIngester(repository), 2);

    await expect(
      syncService(repository, { ingester: crashing }).sync({
        maxPullRequests: 2,
      }),
    ).resolves.toMatchObject({
      failures: [{ message: "simulated crash after ingest", pr_number: 2 }],
      has_more: true,
    });
    await expect(
      new SyncCheckpointStore(repository).read(),
    ).resolves.toMatchObject({ cursor: cursorAt(1) });

    const recorder = new FlakyIngester(buildIngester(repository), new Set());
    const resumed = await syncService(repository, { ingester: recorder }).sync({
      maxPullRequests: 2,
    });

    // #2 is replayed idempotently, #3 waits for the next run.
    expect(recorder.calls).toEqual([2, 3]);
    expect(resumed).toMatchObject({
      discovered: 2,
      has_more: false,
      ingested: 1,
      next_cursor: cursorAt(3),
      unchanged: 1,
    });
  });

  it("re-ingests a PR updated again after it was synced", async () => {
    const repository = await createRepository();
    const listing = [...PULL_REQUESTS];
    const service = syncService(repository, {
      enumerator: new FixtureEnumerator(listing),
    });
    await service.sync();

    listing[0] = { ...pullRequestRef(1), updatedAt: isoAt(10) };
    const second = await service.sync();

    expect(second).toMatchObject({
      discovered: 1,
      failed: 0,
      has_more: false,
      next_cursor: { last_pr_number: 1, last_updated_at: isoAt(10) },
      unchanged: 1,
    });
  });

  it("reports deferred PRs as remaining work while still advancing", async () => {
    const repository = await createRepository();
    const summary = await syncService(repository, {
      enumerator: new FixtureEnumerator(PULL_REQUESTS, 2),
    }).sync();

    expect(summary).toMatchObject({
      deferred: 2,
      discovered: 3,
      has_more: true,
      ingested: 3,
      next_cursor: cursorAt(3),
    });
  });

  it("rejects an invalid per-run pull request cap before any mutation", async () => {
    const repository = await createRepository();
    for (const maxPullRequests of [0, 1.5, 10_001]) {
      await expect(
        syncService(repository).sync({ maxPullRequests }),
      ).rejects.toMatchObject({ code: "SYNC_MAX_PULL_REQUESTS_INVALID" });
    }
    await expect(new SyncCheckpointStore(repository).read()).resolves.toBe(
      null,
    );
  });

  it("serializes concurrent syncs of the same repository", async () => {
    const repository = await createRepository();
    const guarded = new GuardedIngester(buildIngester(repository));
    const service = syncService(repository, {
      ingester: guarded,
      syncLockTimeoutMs: 30_000,
    });

    const results = await Promise.all([service.sync(), service.sync()]);
    const snapshot = await new CanonicalTransactionStore(
      repository,
    ).readSnapshot();

    expect(guarded.maxActive).toBe(1);
    expect(results.map((result) => result.failed)).toEqual([0, 0]);
    expect(
      results.map((result) => result.discovered).sort((a, b) => a - b),
    ).toEqual([0, 3]);
    expect(snapshot.domain.distillJobs).toHaveLength(3);
    expect(snapshot.domain.comments).toHaveLength(3);
    expect(snapshot.domain.pullRequestSnapshots).toHaveLength(3);
    await expect(
      new SyncCheckpointStore(repository).read(),
    ).resolves.toMatchObject({ cursor: cursorAt(3) });
  });

  it("rejects --since at or beyond the stored checkpoint boundary", async () => {
    const repository = await createRepository();
    const service = syncService(repository);
    // Leave the checkpoint mid-history at PR 1 so PRs 2 and 3 are unsynced.
    await syncService(repository, {
      ingester: new FlakyIngester(buildIngester(repository), new Set([2])),
    }).sync();
    const before = await new CanonicalTransactionStore(
      repository,
    ).readSnapshot();

    // A --since equal to or newer than the checkpoint boundary would let the
    // checkpoint advance past never-synced PRs, so both fail closed.
    await expect(service.sync({ since: isoAt(1) })).rejects.toMatchObject({
      code: "SYNC_SINCE_BEYOND_CHECKPOINT",
    });
    await expect(service.sync({ since: isoAt(2) })).rejects.toMatchObject({
      code: "SYNC_SINCE_BEYOND_CHECKPOINT",
    });
    const after = await new CanonicalTransactionStore(
      repository,
    ).readSnapshot();

    expect(after.canonicalDigest).toBe(before.canonicalDigest);
    await expect(
      new SyncCheckpointStore(repository).read(),
    ).resolves.toMatchObject({ cursor: cursorAt(1) });

    // Resuming without --since still reaches PRs 2 and 3 afterwards.
    await expect(service.sync()).resolves.toMatchObject({
      discovered: 2,
      failed: 0,
      next_cursor: cursorAt(3),
    });
  });

  it("accepts an ingester bound to an alias of the same repository", async () => {
    const repository = await createRepository();
    const canonical = resolutionOf(repository, REPO_ID, REPOSITORY);
    // The ingester's own resolver maps the historical alias to the same
    // stable repo_id the service resolves for the canonical name.
    const aliasResolver = new MappedRepositoryResolver(
      new Map([
        ["owner/old-name", { ...canonical, aliases: ["owner/old-name"] }],
      ]),
    );
    const service = syncService(repository, {
      ingester: buildIngester(repository, "owner/old-name", aliasResolver),
    });

    await expect(service.sync()).resolves.toMatchObject({
      discovered: 3,
      failed: 0,
      ingested: 3,
      jobs_created: 3,
      next_cursor: cursorAt(3),
    });
    await expect(
      new SyncCheckpointStore(repository).read(),
    ).resolves.toMatchObject({ cursor: cursorAt(3) });
  });

  it("rejects an ingester bound to a truly different repository before any mutation", async () => {
    const repository = await createRepository();
    const foreignResolver = new MappedRepositoryResolver(
      new Map([
        [
          "other/repository",
          resolutionOf(repository, "R_other_node", "other/repository"),
        ],
      ]),
    );
    const recorder = new FlakyIngester(
      buildIngester(repository, "other/repository", foreignResolver),
      new Set(),
    );
    const service = syncService(repository, { ingester: recorder });

    await expect(service.sync()).rejects.toMatchObject({
      code: "SYNC_REPOSITORY_MISMATCH",
    });
    // The run fails closed before a single ingest is attempted.
    expect(recorder.calls).toEqual([]);
    const snapshot = await new CanonicalTransactionStore(
      repository,
    ).readSnapshot();
    expect(snapshot.records).toHaveLength(0);
    await expect(
      new SyncCheckpointStore(repository).read(),
    ).resolves.toBeNull();
  });

  it("rejects a same-named ingester whose own resolver targets a different repository", async () => {
    const repository = await createRepository();
    // Identical repo strings, but the ingester's resolver binds the name to
    // another stable repo_id — the repo_id comparison must not be skipped.
    const divergentResolver = new MappedRepositoryResolver(
      new Map([
        [REPOSITORY, resolutionOf(repository, "R_other_node", REPOSITORY)],
      ]),
    );
    const recorder = new FlakyIngester(
      buildIngester(repository, REPOSITORY, divergentResolver),
      new Set(),
    );
    const service = syncService(repository, { ingester: recorder });

    await expect(service.sync()).rejects.toMatchObject({
      code: "SYNC_REPOSITORY_MISMATCH",
    });
    // No mutation is committed even though the raw names match.
    expect(recorder.calls).toEqual([]);
    const snapshot = await new CanonicalTransactionStore(
      repository,
    ).readSnapshot();
    expect(snapshot.records).toHaveLength(0);
    await expect(
      new SyncCheckpointStore(repository).read(),
    ).resolves.toBeNull();
  });

  it("stops before the checkpoint when an ingest reports another repository", async () => {
    const repository = await createRepository();
    const inner = buildIngester(repository);
    const service = syncService(repository, {
      ingester: {
        ingestPullRequest: async (request) => ({
          ...(await inner.ingestPullRequest(request)),
          repo_id: "R_other_node",
        }),
        repo: inner.repo,
        resolveBoundRepoId: async () => inner.resolveBoundRepoId(),
      },
    });

    await expect(service.sync()).rejects.toMatchObject({
      code: "SYNC_REPOSITORY_MISMATCH",
      message: expect.stringMatching(
        /pull request \d+ was ingested into R_other_node, not /u,
      ),
    });
    await expect(
      new SyncCheckpointStore(repository).read(),
    ).resolves.toBeNull();
  });

  it("rejects a stored checkpoint that belongs to a different repository", async () => {
    const repository = await createRepository();
    await new SyncCheckpointStore(repository).write({
      cursor: {
        last_pr_number: 1,
        last_updated_at: isoAt(1),
        repo_id: "R_other_repository",
        version: SYNC_CURSOR_VERSION,
      },
      schema_version: SYNC_CHECKPOINT_SCHEMA_VERSION,
      updated_at: isoAt(1),
    });

    await expect(syncService(repository).sync()).rejects.toMatchObject({
      code: "SYNC_CHECKPOINT_REPOSITORY_MISMATCH",
    });
  });
});

/** Replays the deterministic boundary rules over a fixed PR listing. */
class FixtureEnumerator implements SyncPullRequestEnumerator {
  constructor(
    private readonly pullRequests: readonly UpdatedPullRequestRef[],
    private readonly deferred = 0,
  ) {}

  async enumerateUpdatedPullRequests(
    request: EnumerateUpdatedPullRequestsRequest,
  ): Promise<EnumerateUpdatedPullRequestsResult> {
    const boundary = resolveSyncBoundary({
      ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
      ...(request.since === undefined ? {} : { since: request.since }),
    });
    const included = this.pullRequests
      .filter((pullRequest) =>
        isAfterSyncBoundary(
          boundary,
          parseIsoTimestampMs(pullRequest.updatedAt),
          pullRequest.number,
        ),
      )
      .sort((first, second) =>
        compareSyncOrder(
          {
            number: first.number,
            updatedAtMs: parseIsoTimestampMs(first.updatedAt),
          },
          {
            number: second.number,
            updatedAtMs: parseIsoTimestampMs(second.updatedAt),
          },
        ),
      );
    const last = included.at(-1);
    return {
      deferred: this.deferred,
      nextCursor:
        last !== undefined
          ? nextSyncCursor(REPO_ID, last)
          : boundary.kind === "cursor"
            ? boundary.cursor
            : null,
      pullRequests: included,
      repository: { id: REPO_ID, nameWithOwner: REPOSITORY },
    };
  }
}

/** Serves a deterministic complete snapshot for any requested PR number. */
class FixturePullRequestFetcher implements CompleteSnapshotFetcher {
  async fetchCompleteSnapshot(request: {
    readonly prNumber: number;
    readonly repo: string;
  }): Promise<CompleteGitHubPullRequestSnapshot> {
    return completeSnapshot(request.prNumber);
  }
}

/** Resolves configured names (canonical or alias) to stable resolutions. */
class MappedRepositoryResolver implements IngestRepositoryResolver {
  constructor(
    private readonly resolutions: ReadonlyMap<string, RepositoryResolution>,
  ) {}

  async resolve(
    input?: RepositoryResolutionInput,
  ): Promise<RepositoryResolution> {
    const resolution =
      input?.repo === undefined ? undefined : this.resolutions.get(input.repo);
    if (resolution === undefined) {
      throw new Error(`unknown repository ${input?.repo ?? "<none>"}`);
    }
    return resolution;
  }
}

class FixedRepositoryResolver implements IngestRepositoryResolver {
  constructor(private readonly repositoryRoot: string) {}

  async resolve(): Promise<RepositoryResolution> {
    return {
      absolutePath: this.repositoryRoot,
      aliases: [],
      currentName: REPOSITORY,
      path: "repos/R_repo_node",
      repoId: REPO_ID,
      source: "tool-repo",
    };
  }
}

/** Ingests normally, then simulates a crash before the checkpoint advances. */
class CrashAfterIngestIngester implements SyncPullRequestIngester {
  constructor(
    private readonly inner: SyncPullRequestIngester,
    private readonly crashOnPrNumber: number,
  ) {}

  get repo(): string {
    return this.inner.repo;
  }

  async resolveBoundRepoId(): Promise<string> {
    return this.inner.resolveBoundRepoId();
  }

  async ingestPullRequest(request: {
    readonly pr_number: number;
  }): Promise<IngestPullRequestResult> {
    const result = await this.inner.ingestPullRequest(request);
    if (request.pr_number === this.crashOnPrNumber) {
      throw new Error("simulated crash after ingest");
    }
    return result;
  }
}

class FlakyIngester implements SyncPullRequestIngester {
  readonly calls: number[] = [];

  constructor(
    private readonly inner: SyncPullRequestIngester,
    private readonly failOnPrNumbers: ReadonlySet<number>,
  ) {}

  get repo(): string {
    return this.inner.repo;
  }

  async resolveBoundRepoId(): Promise<string> {
    return this.inner.resolveBoundRepoId();
  }

  async ingestPullRequest(request: {
    readonly pr_number: number;
  }): Promise<IngestPullRequestResult> {
    this.calls.push(request.pr_number);
    if (this.failOnPrNumbers.has(request.pr_number)) {
      throw new Error("ingest fixture failure");
    }
    return this.inner.ingestPullRequest(request);
  }
}

/** Records the peak number of in-flight ingests to prove serialization. */
class GuardedIngester implements SyncPullRequestIngester {
  maxActive = 0;

  private active = 0;

  constructor(private readonly inner: SyncPullRequestIngester) {}

  get repo(): string {
    return this.inner.repo;
  }

  async resolveBoundRepoId(): Promise<string> {
    return this.inner.resolveBoundRepoId();
  }

  async ingestPullRequest(request: {
    readonly pr_number: number;
  }): Promise<IngestPullRequestResult> {
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      return await this.inner.ingestPullRequest(request);
    } finally {
      this.active -= 1;
    }
  }
}

async function createRepository(): Promise<string> {
  const repository = await mkdtemp(join(tmpdir(), "rkm-sync-repo-"));
  temporaryRepositories.push(repository);
  return repository;
}

function resolutionOf(
  repositoryRoot: string,
  repoId: string,
  currentName: string,
): RepositoryResolution {
  return {
    absolutePath: repositoryRoot,
    aliases: [],
    currentName,
    path: `repos/${repoId}`,
    repoId,
    source: "tool-repo",
  };
}

function syncService(
  repository: string,
  overrides: Partial<SyncRepoServiceOptions> = {},
): SyncRepoService {
  return new SyncRepoService({
    enumerator: new FixtureEnumerator(PULL_REQUESTS),
    ingester: buildIngester(repository),
    repo: REPOSITORY,
    repositoryResolver: new FixedRepositoryResolver(repository),
    ...overrides,
  });
}

function buildIngester(
  repository: string,
  repo = REPOSITORY,
  resolver: IngestRepositoryResolver = new FixedRepositoryResolver(repository),
): IngestPrMutationService {
  return new IngestPrMutationService({
    config: RepoKnowledgeConfigSchema.parse({}),
    ingester: new GitHubIngestService({
      outputSchemaDigest: computeOutputSchemaDigest({ type: "object" }),
      promptDigest: computePromptDigest("distill-v1\n"),
      repositoryContext: { language: "TypeScript" },
      repositoryResolver: resolver,
      snapshotClient: new FixturePullRequestFetcher(),
      trust: TRUST,
    }),
    repo,
  });
}

function pullRequestRef(prNumber: number): UpdatedPullRequestRef {
  return {
    id: `PR_node_${String(prNumber)}`,
    number: prNumber,
    updatedAt: isoAt(prNumber),
  };
}

function isoAt(prNumber: number): string {
  return new Date(BASE_MS + prNumber * ONE_MINUTE_MS).toISOString();
}

function cursorAt(prNumber: number): SyncCursor {
  return {
    last_pr_number: prNumber,
    last_updated_at: isoAt(prNumber),
    repo_id: REPO_ID,
    version: SYNC_CURSOR_VERSION,
  };
}

function completeSnapshot(prNumber: number): CompleteGitHubPullRequestSnapshot {
  const threads = [
    reviewThread(`thread-${String(prNumber)}`, [
      reviewComment(
        `comment-${String(prNumber)}`,
        `Guard the input on PR ${String(prNumber)}`,
      ),
    ]),
  ];
  return {
    pullRequest: {
      baseRefOid: "base-oid",
      headRefOid: "head-oid",
      id: `PR_node_${String(prNumber)}`,
      mergedAt: null,
      number: prNumber,
      title: `Sync fixture ${String(prNumber)}`,
    },
    repository: { id: REPO_ID, nameWithOwner: REPOSITORY },
    reviewSummaries: [],
    snapshot: {
      complete: true,
      observed_at: isoAt(prNumber),
      pr_number: prNumber,
      repo_id: REPO_ID,
      review_summary_ids: [],
      snapshot_id: nextSnapshotId(),
      thread_ids: threads.map((thread) => thread.id).sort(),
    },
    threads,
  };
}

function nextSnapshotId(): string {
  const index = snapshotSequence;
  snapshotSequence += 1;
  const high = ULID_ALPHABET[Math.floor(index / ULID_ALPHABET.length)];
  const low = ULID_ALPHABET[index % ULID_ALPHABET.length];
  if (high === undefined || low === undefined) {
    throw new Error("snapshot fixture sequence exhausted");
  }
  // 24 fixed ULID characters + 2 sequence characters = a unique 26-char ULID.
  return `snap_01ARZ3NDEKTSV4RRFFQ69G5F${high}${low}`;
}

function reviewThread(
  id: string,
  comments: readonly GitHubReviewComment[],
): GitHubReviewThread {
  return {
    comments,
    id,
    isOutdated: false,
    isResolved: false,
    path: `src/${id}.ts`,
  };
}

function reviewComment(id: string, body: string): GitHubReviewComment {
  return {
    author: actor("User", "U_trusted", "alice"),
    authorAssociation: "MEMBER",
    body,
    createdAt: "2026-07-31T23:59:00.000Z",
    diffHunk: "@@ -1 +1 @@",
    id,
    updatedAt: "2026-07-31T23:59:30.000Z",
    url: `https://github.com/owner/repository/pull/1#${id}`,
  };
}

function actor(
  type: GitHubReviewActor["__typename"],
  id: string,
  login: string,
): GitHubReviewActor {
  return { __typename: type, id, login };
}

describe("SyncRepoService run exclusivity and status", () => {
  it("skips an overlapping run while the first run is still enumerating", async () => {
    const repository = await createRepository();
    const enumerator = new BlockingEnumerator(
      new FixtureEnumerator(PULL_REQUESTS),
    );
    const first = syncService(repository, { enumerator }).sync();
    await enumerator.entered;

    // The second run must not wait behind the network I/O of the first.
    await expect(
      syncService(repository, { syncLockTimeoutMs: 50 }).sync(),
    ).rejects.toMatchObject({
      code: "SYNC_ALREADY_RUNNING",
      name: "SyncRepoError",
    });

    enumerator.release();
    await expect(first).resolves.toMatchObject({ failed: 0, ingested: 3 });
    await expect(new SyncStatusStore(repository).read()).resolves.toMatchObject(
      { consecutive_failures: 0, last_outcome: "succeeded" },
    );
    await expect(
      readFile(join(repository, SYNC_LOCK_FILE_NAME)),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reclaims a sync lock left behind by a crashed process", async () => {
    const repository = await createRepository();
    const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
    await writeFile(
      join(repository, SYNC_LOCK_FILE_NAME),
      `${JSON.stringify({ acquired_at: isoAt(0), pid: deadPid, token: "stale" })}\n`,
    );

    const summary = await syncService(repository, {
      syncLockTimeoutMs: 50,
    }).sync();

    expect(summary).toMatchObject({ failed: 0, ingested: 3 });
    await expect(
      readFile(join(repository, SYNC_LOCK_FILE_NAME)),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("records the last successful sync even when work remains", async () => {
    const repository = await createRepository();
    const clock = steppingClock();

    await syncService(repository, { now: clock }).sync({ maxPullRequests: 2 });

    await expect(new SyncStatusStore(repository).read()).resolves.toEqual({
      consecutive_failures: 0,
      last_attempt_finished_at: expect.any(String),
      last_attempt_started_at: expect.any(String),
      last_error_code: null,
      last_has_more: true,
      last_outcome: "succeeded",
      last_success_at: expect.any(String),
      repo_id: REPO_ID,
      schema_version: SYNC_STATUS_SCHEMA_VERSION,
    });
    const status = await new SyncStatusStore(repository).read();
    expect(status?.last_success_at).toBe(status?.last_attempt_finished_at);
    expect(Date.parse(status!.last_attempt_started_at)).toBeLessThan(
      Date.parse(status!.last_attempt_finished_at),
    );
  });

  it("keeps the previous success time across partial and aborted runs", async () => {
    const repository = await createRepository();
    const clock = steppingClock();
    await syncService(repository, {
      enumerator: new FixtureEnumerator([pullRequestRef(1)]),
      now: clock,
    }).sync();
    const succeeded = await new SyncStatusStore(repository).read();

    await syncService(repository, {
      ingester: new FlakyIngester(buildIngester(repository), new Set([2])),
      now: clock,
    }).sync();
    const partial = await new SyncStatusStore(repository).read();

    await expect(
      syncService(repository, {
        enumerator: new FailingEnumerator(),
        now: clock,
      }).sync(),
    ).rejects.toMatchObject({ code: "GRAPHQL_REQUEST_FAILED" });
    const aborted = await new SyncStatusStore(repository).read();

    expect(partial).toMatchObject({
      consecutive_failures: 1,
      last_error_code: "SYNC_PARTIAL_FAILURE",
      last_has_more: true,
      last_outcome: "partial_failure",
      last_success_at: succeeded?.last_success_at,
    });
    expect(aborted).toMatchObject({
      consecutive_failures: 2,
      last_error_code: "GRAPHQL_REQUEST_FAILED",
      last_has_more: null,
      last_outcome: "failed",
      last_success_at: succeeded?.last_success_at,
    });

    await syncService(repository, { now: clock }).sync();
    await expect(new SyncStatusStore(repository).read()).resolves.toMatchObject(
      { consecutive_failures: 0, last_error_code: null },
    );
  });

  it("does not record a status for runs rejected before taking the lock", async () => {
    const repository = await createRepository();

    await expect(
      syncService(repository).sync({ maxPullRequests: 0 }),
    ).rejects.toMatchObject({ code: "SYNC_MAX_PULL_REQUESTS_INVALID" });

    await expect(new SyncStatusStore(repository).read()).resolves.toBeNull();
  });
});

/** Holds enumeration (the network I/O phase) open until released. */
class BlockingEnumerator implements SyncPullRequestEnumerator {
  readonly entered: Promise<void>;

  private markEntered!: () => void;
  private readonly gate: Promise<void>;
  private openGate!: () => void;

  constructor(private readonly inner: SyncPullRequestEnumerator) {
    this.entered = new Promise((resolve) => {
      this.markEntered = resolve;
    });
    this.gate = new Promise((resolve) => {
      this.openGate = resolve;
    });
  }

  release(): void {
    this.openGate();
  }

  async enumerateUpdatedPullRequests(
    request: EnumerateUpdatedPullRequestsRequest,
  ): Promise<EnumerateUpdatedPullRequestsResult> {
    this.markEntered();
    await this.gate;
    return this.inner.enumerateUpdatedPullRequests(request);
  }
}

class FailingEnumerator implements SyncPullRequestEnumerator {
  async enumerateUpdatedPullRequests(): Promise<EnumerateUpdatedPullRequestsResult> {
    throw Object.assign(new Error("gh fixture failure"), {
      code: "GRAPHQL_REQUEST_FAILED",
    });
  }
}

function steppingClock(): () => Date {
  let tick = 0;
  return () => {
    tick += 1;
    return new Date(BASE_MS + 3_600_000 + tick * 1_000);
  };
}
