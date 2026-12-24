import { z } from "zod";

import { sortAndDedupeStrings } from "./canonical.js";
import {
  GitHubNodeIdSchema,
  IsoDateTimeSchema,
  PullRequestSnapshotSchema,
  RepositoryNameSchema,
  type PullRequestSnapshot,
} from "./domain-schemas.js";
import { GhRunner, type GhRunnerLike } from "./gh-runner.js";
import { collectConnection, type ConnectionPage } from "./github-connection.js";
import {
  GraphqlPageInfoSchema,
  GitHubSnapshotError,
  PAGE_INFO_FIELDS,
  assertGraphqlPageSize as pageSize,
  executeGhGraphql,
  graphqlResponseInvalid as responseInvalid,
  requireGraphqlRepository as requireRepository,
} from "./github-graphql.js";
import { createDomainId } from "./ids.js";
import { splitRepositoryName } from "./repository-name.js";
import { compileWhenHot } from "./zod-compile-when-hot.js";

export {
  MAX_GRAPHQL_CONNECTION_PAGES,
  MAX_GRAPHQL_PAGE_SIZE,
  GitHubSnapshotError,
  type GitHubSnapshotErrorCode,
} from "./github-graphql.js";

export const DEFAULT_REVIEW_THREAD_PAGE_SIZE = 20;
export const DEFAULT_REVIEW_COMMENT_PAGE_SIZE = 30;
export const DEFAULT_REVIEW_PAGE_SIZE = 50;

const ACTOR_FIELDS = `
  __typename
  login
  ... on Node { id }
`;

const COMMENT_FIELDS = `
  id
  author { ${ACTOR_FIELDS} }
  authorAssociation
  body
  diffHunk
  url
  createdAt
  updatedAt
`;

const REVIEW_FIELDS = `
  id
  author { ${ACTOR_FIELDS} }
  authorAssociation
  body
  state
  url
  createdAt
  updatedAt
  submittedAt
`;

export const FETCH_PULL_REQUEST_SNAPSHOT_QUERY = `
query FetchPullRequestSnapshot(
  $owner: String!
  $name: String!
  $number: Int!
  $threadPageSize: Int!
  $commentPageSize: Int!
  $reviewPageSize: Int!
) {
  repository(owner: $owner, name: $name) {
    id
    nameWithOwner
    pullRequest(number: $number) {
      id
      number
      title
      mergedAt
      baseRefOid
      headRefOid
      updatedAt
      reviewThreads(first: $threadPageSize) {
        pageInfo { ${PAGE_INFO_FIELDS} }
        nodes {
          id
          path
          isResolved
          isOutdated
          comments(first: $commentPageSize) {
            pageInfo { ${PAGE_INFO_FIELDS} }
            nodes { ${COMMENT_FIELDS} }
          }
        }
      }
      reviews(first: $reviewPageSize) {
        pageInfo { ${PAGE_INFO_FIELDS} }
        nodes { ${REVIEW_FIELDS} }
      }
    }
  }
}`;

export const FETCH_REVIEW_THREADS_PAGE_QUERY = `
query FetchReviewThreadsPage(
  $owner: String!
  $name: String!
  $number: Int!
  $after: String!
  $threadPageSize: Int!
  $commentPageSize: Int!
) {
  repository(owner: $owner, name: $name) {
    id
    pullRequest(number: $number) {
      id
      number
      reviewThreads(first: $threadPageSize, after: $after) {
        pageInfo { ${PAGE_INFO_FIELDS} }
        nodes {
          id
          path
          isResolved
          isOutdated
          comments(first: $commentPageSize) {
            pageInfo { ${PAGE_INFO_FIELDS} }
            nodes { ${COMMENT_FIELDS} }
          }
        }
      }
    }
  }
}`;

export const FETCH_REVIEW_THREAD_COMMENTS_PAGE_QUERY = `
query FetchReviewThreadCommentsPage(
  $threadId: ID!
  $after: String!
  $commentPageSize: Int!
) {
  node(id: $threadId) {
    __typename
    ... on PullRequestReviewThread {
      id
      comments(first: $commentPageSize, after: $after) {
        pageInfo { ${PAGE_INFO_FIELDS} }
        nodes { ${COMMENT_FIELDS} }
      }
    }
  }
}`;

