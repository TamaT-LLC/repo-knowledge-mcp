import { join } from "node:path";

import { CanonicalJsonlError } from "../canonical-jsonl.js";
import { readRemoteKnowledge } from "../conversation-cross-store.js";
import { GlobalStore } from "../global-store.js";
import { KnowledgeStoreInvalidError } from "../knowledge-document.js";
import type { DoctorReportBuilder } from "./report-builder.js";
import { errorMessage } from "./util.js";

/**
 * Reads the personal global store as a repository's conversation merge does,
 * so what stops one with CONVERSATION_REMOTE_STORE_UNREADABLE is named here.
 * `global.store` reports a store that is absent or not a real directory.
 */
export async function inspectGlobalCanonicalState(
  report: DoctorReportBuilder,
  storageRoot: string,
): Promise<void> {
  const global = new GlobalStore(storageRoot);
  if (!(await global.exists().catch(() => false))) return;
  const root = global.reference.absolutePath;
  try {
    await readRemoteKnowledge([global.reference], () => []);
    report.add({
      id: "global.canonical",
      message:
        "Personal global store (rk:global) rules and events can be read.",
      path: root,
      status: "pass",
    });
  } catch (error) {
    report.add({
      details: { error: errorMessage(error) },
      id: "global.canonical",
      message:
        "Personal global store (rk:global) rules or events could not be read.",
      path:
        error instanceof KnowledgeStoreInvalidError ||
        error instanceof CanonicalJsonlError
          ? join(root, error.path)
          : root,
      remedy:
        "Run repo-knowledge reindex --global, which also finishes an interrupted transaction. If it fails, restore or repair the reported file and run it again.",
      status: "fail",
    });
  }
}
