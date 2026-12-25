import { canonicalizeJson, compareCodeUnits } from "./canonical.js";
import { computeTrustPolicyDigest } from "./config.js";
import {
  RepoKnowledgeConfigSchema,
  RepositoryIdSchema,
  Sha256DigestSchema,
  type DistillJob,
  type RepoKnowledgeConfig,
} from "./domain-schemas.js";
import { DISTILLATION_OUTPUT_SCHEMA_DIGEST } from "./distillation-prompt.js";
import { computeDistillationInputDigest } from "./github-snapshot-normalizer.js";
import {
  resolveHostAssistedDistillationSource,
  type CurrentHostAssistedDistillationSource,
  type ResolveHostAssistedDistillationSourceInput,
} from "./host-assisted-distillation-service.js";
import type {
  ProviderPostIngestRequest,
  ProviderPostIngestResult,
  ProviderPostIngestRunner,
} from "./ingest-pr-mutation-service.js";
import type { ProviderDistillationPipeline } from "./provider-distillation-pipeline.js";
import type { CanonicalProjectionSnapshot } from "./sqlite-projection.js";

export interface ProviderPostIngestRepository {
  readSnapshot(): Promise<CanonicalProjectionSnapshot>;
}

export interface CanonicalProviderPostIngestRunnerOptions {
  readonly config: RepoKnowledgeConfig;
  readonly pipeline: Pick<ProviderDistillationPipeline, "run">;
  readonly promptDigest: string;
  readonly repoId: string;
  readonly repository: ProviderPostIngestRepository;
  readonly repositoryContext: unknown;
  /** Test seam; production callers use canonical source reconstruction. */
  readonly sourceResolver?: typeof resolveHostAssistedDistillationSource;
}

export type ProviderPostIngestErrorCode =
  | "INGEST_REPOSITORY_MISMATCH"
  | "INGEST_SNAPSHOT_UNAVAILABLE";

export class ProviderPostIngestError extends Error {
  constructor(
    readonly code: ProviderPostIngestErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(`${code}: ${message}`, options);
    this.name = "ProviderPostIngestError";
  }
}

/** Drains pending or interrupted provider jobs for the ingested snapshot. */
export class CanonicalProviderPostIngestRunner
  implements ProviderPostIngestRunner
{
  private readonly pipeline: Pick<ProviderDistillationPipeline, "run">;
  private readonly repository: ProviderPostIngestRepository;
  private readonly repositoryContext: unknown;
  private readonly repoId: string;
  private readonly sourceInput: ResolveHostAssistedDistillationSourceInput;
  private readonly sourceResolver: typeof resolveHostAssistedDistillationSource;

  constructor(options: CanonicalProviderPostIngestRunnerOptions) {
    const config = RepoKnowledgeConfigSchema.parse(options.config);
    this.repoId = RepositoryIdSchema.parse(options.repoId);
    this.pipeline = options.pipeline;
    this.repository = options.repository;
    this.repositoryContext = JSON.parse(
      canonicalizeJson(options.repositoryContext),
    ) as unknown;
    this.sourceResolver =
      options.sourceResolver ?? resolveHostAssistedDistillationSource;
    this.sourceInput = {
      outputSchemaDigest: DISTILLATION_OUTPUT_SCHEMA_DIGEST,
      promptDigest: Sha256DigestSchema.parse(options.promptDigest),
      repoId: this.repoId,
      repositoryContext: this.repositoryContext,
      trustPolicyDigest: computeTrustPolicyDigest(config.trust),
    };
  }

  /** Runs snapshot jobs through atomic lease admission and reports remaining work. */
  async run(
    request: ProviderPostIngestRequest,
  ): Promise<ProviderPostIngestResult> {
    if (request.ingest.repo_id !== this.repoId) {
      throw new ProviderPostIngestError(
        "INGEST_REPOSITORY_MISMATCH",
        "the ingest result belongs to a different repository",
      );
    }
    const initial = await this.repository.readSnapshot();
    const relevant = this.unfinishedJobs(
      initial,
      ingestedThreadIds(initial, request),
    );

    let distilled = 0;
    for (const { job, source } of relevant) {
      // The coordinator decides whether a processing lease has expired and
      // atomically fences its old generation before another provider attempt.
      // Awaiting-finalize work belongs to its existing finalization route.
      if (job.state !== "pending" && job.state !== "processing") continue;
      const result = await this.pipeline.run(
        this.pipelineRequest({ job, source }),
      );
      if (result.state === "finalized" || result.state === "skipped") {
        distilled += 1;
      }
    }

    const relevantIds = new Set(relevant.map(({ job }) => job.job_id));
    const current = await this.repository.readSnapshot();
    const pending = current.domain.distillJobs.filter(
      (job) => relevantIds.has(job.job_id) && isUnfinished(job),
    ).length;
    return { distilled, pending };
  }

  /** Jobs whose review context has since changed belong to a newer ingest. */
  private unfinishedJobs(
    snapshot: CanonicalProjectionSnapshot,
    threadIds: ReadonlySet<string>,
  ): readonly SourcedJob[] {
    return snapshot.domain.distillJobs
      .filter(
        (job) =>
          job.repo_id === this.repoId &&
          threadIds.has(job.thread_id) &&
          isUnfinished(job),
      )
      .sort((left, right) => compareCodeUnits(left.job_id, right.job_id))
      .flatMap((job) => {
        try {
          return [
            {
              job,
              source: this.sourceResolver(snapshot, job, this.sourceInput),
            },
          ];
        } catch (error) {
          if (isObsoleteContext(error)) return [];
          throw error;
        }
      });
  }

  private pipelineRequest({
    job,
    source,
  }: SourcedJob): Parameters<ProviderDistillationPipeline["run"]>[0] {
    return {
      job_id: job.job_id,
      repositoryContext: this.repositoryContext,
      thread: {
        contentFingerprint: source.contentFingerprint,
        distillationInputDigest: computeDistillationInputDigest({
          normalizedActors: source.normalizedActors,
          normalizedComments: source.normalizedComments,
          path: source.path,
          repositoryContext: this.repositoryContext,
          threadId: job.thread_id,
        }),
        distillationKey: source.distillationKey,
        normalizedActors: source.normalizedActors,
        normalizedComments: source.normalizedComments,
        path: source.path,
        threadId: job.thread_id,
      },
    };
  }
}

interface SourcedJob {
  readonly job: DistillJob;
  readonly source: CurrentHostAssistedDistillationSource;
}

/** Threads and review summaries of the snapshot this ingest just stored. */
function ingestedThreadIds(
  snapshot: CanonicalProjectionSnapshot,
  request: ProviderPostIngestRequest,
): ReadonlySet<string> {
  const ingested = snapshot.domain.pullRequestSnapshots.find(
    (candidate) =>
      candidate.repo_id === request.ingest.repo_id &&
      candidate.snapshot_id === request.ingest.snapshot_id &&
      candidate.pr_number === request.pr_number,
  );
  if (ingested === undefined) {
    throw new ProviderPostIngestError(
      "INGEST_SNAPSHOT_UNAVAILABLE",
      `snapshot ${request.ingest.snapshot_id} is not canonical for pull request ${request.pr_number}`,
    );
  }
  return new Set([...ingested.thread_ids, ...ingested.review_summary_ids]);
}

function isUnfinished(job: DistillJob): boolean {
  return job.state !== "done" && job.state !== "skipped";
}

function isObsoleteContext(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    error.code === "DISTILLATION_CONTEXT_CHANGED"
  );
}