export const FETCH_PULL_REQUEST_REVIEWS_PAGE_QUERY = `
query FetchPullRequestReviewsPage(
  $owner: String!
  $name: String!
  $number: Int!
  $after: String!
  $reviewPageSize: Int!
) {
  repository(owner: $owner, name: $name) {
    id
    pullRequest(number: $number) {
      id
      number
      reviews(first: $reviewPageSize, after: $after) {
        pageInfo { ${PAGE_INFO_FIELDS} }
        nodes { ${REVIEW_FIELDS} }
      }
    }
  }
}`;

export const VALIDATE_PULL_REQUEST_SNAPSHOT_QUERY = `
query ValidatePullRequestSnapshot(
  $owner: String!
  $name: String!
  $number: Int!
  $threadIds: [ID!]!
) {
  repository(owner: $owner, name: $name) {
    id
    pullRequest(number: $number) {
      id
      number
      title
      mergedAt
      baseRefOid
      headRefOid
      updatedAt
      reviewThreads(first: 1) { totalCount }
      reviews(first: 1) { totalCount }
    }
  }
  nodes(ids: $threadIds) {
    __typename
    ... on PullRequestReviewThread {
      id
      path
      isResolved
      isOutdated
      comments(first: 1) { totalCount }
    }
  }
}`;

const ActorSchema = z.strictObject({
  __typename: z.string().min(1),
  id: GitHubNodeIdSchema,
  login: z.string().min(1),
});

const ReviewCommentSchema = z.strictObject({
  author: ActorSchema.nullable(),
  authorAssociation: z.string().min(1),
  body: z.string(),
  createdAt: IsoDateTimeSchema,
  diffHunk: z.string(),
  id: GitHubNodeIdSchema,
  updatedAt: IsoDateTimeSchema,
  url: z.url(),
});

const ReviewCommentsConnectionSchema = z.strictObject({
  nodes: z.array(ReviewCommentSchema),
  pageInfo: GraphqlPageInfoSchema,
});

const ReviewThreadNodeSchema = z.strictObject({
  comments: ReviewCommentsConnectionSchema,
  id: GitHubNodeIdSchema,
  isOutdated: z.boolean(),
  isResolved: z.boolean(),
  path: z.string(),
});

const ReviewThreadsConnectionSchema = z.strictObject({
  nodes: z.array(ReviewThreadNodeSchema),
  pageInfo: GraphqlPageInfoSchema,
});

const ReviewSummarySchema = z.strictObject({
  author: ActorSchema.nullable(),
  authorAssociation: z.string().min(1),
  body: z.string(),
  createdAt: IsoDateTimeSchema,
  id: GitHubNodeIdSchema,
  state: z.string().min(1),
  submittedAt: IsoDateTimeSchema.nullable(),
  updatedAt: IsoDateTimeSchema,
  url: z.url(),
});

const ReviewsConnectionSchema = z.strictObject({
  nodes: z.array(ReviewSummarySchema),
  pageInfo: GraphqlPageInfoSchema,
});

const InitialResponseDataSchema = compileWhenHot(
  z.strictObject({
    repository: z
      .strictObject({
        id: GitHubNodeIdSchema,
        nameWithOwner: RepositoryNameSchema,
        pullRequest: z
          .strictObject({
            baseRefOid: z.string().min(1),
            headRefOid: z.string().min(1),
            id: GitHubNodeIdSchema,
            mergedAt: IsoDateTimeSchema.nullable(),
            number: z.number().int().positive(),
            reviewThreads: ReviewThreadsConnectionSchema,
            reviews: ReviewsConnectionSchema.nullable(),
            title: z.string().min(1),
            updatedAt: IsoDateTimeSchema,
          })
          .nullable(),
      })
      .nullable(),
  }),
);

const ThreadPageResponseDataSchema = compileWhenHot(
  z.strictObject({
    repository: z
      .strictObject({
        id: GitHubNodeIdSchema,
        pullRequest: z
          .strictObject({
            id: GitHubNodeIdSchema,
            number: z.number().int().positive(),
            reviewThreads: ReviewThreadsConnectionSchema,
          })
          .nullable(),
      })
      .nullable(),
  }),
);

const CommentPageResponseDataSchema = compileWhenHot(
  z.strictObject({
    node: z
      .strictObject({
        __typename: z.literal("PullRequestReviewThread"),
        comments: ReviewCommentsConnectionSchema,
        id: GitHubNodeIdSchema,
      })
      .nullable(),
  }),
);

