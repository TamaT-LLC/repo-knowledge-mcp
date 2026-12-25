import { describe, expect, it } from "vitest";

import {
  collectConnection,
  type ConnectionPage,
  type ConnectionSource,
} from "../src/github-connection.js";

interface Node {
  readonly id: string;
}

describe("collectConnection", () => {
  it("returns every node in listing order without touching the first page", async () => {
    const firstPage = page(["a", "b"], "cursor-1");
    const cursors: string[] = [];

    const nodes = await collectConnection(
      source(firstPage, async (cursor) => {
        cursors.push(cursor);
        return cursor === "cursor-1"
          ? page(["c"], "cursor-2")
          : page(["d"], null);
      }),
    );

    expect(nodes.map((node) => node.id)).toEqual(["a", "b", "c", "d"]);
    expect(cursors).toEqual(["cursor-1", "cursor-2"]);
    expect(firstPage.nodes).toHaveLength(2);
  });

  it("names the page that repeated a node", async () => {
    await expect(
      collectConnection(source(page(["a", "a"], null), neverFetched)),
    ).rejects.toMatchObject({
      code: "DUPLICATE_GRAPHQL_NODE",
      message: expect.stringContaining("item a"),
      operation: "initial items page",
    });
    await expect(
      collectConnection(
        source(page(["a"], "cursor-1"), async () => page(["a"], null)),
      ),
    ).rejects.toMatchObject({
      code: "DUPLICATE_GRAPHQL_NODE",
      operation: "items page",
    });
  });

  it("stops a listing that never ends", async () => {
    let pages = 1;

    await expect(
      collectConnection(
        source(page([], "cursor-1"), async () => page([], `cursor-${++pages}`)),
      ),
    ).rejects.toMatchObject({
      code: "GRAPHQL_PAGINATION_INVALID",
      message: expect.stringContaining("page safety limit"),
    });
  });

  it("rejects a cursor that repeats", async () => {
    await expect(
      collectConnection(
        source(page(["a"], "cursor-1"), async () => page([], "cursor-1")),
      ),
    ).rejects.toMatchObject({
      code: "GRAPHQL_PAGINATION_INVALID",
      message: expect.stringContaining("cursor"),
    });
  });
});

function source(
  firstPage: ConnectionPage<Node>,
  fetchPage: ConnectionSource<Node>["fetchPage"],
): ConnectionSource<Node> {
  return {
    connection: "items",
    fetchPage,
    firstPage,
    firstPageOperation: "initial items page",
    nodeKind: "item",
    pageOperation: "items page",
  };
}

function page(
  ids: readonly string[],
  endCursor: string | null,
): ConnectionPage<Node> {
  return {
    nodes: ids.map((id) => ({ id })),
    pageInfo: { endCursor, hasNextPage: endCursor !== null },
  };
}

async function neverFetched(): Promise<ConnectionPage<Node>> {
  throw new Error("no further page should be read");
}
