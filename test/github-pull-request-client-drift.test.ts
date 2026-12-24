import { describe, expect, it } from "vitest";

import {
  FETCH_PULL_REQUEST_REVIEWS_PAGE_QUERY,
  FETCH_PULL_REQUEST_SNAPSHOT_QUERY,
  FETCH_REVIEW_THREAD_COMMENTS_PAGE_QUERY,
  FETCH_REVIEW_THREADS_PAGE_QUERY,
  GitHubPullRequestSnapshotClient,
  VALIDATE_PULL_REQUEST_SNAPSHOT_QUERY,
} from "../src/experimental.js";

const NOW = "2026-08-06T00:00:00.000Z";
const LAST_PAGE = { endCursor: null, hasNextPage: false };
const MORE = { endCursor: "next", hasNextPage: true };

const OPERATIONS = new Map([
  [FETCH_PULL_REQUEST_SNAPSHOT_QUERY, "initial"],
  [FETCH_REVIEW_THREADS_PAGE_QUERY, "threads"],
  [FETCH_REVIEW_THREAD_COMMENTS_PAGE_QUERY, "comments"],
  [FETCH_PULL_REQUEST_REVIEWS_PAGE_QUERY, "reviews"],
  [VALIDATE_PULL_REQUEST_SNAPSHOT_QUERY, "validation"],
]);

interface Response {
  node?: { comments: Page; id: string } & Record<string, unknown>;
  nodes?: Record<string, unknown>[];
  repository?: {
    id: string;
    pullRequest: Record<string, unknown> & {
      reviews?: unknown;
      reviewThreads?: unknown;
    };
  } & Record<string, unknown>;
}

interface Page {
  nodes: unknown[];
  pageInfo: { endCursor: string | null; hasNextPage: boolean };
}

/** Two pages of threads, comments, and reviews, and a matching second read. */
function responses(): Record<string, Response> {
  const metadata = {
    baseRefOid: "base-oid",
    headRefOid: "head-oid",
    id: "PR_1",
    mergedAt: NOW,
    number: 7,
    title: "Title",
    updatedAt: NOW,
  };
  return {
    initial: {
      repository: {
        id: "R_1",
        nameWithOwner: "owner/repository",
        pullRequest: {
          ...metadata,
          reviews: { nodes: [review("review-1")], pageInfo: MORE },
          reviewThreads: {
            nodes: [thread("thread-1", MORE, "comment-1")],
            pageInfo: MORE,
          },
        },
      },
    },
    threads: {
      repository: {
        id: "R_1",
        pullRequest: {
          id: "PR_1",
          number: 7,
          reviewThreads: {
            nodes: [thread("thread-2", LAST_PAGE, "comment-3")],
            pageInfo: LAST_PAGE,
          },
        },
      },
    },
    comments: {
      node: {
        __typename: "PullRequestReviewThread",
        comments: { nodes: [comment("comment-2")], pageInfo: LAST_PAGE },
        id: "thread-1",
      },
    },
    reviews: {
      repository: {
        id: "R_1",
        pullRequest: {
          id: "PR_1",
          number: 7,
          reviews: { nodes: [review("review-2")], pageInfo: LAST_PAGE },
        },
      },
    },
    validation: {
      nodes: [validated("thread-1", 2), validated("thread-2", 1)],
      repository: {
        id: "R_1",
        pullRequest: {
          ...metadata,
          reviews: { totalCount: 2 },
          reviewThreads: { totalCount: 2 },
        },
      },
    },
  };
}

type Change = (response: Record<string, Response>) => void;

function fetchWith(change: Change, snapshotId?: string) {
  const answers = responses();
  change(answers);
  const requests: string[] = [];
  const result = new GitHubPullRequestSnapshotClient({
    commentPageSize: 11,
    ghRunner: {
      run: async (args) => {
        const fields = args.filter((_, index) => args[index - 1] !== "api");
        const query = fields
          .find((value) => value.startsWith("query="))
          ?.slice("query=".length);
        const operation = OPERATIONS.get(query ?? "") ?? "unknown";
        requests.push(
          [
            operation,
            ...fields
              .filter((value) => /^\w+(?:\[\])?=/u.test(value))
              .filter((value) => !value.startsWith("query="))
              .sort(),
          ].join(" "),
        );
        return {
          stderr: "",
          stdout: JSON.stringify({ data: answers[operation] }),
        };
      },
    },
    nextSnapshotId: () => snapshotId ?? "snap_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    now: () => new Date(NOW),
    reviewPageSize: 12,
    threadPageSize: 13,
  }).fetchCompleteSnapshot({ prNumber: 7, repo: "owner/repository" });
  return { requests, result };
}