const ReviewPageResponseDataSchema = compileWhenHot(
  z.strictObject({
    repository: z
      .strictObject({
        id: GitHubNodeIdSchema,
        pullRequest: z
          .strictObject({
            id: GitHubNodeIdSchema,
            number: z.number().int().positive(),
            reviews: ReviewsConnectionSchema.nullable(),
          })
          .nullable(),
      })
      .nullable(),
  }),
);

const ConnectionCountSchema = z.strictObject({
  totalCount: z.number().int().min(0),
});

const SnapshotValidationResponseDataSchema = compileWhenHot(
  z.strictObject({
    nodes: z.array(
      z
        .strictObject({
          __typename: z.literal("PullRequestReviewThread"),
          comments: ConnectionCountSchema,
          id: GitHubNodeIdSchema,
          isOutdated: z.boolean(),
          isResolved: z.boolean(),
          path: z.string(),
        })
        .nullable(),
    ),
    repository: z
      .strictObject({
        id: GitHubNodeIdSchema,
        pullRequest: z
          .strictObject({
            baseRefOid: z.string().min(1),
            headRefOid: z.string().min(1),
            id: GitHubNodeIdSchema,
            mergedAt: IsoDateTimeSchema.nullable(),
            number: z.number().int().positive(),
            reviewThreads: ConnectionCountSchema,
            reviews: ConnectionCountSchema.nullable(),
            title: z.string().min(1),
            updatedAt: IsoDateTimeSchema,
          })
          .nullable(),
      })
      .nullable(),
  }),
);

export type GitHubReviewActor = z.infer<typeof ActorSchema>;
export type GitHubReviewComment = z.infer<typeof ReviewCommentSchema>;

export interface GitHubReviewThread {
  readonly comments: readonly GitHubReviewComment[];
  readonly id: string;
  readonly isOutdated: boolean;
  readonly isResolved: boolean;
  readonly path: string;
}

export interface GitHubReviewSummary {
  readonly author: GitHubReviewActor | null;
  readonly authorAssociation: string;
  readonly body: string;
  readonly createdAt: string;
  readonly id: string;
  readonly state: string;
  readonly submittedAt: string | null;
  readonly syntheticThreadId: string;
  readonly updatedAt: string;
  readonly url: string;
}

export interface GitHubRepositoryMetadata {
  readonly id: string;
  readonly nameWithOwner: string;
}

export interface GitHubPullRequestMetadata {
  readonly baseRefOid: string;
  readonly headRefOid: string;
  readonly id: string;
  readonly mergedAt: string | null;
  readonly number: number;
  readonly title: string;
}

export interface CompleteGitHubPullRequestSnapshot {
  readonly pullRequest: GitHubPullRequestMetadata;
  readonly repository: GitHubRepositoryMetadata;
  readonly reviewSummaries: readonly GitHubReviewSummary[];
  readonly snapshot: PullRequestSnapshot;
  readonly threads: readonly GitHubReviewThread[];
}

export interface FetchGitHubPullRequestRequest {
  readonly prNumber: number;
  readonly repo: string;
}

export interface GitHubPullRequestClientOptions {
  readonly commentPageSize?: number;
  readonly ghRunner?: GhRunnerLike;
  readonly nextSnapshotId?: () => string;
  readonly now?: () => Date;
  readonly reviewPageSize?: number;
  readonly threadPageSize?: number;
}

type ReviewThreadNode = z.infer<typeof ReviewThreadNodeSchema>;
type ReviewSummaryNode = z.infer<typeof ReviewSummarySchema>;
type SnapshotValidationResponse = z.infer<
  typeof SnapshotValidationResponseDataSchema
>;
type InitialPullRequest = NonNullable<
  NonNullable<
    z.infer<typeof InitialResponseDataSchema>["repository"]
  >["pullRequest"]
>;

interface InitialSnapshotPage {
  readonly firstReviews: ConnectionPage<ReviewSummaryNode>;
  readonly pullRequest: InitialPullRequest;
  readonly repository: GitHubRepositoryMetadata;
}

interface PullRequestIdentity {
  readonly baseRefOid: string;
  readonly headRefOid: string;
  readonly mergedAt: string | null;
  readonly prId: string;
  readonly prNumber: number;
  readonly repoId: string;
  readonly title: string;
  readonly updatedAt: string;
}

