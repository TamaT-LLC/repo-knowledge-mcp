import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ConversationStore } from "../src/conversation-store.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { force: true, recursive: true })),
  );
});

describe("matching stored records", () => {
  it("does not read the key to match a repository name", async () => {
    const store = await createStore();
    const readKey = vi.spyOn(store, "readKey");

    await store.findMatchingIds({ excludeProjects: ["octo/hidden"] });
    expect(readKey).not.toHaveBeenCalled();
    await store.findMatchingIds({ excludeProjects: ["/work"] });
    expect(readKey).toHaveBeenCalled();
  });

  it("reports a key that stopped being readable", async () => {
    const store = await createStore();
    const key = await store.readKey();
    const denied = Object.assign(new Error("denied"), { code: "EACCES" });
    vi.spyOn(store, "readKey")
      .mockResolvedValueOnce(key)
      .mockRejectedValueOnce(denied);

    await expect(
      store.findMatchingIds({ excludeProjects: ["/work"] }),
    ).rejects.toBe(denied);
  });
});

async function createStore(): Promise<ConversationStore> {
  const root = await mkdtemp(join(tmpdir(), "rkm-conversation-key-"));
  roots.push(root);
  const store = new ConversationStore(root);
  await store.withIngestLock(async (session) => session.key());
  return store;
}
