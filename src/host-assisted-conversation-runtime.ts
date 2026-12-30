import { conversationPolicies } from "./conversation-admin-service.js";
import { loadConversationDistillationConfig } from "./conversation-config.js";
import { storageRootJobStores } from "./conversation-job-coordinator.js";
import { ConversationStore } from "./conversation-store.js";
import {
  HostAssistedConversationService,
  type ConversationPrepareTargetInput,
  type PrepareConversationResult,
  type SubmitConversationRequest,
  type SubmitConversationResult,
} from "./host-assisted-conversation-service.js";
import { RepositoryRegistry } from "./repository-registry.js";

export interface PrepareConversationToolInput {
  readonly limit?: number | undefined;
  readonly repo?: string | undefined;
  readonly store?: "global" | "repository" | undefined;
  readonly workspace_path?: string | undefined;
}

/** What `serve --allow-conversation-distillation` exposes. */
export interface ConversationDistillationTools {
  prepare(
    input: PrepareConversationToolInput,
  ): Promise<PrepareConversationResult>;
  submit(input: SubmitConversationRequest): Promise<SubmitConversationResult>;
}

/**
 * The production tools over one storage root. One service per server, so
 * finalize handles issued by prepare or extract stay valid until submit.
 */
export function createConversationDistillationTools(
  storageRoot: string,
  resolveRepository: (input: {
    readonly repo?: string;
    readonly workspacePath?: string;
  }) => Promise<{ readonly absolutePath: string; readonly repoId: string }>,
): ConversationDistillationTools {
  const repositories = () =>
    new RepositoryRegistry(storageRoot).listRepositories();
  const loadConfig = () => loadConversationDistillationConfig(storageRoot);
  const service = new HostAssistedConversationService({
    conversations: new ConversationStore(storageRoot),
    loadConfig,
    policies: async () =>
      conversationPolicies(
        storageRoot,
        await repositories(),
        (await loadConfig()).config,
      ),
    stores: storageRootJobStores(storageRoot, repositories),
  });
  return {
    async prepare(input) {
      // Resolved only after the settings check, so a server without the
      // settings answers disabled instead of a repository error.
      const target: ConversationPrepareTargetInput =
        input.store === "global"
          ? { kind: "global" }
          : {
              kind: "repository",
              resolve: async () => {
                const repository = await resolveRepository({
                  ...(input.repo === undefined ? {} : { repo: input.repo }),
                  ...(input.workspace_path === undefined
                    ? {}
                    : { workspacePath: input.workspace_path }),
                });
                return {
                  absolutePath: repository.absolutePath,
                  kind: "repository",
                  repoId: repository.repoId,
                };
              },
            };
      return service.prepare({
        ...(input.limit === undefined ? {} : { limit: input.limit }),
        target,
      });
    },
    submit: (input) => service.submit(input),
  };
}