/** Fetches only complete PR snapshots; every partial state fails by throwing. */
export class GitHubPullRequestSnapshotClient {
  private readonly commentPageSize: number;
  private readonly ghRunner: GhRunnerLike;
  private readonly nextSnapshotId: () => string;
  private readonly now: () => Date;
  private readonly reviewPageSize: number;
  private readonly threadPageSize: number;

  constructor(options: GitHubPullRequestClientOptions = {}) {
    this.commentPageSize = pageSize(
      options.commentPageSize ?? DEFAULT_REVIEW_COMMENT_PAGE_SIZE,
      "commentPageSize",
    );
    this.ghRunner = options.ghRunner ?? new GhRunner();
    this.nextSnapshotId =
      options.nextSnapshotId ?? (() => createDomainId("snapshot"));
    this.now = options.now ?? (() => new Date());
    this.reviewPageSize = pageSize(
      options.reviewPageSize ?? DEFAULT_REVIEW_PAGE_SIZE,
      "reviewPageSize",
    );
    this.threadPageSize = pageSize(
      options.threadPageSize ?? DEFAULT_REVIEW_THREAD_PAGE_SIZE,
      "threadPageSize",
    );
  }

  async fetchCompleteSnapshot(
    request: FetchGitHubPullRequestRequest,
  ): Promise<CompleteGitHubPullRequestSnapshot> {
    const repo = RepositoryNameSchema.parse(request.repo);
    if (!Number.isSafeInteger(request.prNumber) || request.prNumber < 1) {
      throw new TypeError("prNumber must be a positive safe integer");
    }
    const { name, owner } = splitRepositoryName(repo);
    const { firstReviews, pullRequest, repository } =
      await this.fetchInitialPage(owner, name, request.prNumber);
    const identity = pullRequestIdentity(repository.id, pullRequest);
    if (identity.prNumber !== request.prNumber) {
      throw changedError("initial snapshot");
    }

    const threads = await this.collectThreads(
      owner,
      name,
      identity,
      pullRequest.reviewThreads,
    );
    const reviews = await this.collectReviews(
      owner,
      name,
      identity,
      firstReviews,
    );

    const observedAt = this.now().toISOString();
    assertSnapshotStable(
      await this.fetchSnapshotValidation(owner, name, identity, threads),
      identity,
      threads,
      reviews.length,
    );

    return {
      pullRequest: {
        baseRefOid: pullRequest.baseRefOid,
        headRefOid: pullRequest.headRefOid,
        id: pullRequest.id,
        mergedAt: pullRequest.mergedAt,
        number: pullRequest.number,
        title: pullRequest.title,
      },
      repository,
      reviewSummaries: reviews.map((review) => ({
        ...review,
        syntheticThreadId: reviewSummaryThreadId(review.id),
      })),
      snapshot: completeSnapshotRecord({
        identity,
        observedAt,
        reviews,
        snapshotId: this.nextSnapshotId(),
        threads,
      }),
      threads,
    };
  }

  private async fetchInitialPage(
    owner: string,
    name: string,
    prNumber: number,
  ): Promise<InitialSnapshotPage> {
    const operation = "initial snapshot";
    const page = await this.execute(
      operation,
      FETCH_PULL_REQUEST_SNAPSHOT_QUERY,
      { name, owner },
      {
        commentPageSize: this.commentPageSize,
        number: prNumber,
        reviewPageSize: this.reviewPageSize,
        threadPageSize: this.threadPageSize,
      },
      InitialResponseDataSchema,
    );
    const repository = requireRepository(page.repository, operation);
    const pullRequest = requirePullRequest(repository.pullRequest, operation);
    if (pullRequest.reviews === null) {
      throw responseInvalid(operation, "reviews connection was null");
    }
    return {
      firstReviews: pullRequest.reviews,
      pullRequest,
      repository: {
        id: repository.id,
        nameWithOwner: repository.nameWithOwner,
      },
    };
  }

  /** Every thread is listed before the first extra comment page is read. */
  private async collectThreads(
    owner: string,
    name: string,
    identity: PullRequestIdentity,
    firstPage: ConnectionPage<ReviewThreadNode>,
  ): Promise<readonly GitHubReviewThread[]> {
    const nodes = await collectConnection({
      connection: "reviewThreads",
      fetchPage: (cursor) =>
        this.fetchThreadPage(owner, name, identity, cursor),
      firstPage,
      firstPageOperation: "initial reviewThreads page",
      nodeKind: "thread",
      pageOperation: "reviewThreads page",
    });
    const threads: GitHubReviewThread[] = [];
    for (const node of nodes) {
      threads.push({
        comments: await this.collectComments(node),
        id: node.id,
        isOutdated: node.isOutdated,
        isResolved: node.isResolved,
        path: node.path,
      });
    }
    return threads;
  }

