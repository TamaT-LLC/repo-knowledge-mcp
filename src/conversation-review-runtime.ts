import { AdminPlaneError, AdminPlaneService } from "./admin-plane-service.js";
import type { CliReviewOperations } from "./cli-types.js";
import { conversationPolicies } from "./conversation-admin-service.js";
import {
  loadConversationDistillationConfig,
  loadConversationThresholds,
} from "./conversation-config.js";
import { storageRootJobStores } from "./conversation-job-coordinator.js";
import {
  type ConversationReviewReader,
  createConversationReviewReader,
  type ReviewDeprecationTarget,
} from "./conversation-review.js";
import { ConversationStore } from "./conversation-store.js";
import type { ConversationThresholds } from "./conversation-threshold.js";
import { GLOBAL_STORE_ID } from "./global-always-return.js";
import { GlobalStore, openStore } from "./global-store.js";
import { RepositoryRegistry } from "./repository-registry.js";
import { ReviewInboxService } from "./review-inbox-service.js";

/** The conversation side of `review` over one storage root. */
export interface ConversationReviewRuntime {
  /** Deprecates the repository side of a conflict the reviewer was shown. */
  deprecateRule(target: ReviewDeprecationTarget): Promise<void>;
  readerFor(storeId: string): ConversationReviewReader;
  thresholds(): Promise<ConversationThresholds>;
}

export function createConversationReviewRuntime(
  storageRoot: string,
): ConversationReviewRuntime {
  const repositories = () =>
    new RepositoryRegistry(storageRoot).listRepositories();
  const thresholds = () => loadConversationThresholds(storageRoot);
  const stores = storageRootJobStores(storageRoot, repositories);
  return {
    async deprecateRule(target) {
      const store = (await stores.existing()).find(
        (entry) =>
          entry.kind === "repository" && entry.repoId === target.store_id,
      );
      if (store === undefined) {
        throw new AdminPlaneError(
          "KNOWLEDGE_NOT_FOUND",
          `the store of knowledge ${target.id} is no longer registered`,
        );
      }
      await new AdminPlaneService({
        repo: target.store,
        repoId: store.repoId,
        repository: openStore(store),
      }).deprecateReviewedKnowledge(target);
    },
    readerFor: (storeId) =>
      createConversationReviewReader(storeId, {
        conversations: new ConversationStore(storageRoot),
        async isDenied() {
          const { config } = await loadConversationDistillationConfig(
            storageRoot,
            { tightenPermissions: false },
          );
          return (
            await conversationPolicies(
              storageRoot,
              await repositories(),
              config,
            )
          ).isDenied;
        },
        repositories,
        stores: () => stores.existing(),
        thresholds,
      }),
    thresholds,
  };
}

/** `review --global`; an absent global store is an empty inbox. */
export async function openGlobalReview(
  storageRoot: string,
): Promise<CliReviewOperations> {
  const global = new GlobalStore(storageRoot);
  const exists = await global.exists();
  const { deprecateRule, readerFor } =
    createConversationReviewRuntime(storageRoot);
  const admin = new AdminPlaneService({
    repo: GLOBAL_STORE_ID,
    repoId: GLOBAL_STORE_ID,
    repository: global.store,
  });
  const inbox = new ReviewInboxService({
    conversations: readerFor(GLOBAL_STORE_ID),
    details: admin,
    repo: GLOBAL_STORE_ID,
    repoId: GLOBAL_STORE_ID,
    repository: global.store,
  });
  return {
    admin,
    deprecateRule,
    reviewInbox: async (request) =>
      exists
        ? inbox.list(request)
        : {
            items: [],
            next_cursor: null,
            repo: GLOBAL_STORE_ID,
            total_count: 0,
          },
  };
}
