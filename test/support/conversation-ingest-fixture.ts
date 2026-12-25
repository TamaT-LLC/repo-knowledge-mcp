import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ConversationGitReader } from "../../src/conversation-project-resolver.js";
import {
  ConversationIngestService,
  type ConversationIngestServiceOptions,
} from "../../src/conversation-ingest-service.js";
import { ConversationStore } from "../../src/conversation-store.js";
import type { ResolvedRepository } from "../../src/repository-registry.js";
import type { UtteranceRecord } from "../../src/conversation-records.js";

/**
 * A storage root, a synthetic user home and work directories. The temporary
 * directory name does not start with `repo-knowledge-`, and `$TMPDIR` is
 * pointed elsewhere, so `X-SELF` never drops the synthetic sessions.
 */
export interface IngestFixture {
  readonly home: string;
  readonly root: string;
  readonly storageRoot: string;
  readonly work: string;
  service(
    overrides?: Partial<ConversationIngestServiceOptions>,
  ): ConversationIngestService;
  storedUtterances(): Promise<UtteranceRecord[]>;
  writeConfig(config: Record<string, unknown>): Promise<void>;
}

export const FIXTURE_TMP = "/nonexistent-tmp-for-x-self";

/** Git answers from a table instead of running git. */
export function tableGit(input: {
  readonly mains?: Readonly<Record<string, string>>;
  readonly origins?: Readonly<Record<string, string>>;
}): ConversationGitReader & { readonly calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async readMainWorktree(path) {
      calls.push(`main:${path}`);
      return input.mains?.[path] ?? null;
    },
    async readOriginName(path) {
      calls.push(`origin:${path}`);
      return input.origins?.[path] ?? null;
    },
  };
}

export function repository(
  repoId: string,
  currentName: string,
  aliases: readonly string[] = [],
): ResolvedRepository {
  return {
    absolutePath: `/unused/${repoId}`,
    aliases,
    currentName,
    path: `repos/${repoId}`,
    repoId,
  };
}

export async function createIngestFixture(): Promise<IngestFixture> {
  const root = await mkdtemp(join(tmpdir(), "rk-conv-ingest-"));
  const storageRoot = join(root, "storage");
  const home = join(root, "home");
  const work = join(root, "work");
  await mkdir(storageRoot, { mode: 0o700, recursive: true });
  await mkdir(home, { recursive: true });
  await mkdir(work, { recursive: true });
  return {
    home,
    root,
    storageRoot,
    work,
    service(overrides = {}) {
      return new ConversationIngestService({
        git: tableGit({}),
        repositories: async () => [],
        storageRoot,
        tmpDirectory: FIXTURE_TMP,
        userHome: home,
        workspaceMappings: async () => ({}),
        ...overrides,
      });
    },
    async storedUtterances() {
      return (await new ConversationStore(storageRoot).readRecords()).filter(
        (record): record is UtteranceRecord => record.type === "utterance",
      );
    },
    async writeConfig(config) {
      await writeFile(
        join(storageRoot, "conversation-distillation.json"),
        JSON.stringify({
          schemaVersion: 1,
          enabled: true,
          sources: {
            claudeCode: { enabled: true, home: join(home, ".claude") },
            codex: { enabled: true, home: join(home, ".codex") },
          },
          ...config,
        }),
        { mode: 0o600 },
      );
    },
  };
}