  private async collectComments(
    thread: ReviewThreadNode,
  ): Promise<readonly GitHubReviewComment[]> {
    const operation = `comments for ${thread.id}`;
    return collectConnection({
      connection: operation,
      fetchPage: async (cursor) => {
        const page = await this.execute(
          operation,
          FETCH_REVIEW_THREAD_COMMENTS_PAGE_QUERY,
          { after: cursor, threadId: thread.id },
          { commentPageSize: this.commentPageSize },
          CommentPageResponseDataSchema,
        );
        if (page.node === null || page.node.id !== thread.id) {
          throw changedError(operation);
        }
        return page.node.comments;
      },
      firstPage: thread.comments,
      firstPageOperation: `initial ${operation}`,
      nodeKind: "comment",
      pageOperation: operation,
    });
  }

  private async collectReviews(
    owner: string,
    name: string,
    identity: PullRequestIdentity,
    firstPage: ConnectionPage<ReviewSummaryNode>,
  ): Promise<readonly ReviewSummaryNode[]> {
    return collectConnection({
      connection: "reviews",
      fetchPage: (cursor) =>
        this.fetchReviewPage(owner, name, identity, cursor),
      firstPage,
      firstPageOperation: "initial reviews page",
      nodeKind: "review",
      pageOperation: "reviews page",
    });
  }

  private async fetchThreadPage(
    owner: string,
    name: string,
    identity: PullRequestIdentity,
    cursor: string,
  ): Promise<ConnectionPage<ReviewThreadNode>> {
    const operation = "reviewThreads page";
    const page = await this.execute(
      operation,
      FETCH_REVIEW_THREADS_PAGE_QUERY,
      { after: cursor, name, owner },
      {
        commentPageSize: this.commentPageSize,
        number: identity.prNumber,
        threadPageSize: this.threadPageSize,
      },
      ThreadPageResponseDataSchema,
    );
    const repository = requireRepository(page.repository, operation);
    const pullRequest = requirePullRequest(repository.pullRequest, operation);
    assertIdentity(repository.id, pullRequest, identity, operation);
    return pullRequest.reviewThreads;
  }

  private async fetchReviewPage(
    owner: string,
    name: string,
    identity: PullRequestIdentity,
    cursor: string,
  ): Promise<ConnectionPage<ReviewSummaryNode>> {
    const operation = "reviews page";
    const page = await this.execute(
      operation,
      FETCH_PULL_REQUEST_REVIEWS_PAGE_QUERY,
      { after: cursor, name, owner },
      { number: identity.prNumber, reviewPageSize: this.reviewPageSize },
      ReviewPageResponseDataSchema,
    );
    const repository = requireRepository(page.repository, operation);
    const pullRequest = requirePullRequest(repository.pullRequest, operation);
    assertIdentity(repository.id, pullRequest, identity, operation);
    if (pullRequest.reviews === null) {
      throw responseInvalid(operation, "reviews connection was null");
    }
    return pullRequest.reviews;
  }

  private async fetchSnapshotValidation(
    owner: string,
    name: string,
    identity: PullRequestIdentity,
    threads: readonly GitHubReviewThread[],
  ): Promise<SnapshotValidationResponse> {
    return this.execute(
      "snapshot validation",
      VALIDATE_PULL_REQUEST_SNAPSHOT_QUERY,
      { name, owner },
      { number: identity.prNumber },
      SnapshotValidationResponseDataSchema,
      { threadIds: threads.map((thread) => thread.id) },
    );
  }

  private async execute<T>(
    operation: string,
    query: string,
    stringVariables: Readonly<Record<string, string>>,
    integerVariables: Readonly<Record<string, number>>,
    schema: z.ZodType<T>,
    stringListVariables: Readonly<Record<string, readonly string[]>> = {},
  ): Promise<T> {
    return executeGhGraphql({
      ghRunner: this.ghRunner,
      integerVariables,
      operation,
      query,
      schema,
      stringListVariables,
      stringVariables,
    });
  }
}

