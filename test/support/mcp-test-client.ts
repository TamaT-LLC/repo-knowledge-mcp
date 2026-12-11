import { Client } from "@modelcontextprotocol/client";
import type { InMemoryTransport } from "@modelcontextprotocol/server";

/** The two protocol generations the server answers from one factory. */
export type McpEra = "legacy" | "modern";

export const MODERN_PROTOCOL_VERSION = "2026-07-28";

/**
 * Connects an SDK `Client` pinned to one protocol era: `legacy` runs the
 * 2025 `initialize` handshake, and `modern` requires `server/discover` to
 * offer 2026-07-28 and sends the per-request `_meta` envelope. Neither falls
 * back to the other, so a test fails when the server stops serving its era.
 */
export async function connectClient(
  transport: InMemoryTransport,
  era: McpEra,
): Promise<Client> {
  const client = new Client(
    { name: "repo-knowledge-test", version: "1.0.0" },
    {
      versionNegotiation: {
        mode: era === "legacy" ? "legacy" : { pin: MODERN_PROTOCOL_VERSION },
      },
    },
  );
  await client.connect(transport);
  return client;
}

export interface ListedTool {
  readonly annotations: Record<string, unknown>;
  readonly inputSchema: Record<string, unknown>;
  readonly name: string;
  readonly outputSchema: Record<string, unknown>;
}

export async function listTools(client: Client): Promise<ListedTool[]> {
  const { tools } = await client.listTools();
  return tools.map((tool) => asRecord(tool) as unknown as ListedTool);
}

export async function callTool(
  client: Client,
  name: string,
  toolArguments: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return asRecord(await client.callTool({ arguments: toolArguments, name }));
}

export function toolStructuredContent(
  result: Record<string, unknown>,
): unknown {
  return result.structuredContent;
}

export function toolText(result: Record<string, unknown>): string {
  const content = result.content;
  if (!Array.isArray(content)) throw new TypeError("tool returned no content");
  const first = asRecord(content[0]);
  if (typeof first.text !== "string") {
    throw new TypeError("tool returned no text content");
  }
  return first.text;
}

export function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("expected an object");
  }
  return value as Record<string, unknown>;
}