/** Repeats a listed node, or returns a cursor that cannot be followed. */
function pageOf(response: Response, key: "reviews" | "reviewThreads"): Page {
  return response.repository!.pullRequest[key] as Page;
}

describe("a snapshot that spans several pages", () => {
  it("asks for each page with its own cursor, owner, and sizes", async () => {
    const { requests, result } = fetchWith(() => undefined);

    await expect(result).resolves.toMatchObject({
      snapshot: {
        review_summary_ids: ["review-1", "review-2"],
        thread_ids: ["thread-1", "thread-2"],
      },
    });
    expect(requests).toEqual([
      "initial commentPageSize=11 name=repository number=7 owner=owner reviewPageSize=12 threadPageSize=13",
      "threads after=next commentPageSize=11 name=repository number=7 owner=owner threadPageSize=13",
      "comments after=next commentPageSize=11 threadId=thread-1",
      "reviews after=next name=repository number=7 owner=owner reviewPageSize=12",
      "validation name=repository number=7 owner=owner threadIds[]=thread-1 threadIds[]=thread-2",
    ]);
  });

  it("refuses a pull request number that is not positive before any request", async () => {
    let calls = 0;
    const client = new GitHubPullRequestSnapshotClient({
      ghRunner: {
        run: async () => {
          calls += 1;
          throw new Error("unexpected request");
        },
      },
    });
    for (const prNumber of [0, 1.5]) {
      await expect(
        client.fetchCompleteSnapshot({ prNumber, repo: "owner/repository" }),
      ).rejects.toThrow("prNumber must be a positive safe integer");
    }
    expect(calls).toBe(0);
  });

  it("refuses to hand out a snapshot whose own ID is invalid", async () => {
    await expect(
      fetchWith(() => undefined, "not-a-snapshot-id").result,
    ).rejects.toMatchObject({
      cause: expect.objectContaining({ name: "ZodError" }),
      code: "SNAPSHOT_INVALID",
      operation: "snapshot finalization",
    });
  });
});

