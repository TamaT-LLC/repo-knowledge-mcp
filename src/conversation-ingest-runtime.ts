import { join } from "node:path";

import { DEFAULT_CONFIG_FILE_NAME, loadRepoKnowledgeConfig } from "./config.js";
import { ConversationIngestService } from "./conversation-ingest-service.js";
import { RepositoryRegistry } from "./repository-registry.js";

/**
 * The production ingest service. It reads `config.json` and the registry
 * only when an enabled conversation config makes a run go ahead, so a
 * storage root without `conversation-distillation.json` is never touched.
 */
export function createDefaultConversationIngestService(
  storageRoot: string,
): ConversationIngestService {
  // Nothing is validated or read until a run needs it, so building this
  // for every CLI invocation costs nothing.
  return new ConversationIngestService({
    repositories: () => new RepositoryRegistry(storageRoot).listRepositories(),
    storageRoot,
    workspaceMappings: async () => {
      try {
        return (
          await loadRepoKnowledgeConfig(
            join(storageRoot, DEFAULT_CONFIG_FILE_NAME),
          )
        ).workspaceMappings;
      } catch (error) {
        if (isMissingFile(error)) return {};
        throw error;
      }
    },
  });
}

function isMissingFile(error: unknown): boolean {
  const cause = (error as { cause?: { code?: unknown } }).cause;
  return cause?.code === "ENOENT";
}
