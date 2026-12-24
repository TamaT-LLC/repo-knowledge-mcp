import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CanonicalTransactionStore,
  KnowledgeReadService,
  createDomainId,
  serializeKnowledgeDocument,
  type KnowledgeStatus,
} from "../src/experimental.js";
import { GLOBAL_STORE_ID } from "../src/global-always-return.js";
import { GlobalStore } from "../src/global-store.js";

const NOW = "2026-08-06T00:00:00.000Z";
const MCP = { actor: "mcp", caller_repo_id: "R_repo" } as const;
const CLI = { actor: "cli" } as const;
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { force: true, recursive: true })),
  );
});

describe("always-return settings", () => {
  it("apply while their rule is active, and only to it", async () => {
    const { global } = await createGlobalStore();
    const kept = await writeRule(global, "Kept rule");
    const retired = await writeRule(global, "Retired rule");
    const cleared = await writeRule(global, "Cleared rule");
    const enabledIds = async () => [
      ...(await global.readRules())!.settings.keys(),
    ];
    for (const id of [kept, retired, cleared]) {
      await global.setAlwaysReturn(id, true, CLI);
    }
    expect((await enabledIds()).sort()).toEqual(
      [kept, retired, cleared].sort(),
    );

    await global.setAlwaysReturn(cleared, false, CLI);
    await writeRule(global, "Retired rule", { id: retired, status: "stale" });

    expect(await enabledIds()).toEqual([kept]);
  });

  it("refuses a rule that the global store does not hold", async () => {
    const { global } = await createGlobalStore();
    await writeRule(global, "Another rule");

    await expect(
      global.setAlwaysReturn(createDomainId("knowledge"), true, MCP),
    ).resolves.toMatchObject({ reason: "not_global", state: "rejected" });
  });
});

describe("getKnowledge with a global store", () => {
  it("falls back to it only for an ID that the repository does not hold", async () => {
    const { global, service, writeLocal } = await createGlobalStore();
    const globalId = await writeRule(global, "Global rule");
    const sharedId = await writeRule(global, "Shared rule, globally");
    await writeLocal("Shared rule, locally", { id: sharedId });
    await writeLocal("Another local rule");

    const ruleOf = async (id: string) =>
      (await service.getKnowledge({ id })).knowledge.frontmatter.rule;
    expect(await ruleOf(globalId)).toBe("Global rule");
    expect(await ruleOf(sharedId)).toBe("Shared rule, locally");
  });

  it("keeps the repository's answer when neither store holds the ID", async () => {
    const { service, writeLocal } = await createGlobalStore();
    await writeLocal("Local rule");

    await expect(
      service.getKnowledge({ id: createDomainId("knowledge") }),
    ).rejects.toMatchObject({ code: "KNOWLEDGE_NOT_FOUND" });
  });

  it("keeps the repository's answer when the global store cannot be checked", async () => {
    const { global, service } = await createGlobalStore();
    vi.spyOn(global, "exists").mockRejectedValue(new Error("unreadable"));

    await expect(
      service.getKnowledge({ id: await writeRule(global, "Global rule") }),
    ).rejects.toMatchObject({ code: "KNOWLEDGE_NOT_FOUND" });
  });

  it("shows only the rule of knowledge that came from conversations", async () => {
    const { global, service } = await createGlobalStore();
    const id = await writeRule(global, "Said in a session", {
      detail: "What the user said, word for word",
      origin: { source: "conversation" },
    });

    const result = await service.getKnowledge({ id });

    expect(result).toMatchObject({
      evidence: [],
      knowledge: {
        code_example: null,
        detail: "Said in a session",
        frontmatter: { id, rule: "Said in a session" },
        sources: [],
      },
      next_cursor: null,
    });
    expect(result).toHaveProperty("conversation_summary");
    expect(JSON.stringify(result)).not.toContain("word for word");
  });
});

interface RuleOptions {
  readonly detail?: string;
  readonly id?: string;
  readonly origin?: Readonly<Record<string, unknown>>;
  readonly status?: KnowledgeStatus;
}

async function createGlobalStore() {
  const root = await mkdtemp(join(tmpdir(), "rkm-global-settings-"));
  roots.push(root);
  const global = new GlobalStore(root);
  await global.initialize();
  const local = join(root, "local");
  await mkdir(join(local, "knowledge"), { recursive: true });
  const repository = new CanonicalTransactionStore(local);
  return {
    global,
    service: new KnowledgeReadService({
      globalStore: global,
      repo: "owner/repository",
      repoId: "R_repo",
      repository,
    }),
    writeLocal: (rule: string, options: RuleOptions = {}) =>
      writeKnowledge(local, "R_repo", rule, options),
  };
}

function writeRule(
  global: GlobalStore,
  rule: string,
  options: RuleOptions = {},
): Promise<string> {
  return writeKnowledge(
    global.reference.absolutePath,
    GLOBAL_STORE_ID,
    rule,
    options,
  );
}

async function writeKnowledge(
  store: string,
  repoId: string,
  rule: string,
  options: RuleOptions,
): Promise<string> {
  const id = options.id ?? createDomainId("knowledge");
  const path = `knowledge/${id}.md`;
  await writeFile(
    join(store, path),
    serializeKnowledgeDocument(
      path,
      {
        category: "test",
        created_at: NOW,
        id,
        ...(options.origin === undefined ? {} : { origin: options.origin }),
        repo_id: repoId,
        revision: 1,
        rule,
        schema_version: 1,
        scope: [],
        severity: "should",
        status: options.status ?? "active",
        updated_at: NOW,
      },
      options.detail ?? `${rule} detail`,
    ),
  );
  return id;
}