export function reviewSummaryThreadId(reviewId: string): string {
  return `review-summary:${GitHubNodeIdSchema.parse(reviewId)}`;
}

function pullRequestIdentity(
  repoId: string,
  pullRequest: InitialPullRequest,
): PullRequestIdentity {
  return {
    baseRefOid: pullRequest.baseRefOid,
    headRefOid: pullRequest.headRefOid,
    mergedAt: pullRequest.mergedAt,
    prId: pullRequest.id,
    prNumber: pullRequest.number,
    repoId,
    title: pullRequest.title,
    updatedAt: pullRequest.updatedAt,
  };
}

function completeSnapshotRecord(input: {
  readonly identity: PullRequestIdentity;
  readonly observedAt: string;
  readonly reviews: readonly ReviewSummaryNode[];
  readonly snapshotId: string;
  readonly threads: readonly GitHubReviewThread[];
}): PullRequestSnapshot {
  const parsed = PullRequestSnapshotSchema.safeParse({
    complete: true,
    observed_at: input.observedAt,
    pr_number: input.identity.prNumber,
    repo_id: input.identity.repoId,
    review_summary_ids: sortAndDedupeStrings(
      input.reviews.map((review) => review.id),
    ),
    snapshot_id: input.snapshotId,
    thread_ids: sortAndDedupeStrings(input.threads.map((thread) => thread.id)),
  });
  if (!parsed.success) {
    throw new GitHubSnapshotError(
      "SNAPSHOT_INVALID",
      "snapshot finalization",
      parsed.error.message,
      { cause: parsed.error },
    );
  }
  return parsed.data;
}

/** Fails unless a second read still matches everything that was captured. */
function assertSnapshotStable(
  validation: SnapshotValidationResponse,
  identity: PullRequestIdentity,
  threads: readonly GitHubReviewThread[],
  reviewCount: number,
): void {
  const operation = "snapshot validation";
  const repository = requireRepository(validation.repository, operation);
  const pullRequest = requirePullRequest(repository.pullRequest, operation);
  assertIdentity(repository.id, pullRequest, identity, operation);
  if (pullRequest.reviews === null) {
    throw responseInvalid(operation, "reviews connection was null");
  }
  if (
    pullRequest.baseRefOid !== identity.baseRefOid ||
    pullRequest.headRefOid !== identity.headRefOid ||
    pullRequest.mergedAt !== identity.mergedAt ||
    pullRequest.title !== identity.title ||
    pullRequest.updatedAt !== identity.updatedAt ||
    pullRequest.reviewThreads.totalCount !== threads.length ||
    pullRequest.reviews.totalCount !== reviewCount ||
    validation.nodes.length !== threads.length
  ) {
    throw changedError(operation);
  }
  const validatedThreads = new Map(
    validation.nodes.map((node) => {
      if (node === null) throw changedError(operation);
      return [node.id, node] as const;
    }),
  );
  if (
    validatedThreads.size !== validation.nodes.length ||
    !threads.every((thread) =>
      isUnchangedThread(validatedThreads.get(thread.id), thread),
    )
  ) {
    throw changedError(operation);
  }
}

function isUnchangedThread(
  validated: SnapshotValidationResponse["nodes"][number] | undefined,
  thread: GitHubReviewThread,
): boolean {
  return (
    validated !== undefined &&
    validated !== null &&
    validated.path === thread.path &&
    validated.isResolved === thread.isResolved &&
    validated.isOutdated === thread.isOutdated &&
    validated.comments.totalCount === thread.comments.length
  );
}

function assertIdentity(
  repoId: string,
  pullRequest: { readonly id: string; readonly number: number },
  expected: PullRequestIdentity,
  operation: string,
): void {
  if (
    repoId !== expected.repoId ||
    pullRequest.id !== expected.prId ||
    pullRequest.number !== expected.prNumber
  ) {
    throw changedError(operation);
  }
}

function requirePullRequest<T>(value: T | null, operation: string): T {
  if (value === null) {
    throw new GitHubSnapshotError(
      "PULL_REQUEST_NOT_FOUND",
      operation,
      "pull request was not found or was not accessible",
    );
  }
  return value;
}

function changedError(operation: string): GitHubSnapshotError {
  return new GitHubSnapshotError(
    "PULL_REQUEST_CHANGED",
    operation,
    "repository, pull request, or review data changed during snapshot capture",
  );
}
