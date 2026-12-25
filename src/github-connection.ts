import {
  assertConnectionPageBudget,
  assertFreshConnectionCursor,
  duplicateGraphqlNode,
  nextConnectionCursor,
  type GraphqlPageInfo,
} from "./github-graphql.js";

export interface ConnectionPage<TNode> {
  readonly nodes: readonly TNode[];
  readonly pageInfo: GraphqlPageInfo;
}

export interface ConnectionSource<TNode extends { readonly id: string }> {
  /** Names the connection in cursor and page-budget errors. */
  readonly connection: string;
  readonly fetchPage: (cursor: string) => Promise<ConnectionPage<TNode>>;
  readonly firstPage: ConnectionPage<TNode>;
  readonly firstPageOperation: string;
  readonly nodeKind: string;
  readonly pageOperation: string;
}

/**
 * Reads a GraphQL connection to its end and returns every node in listing
 * order. A repeated node or cursor means the listing moved while it was read,
 * so it throws instead of returning a partial or duplicated list.
 */
export async function collectConnection<TNode extends { readonly id: string }>(
  source: ConnectionSource<TNode>,
): Promise<readonly TNode[]> {
  const nodes = new Map<string, TNode>();
  const seenCursors = new Set<string>();
  let page = source.firstPage;
  let operation = source.firstPageOperation;
  for (let pages = 1; ; ) {
    for (const node of page.nodes) {
      if (nodes.has(node.id)) {
        throw duplicateGraphqlNode(operation, `${source.nodeKind} ${node.id}`);
      }
      nodes.set(node.id, node);
    }
    const cursor = nextConnectionCursor(page.pageInfo, operation);
    if (cursor === null) return [...nodes.values()];
    assertFreshConnectionCursor(cursor, seenCursors, source.connection);
    assertConnectionPageBudget(++pages, source.connection);
    page = await source.fetchPage(cursor);
    operation = source.pageOperation;
  }
}