describe("a listing that moves while it is read", () => {
  it.each<readonly [string, string, string, Change]>([
    [
      "a thread repeats on the first page",
      "initial reviewThreads page",
      "thread thread-1",
      ({ initial }) => {
        const { nodes } = pageOf(initial!, "reviewThreads");
        nodes.push(nodes[0]);
      },
    ],
    [
      "a thread repeats on a later page",
      "reviewThreads page",
      "thread thread-1",
      ({ initial, threads }) => {
        pageOf(threads!, "reviewThreads").nodes = pageOf(
          initial!,
          "reviewThreads",
        ).nodes;
      },
    ],
    [
      "a comment repeats on the first page",
      "initial comments for thread-1",
      "comment comment-1",
      ({ initial }) => {
        const [first] = pageOf(initial!, "reviewThreads").nodes as {
          comments: Page;
        }[];
        first!.comments.nodes.push(first!.comments.nodes[0]);
      },
    ],
    [
      "a comment repeats on a later page",
      "comments for thread-1",
      "comment comment-1",
      ({ comments }) => {
        comments!.node!.comments.nodes = [comment("comment-1")];
      },
    ],
    [
      "a review repeats on the first page",
      "initial reviews page",
      "review review-1",
      ({ initial }) => {
        const { nodes } = pageOf(initial!, "reviews");
        nodes.push(nodes[0]);
      },
    ],
    [
      "a review repeats on a later page",
      "reviews page",
      "review review-1",
      ({ reviews }) => {
        pageOf(reviews!, "reviews").nodes = [review("review-1")];
      },
    ],
    [
      "the thread cursor repeats",
      "reviewThreads",
      "cursor",
      ({ threads }) => {
        pageOf(threads!, "reviewThreads").pageInfo = MORE;
      },
    ],
    [
      "the comment cursor repeats",
      "comments for thread-1",
      "cursor",
      ({ comments }) => {
        comments!.node!.comments.pageInfo = MORE;
      },
    ],
    [
      "the review cursor repeats",
      "reviews",
      "cursor",
      ({ reviews }) => {
        pageOf(reviews!, "reviews").pageInfo = MORE;
      },
    ],
  ])("names the page when %s", async (_, operation, message, change) => {
    await expect(fetchWith(change).result).rejects.toMatchObject({
      message: expect.stringContaining(message),
      operation,
    });
  });

  it.each<readonly [string, string, Change]>([
    [
      "initial snapshot",
      "the pull request number",
      ({ initial }) => {
        initial!.repository!.pullRequest.number = 8;
      },
    ],
    [
      "comments for thread-1",
      "the thread a comment page belongs to",
      ({ comments }) => {
        comments!.node!.id = "thread-9";
      },
    ],
    ...(["threads", "reviews", "validation"] as const).flatMap((name) =>
      (
        [
          [
            "the repository",
            (response) => {
              response.repository!.id = "R_9";
            },
          ],
          [
            "the pull request ID",
            (response) => {
              response.repository!.pullRequest.id = "PR_9";
            },
          ],
          [
            "the pull request number",
            (response) => {
              response.repository!.pullRequest.number = 9;
            },
          ],
        ] as const satisfies readonly (readonly [
          string,
          (response: Response) => void,
        ])[]
      ).map(
        ([what, change]) =>
          [
            {
              reviews: "reviews page",
              threads: "reviewThreads page",
              validation: "snapshot validation",
            }[name],
            what,
            (all: Record<string, Response>) => change(all[name]!),
          ] as const,
      ),
    ),
    ...Object.entries({
      baseRefOid: "other-oid",
      headRefOid: "other-oid",
      mergedAt: null,
      reviews: { totalCount: 3 },
      reviewThreads: { totalCount: 3 },
      title: "Other title",
      updatedAt: "2026-08-06T00:00:01.000Z",
    }).map(
      ([field, value]) =>
        [
          "snapshot validation",
          `the pull request's ${field}`,
          ({ validation }: Record<string, Response>) => {
            validation!.repository!.pullRequest[field] = value;
          },
        ] as const,
    ),
    ...Object.entries({
      comments: { totalCount: 3 },
      id: "thread-9",
      isOutdated: true,
      isResolved: false,
      path: "src/other.ts",
    }).map(
      ([field, value]) =>
        [
          "snapshot validation",
          `a thread's ${field}`,
          ({ validation }: Record<string, Response>) => {
            validation!.nodes![1]![field] = value;
          },
        ] as const,
    ),
    [
      "snapshot validation",
      "the number of threads read back",
      ({ validation }) => {
        validation!.nodes!.push(validated("thread-3", 1));
      },
    ],
  ])("fails in %s when it changes %s", async (operation, _, change) => {
    await expect(fetchWith(change).result).rejects.toMatchObject({
      code: "PULL_REQUEST_CHANGED",
      operation,
    });
  });

  it.each([
    ["initial", "initial snapshot"],
    ["reviews", "reviews page"],
    ["validation", "snapshot validation"],
  ] as const)(
    "reports a null reviews connection in the %s response",
    async (name, operation) => {
      await expect(
        fetchWith((all) => {
          all[name]!.repository!.pullRequest.reviews = null;
        }).result,
      ).rejects.toMatchObject({
        message: expect.stringContaining("reviews connection was null"),
        operation,
      });
    },
  );
});

function thread(id: string, pageInfo: Page["pageInfo"], commentId: string) {
  return {
    comments: { nodes: [comment(commentId)], pageInfo },
    id,
    isOutdated: false,
    isResolved: true,
    path: "src/index.ts",
  };
}

function validated(id: string, totalCount: number): Record<string, unknown> {
  return {
    __typename: "PullRequestReviewThread",
    comments: { totalCount },
    id,
    isOutdated: false,
    isResolved: true,
    path: "src/index.ts",
  };
}

function comment(id: string) {
  return {
    author: { __typename: "User", id: "U_1", login: "alice" },
    authorAssociation: "MEMBER",
    body: "Body",
    createdAt: NOW,
    diffHunk: "@@ -1 +1 @@",
    id,
    updatedAt: NOW,
    url: "https://github.com/owner/repository/pull/7#discussion_r1",
  };
}

function review(id: string) {
  return {
    author: { __typename: "User", id: "U_1", login: "alice" },
    authorAssociation: "MEMBER",
    body: "Summary",
    createdAt: NOW,
    id,
    state: "COMMENTED",
    submittedAt: NOW,
    updatedAt: NOW,
    url: "https://github.com/owner/repository/pull/7#pullrequestreview-1",
  };
}
