import { setTimeout as delay } from "node:timers/promises";

import { compareCodeUnits } from "./canonical.js";
import type { UtteranceRecord } from "./conversation-records.js";
import { GLOBAL_STORE_ID } from "./global-always-return.js";
import type { StoreReference } from "./global-store.js";
import type { ExhaustiveKnowledgeSearchRequest } from "./knowledge-search.js";
import {
  type CanonicalKnowledgeSearchView,
  searchCanonicalStateReadOnly,
} from "./sqlite-projection.js";

/** A global job is compared with at most this many repository stores. */
export const MAX_REMOTE_STORES = 5;

const READ_ATTEMPTS = 3;
const READ_RETRY_DELAY_MS = 50;

/** The rules of another store, as a merge of this store's job reads them. */
export interface RemoteKnowledgeView {
  readonly storeId: string;
  readonly view: CanonicalKnowledgeSearchView;
}

/**
 * The stores whose rules a job's candidates are also compared with (design:
 * ストアをまたぐ矛盾): the global store for a repository job; for a global
 * job, the repositories of its members, most members first. `members` are the
 * ones a policy allows sending, so a denied or unregistered repository's
 * rules are not read either, and a repository job left without any is
 * compared with nothing.
 */
export function selectRemoteStores(
  storeId: string,
  members: Iterable<UtteranceRecord>,
  stores: readonly StoreReference[],
): StoreReference[] {
  const allowed = [...members];
  if (storeId !== GLOBAL_STORE_ID) {
    return allowed.length === 0
      ? []
      : stores.filter((store) => store.kind === "global");
  }
  const counts = new Map<string, number>();
  for (const { project } of allowed) {
    if (project.kind !== "repository") continue;
    counts.set(project.repo_id!, (counts.get(project.repo_id!) ?? 0) + 1);
  }
  return stores
    .filter((store) => store.kind === "repository" && counts.has(store.repoId))
    .sort(
      (left, right) =>
        counts.get(right.repoId)! - counts.get(left.repoId)! ||
        compareCodeUnits(left.repoId, right.repoId),
    )
    .slice(0, MAX_REMOTE_STORES);
}

/**
 * Reads the stores without their writer locks (design: 同時実行). A read that
 * meets a writer halfway through an append is repeated; a store that stays
 * unreadable fails.
 */
export async function readRemoteKnowledge(
  stores: readonly StoreReference[],
  requestsFor: (storeId: string) => readonly ExhaustiveKnowledgeSearchRequest[],
): Promise<RemoteKnowledgeView[]> {
  const views: RemoteKnowledgeView[] = [];
  for (const store of stores) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        views.push({
          storeId: store.repoId,
          view: await searchCanonicalStateReadOnly(
            store.absolutePath,
            requestsFor(store.repoId),
          ),
        });
        break;
      } catch (error) {
        if (attempt === READ_ATTEMPTS) throw error;
        await delay(READ_RETRY_DELAY_MS);
      }
    }
  }
  return views;
}
