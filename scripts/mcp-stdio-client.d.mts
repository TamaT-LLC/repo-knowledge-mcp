import type { Client } from "@modelcontextprotocol/client";

export interface McpServerProcess {
  readonly args?: readonly string[];
  readonly command: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

export declare function withMcpServer<T>(
  server: McpServerProcess,
  body: (client: Client) => Promise<T>,
): Promise<{ readonly stderr: string; readonly value: T }>;
