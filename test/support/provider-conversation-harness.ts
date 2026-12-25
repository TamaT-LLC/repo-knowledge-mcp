import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  type ConversationAdminOperations,
  ConversationAdminService,
} from "../../src/conversation-admin-service.js";
import {
  CONVERSATION_CONFIG_FILE_NAME,
  parseConversationDistillationConfig,
} from "../../src/conversation-config.js";
import { CONVERSATION_PROMPT_INSTRUCTIONS } from "../../src/conversation-distillation-prompt.js";
import {
  CONVERSATION_LABEL_COMPARISON_SYSTEM_PROMPT,
  CONVERSATION_LABELING_SYSTEM_PROMPT,
} from "../../src/conversation-grouping-prompt.js";
import type { GroupingRecord } from "../../src/conversation-grouping-state.js";
import { CONVERSATION_MERGE_SYSTEM_PROMPT } from "../../src/conversation-merge-classifier.js";
import {
  ConversationStore,
  type ConversationStoreOptions,
  type UtteranceDraft,
} from "../../src/conversation-store.js";
import { storageRootJobStores } from "../../src/conversation-job-coordinator.js";
import { openStore } from "../../src/global-store.js";
import type { StructuredCompletionRequest } from "../../src/llm-provider.js";
import { RepositoryRegistry } from "../../src/repository-registry.js";

export const START = Date.parse("2026-11-20T00:00:00.000Z");
export const DAY = 86_400_000;

function repository(name: string) {
  return {
    kind: "repository" as const,
    name_with_owner: `octo/${name}`,
    raw_path: `/home/tester/work/${name}`,
    repo_id: `R_${name}`,
  };
}
export const APP = repository("app");
export const LIB = repository("lib");
export const SECRET = repository("secret");
export const SCRATCH = {
  kind: "no_repository" as const,
  name_with_owner: null,
  raw_path: "/home/tester/scratch",
  repo_id: null,
};
export const UNREGISTERED = {
  kind: "unregistered" as const,
  name_with_owner: "octo/elsewhere",
  raw_path: "/home/tester/work/elsewhere",
  repo_id: null,
};
export const UNRESOLVED = {
  kind: "unresolved" as const,
  name_with_owner: null,
  raw_path: null,
  repo_id: null,
};

export type RequestKind = "compare" | "extract" | "label" | "merge";

/** One request the provider received. */
export interface SentRequest {
  readonly body: {
    readonly candidates: readonly { readonly candidate_id: string }[];
    readonly clusters: readonly {
      readonly id: string;
      readonly utterance: string;
    }[];
    readonly existing_labels: readonly string[];
    readonly new_labels: readonly LabelEntry[];
    readonly other_labels: readonly LabelEntry[];
    readonly utterances: readonly {
      readonly context?: string;
      readonly id: string;
      readonly text: string;
    }[];
  };
  readonly kind: RequestKind;
  readonly mode: string;
  readonly request: StructuredCompletionRequest;
}

/** Texts with next to no character in common, so none share a cluster. */
export function unlikeText(index: number): string {
  const hex = createHash("sha256").update(String(index)).digest("hex");
  const letters = [...hex.slice(0, 48)].map(
    (digit) => "bcdfghjklmnpqrst"[Number.parseInt(digit, 16)]!,
  );
  // Words, so masking does not take the text for a secret.
  return letters.join("").replace(/(.{4})(?!$)/gu, "$1 ");
}

interface LabelEntry {
  readonly id: string;
  readonly label: string;
}

const KINDS = new Map<string, RequestKind>([
  [CONVERSATION_PROMPT_INSTRUCTIONS, "extract"],
  [CONVERSATION_MERGE_SYSTEM_PROMPT, "merge"],
  [CONVERSATION_LABELING_SYSTEM_PROMPT, "label"],
  [CONVERSATION_LABEL_COMPARISON_SYSTEM_PROMPT, "compare"],
]);

export function candidate(ids: readonly string[], overrides = {}) {
  return {
    category: "test",
    confidence: 0.8,
    detail: "The user asked for the suite before every commit.",
    enforcement_hint: { kind: "hook", rationale: "Checkable before commit." },
    evidence: ids.map((utterance_id) => ({
      polarity: "supports",
      utterance_id,
    })),
    rule: "Run the test suite before committing.",
    scope: [],
    severity: "should",
    tags: ["testing"],
    ...overrides,
  };
}

/**
 * A storage root with registered repositories and a provider that never
 * leaves the process: it records every request and answers from `answers`.
 */
export class ProviderConversationHarness {
  now = START;
  readonly sent: SentRequest[] = [];
  /** The label of an utterance, or `null` to leave its cluster out. */
  label: (utterance: string) => string | null = (utterance) => utterance;
  /** Whether two labels state the same preference. */
  same: (left: string, right: string) => boolean = () => false;
  /** Runs before each answer; may throw or return the answer's text. */
  intercept: (
    request: SentRequest,
  ) => Promise<string | undefined> | string | undefined = () => undefined;
  readonly #answers: Record<RequestKind, (request: SentRequest) => unknown> = {
    compare: ({ body }) => ({
      same_pairs: body.new_labels.flatMap((left, index) =>
        [...body.new_labels.slice(index + 1), ...body.other_labels]
          .filter((right) => this.same(left.label, right.label))
          .map((right) => ({ left_id: left.id, right_id: right.id })),
      ),
    }),
    extract: ({ body }) => ({
      candidates: [candidate(body.utterances.map(({ id }) => id))],
      skip_reason: null,
    }),
    label: ({ body }) => ({
      labels: body.clusters.flatMap(({ id, utterance }) => {
        const label = this.label(utterance);
        return label === null ? [] : [{ cluster_id: id, label }];
      }),
    }),
    merge: ({ body }) => ({
      decisions: body.candidates.map(({ candidate_id }) => ({
        candidate_id,
        relation: "different",
        severity_change: null,
        target_id: null,
      })),
    }),
  };
  #counter = 0;

  constructor(readonly root: string) {}

  /** Registers the repositories and writes settings that allow sending. */
  async start(): Promise<this> {
    const registry = new RepositoryRegistry(this.root);
    for (const project of [APP, LIB, SECRET]) {
      const { absolutePath } = await registry.register({
        currentName: project.name_with_owner,
        repoId: project.repo_id,
      });
      await mkdir(join(absolutePath, "events"), { recursive: true });
      await mkdir(join(absolutePath, "knowledge"), { recursive: true });
    }
    await this.configure();
    await this.configureConversations();
    return this;
  }

  /** Writes config.json. */
  async configure(config: Record<string, unknown> = {}): Promise<void> {
    await writeFile(
      join(this.root, "config.json"),
      JSON.stringify({ llm: { mode: "anthropic" }, ...config }),
      { mode: 0o600 },
    );
  }

  /** Writes conversation-distillation.json with the consent for Anthropic. */
  async configureConversations(
    config: Record<string, unknown> = {},
  ): Promise<void> {
    await writeFile(
      join(this.root, CONVERSATION_CONFIG_FILE_NAME),
      JSON.stringify(conversationConfig(config)),
      { mode: 0o600 },
    );
  }

  conversations(options: ConversationStoreOptions = {}): ConversationStore {
    return new ConversationStore(this.root, {
      clock: () => new Date(this.now),
      ...options,
    });
  }

  admin(options: ConversationStoreOptions = {}): ConversationAdminOperations {
    return new ConversationAdminService(this.root, {
      clock: () => new Date(this.now),
      createProviderAdapter: (config) => ({
        completeStructured: async (request) => {
          const kind = KINDS.get(request.system)!;
          const sent: SentRequest = {
            body: JSON.parse(request.input.split("\n").at(-2)!) as never,
            kind,
            mode: config.llm.mode,
            request,
          };
          this.sent.push(sent);
          const outputText =
            (await this.intercept(sent)) ??
            JSON.stringify(this.#answers[kind](sent));
          return {
            model: request.model ?? "fake-model",
            outputText,
            provider: config.llm.mode,
          };
        },
        provider: config.llm.mode,
      }),
      repositories: () => new RepositoryRegistry(this.root).listRepositories(),
      ...options,
    });
  }

  /** One `distill-conversations` and its provider report. */
  async distill(
    command: Partial<
      Parameters<ConversationAdminOperations["distill"]>[0]
    > = {},
    options: ConversationStoreOptions = {},
  ) {
    const report = await this.admin(options).distill({
      limit: 20,
      plan: false,
      scope: "all",
      ...command,
    });
    if (report.state !== "completed" || report.provider === null) {
      throw new Error("expected a provider report");
    }
    return { ...report, provider: report.provider };
  }

  requests(kind: RequestKind): SentRequest["body"][] {
    return this.sent
      .filter((request) => request.kind === kind)
      .map((request) => request.body);
  }

  draft(text: string, overrides: Partial<UtteranceDraft> = {}): UtteranceDraft {
    this.#counter += 1;
    const id = String(this.#counter);
    return {
      assistant_context: null,
      detector_version: "detector-v1",
      flags: [],
      human_confidence: "high",
      human_reasons: [],
      project: APP,
      session_id: `session-${id}`,
      session_kind: "real",
      signals: ["correction_keyword"],
      source: "claude-code",
      source_message_id: `message-${id}`,
      source_origin: "transcript",
      text,
      timestamp: new Date(this.now - DAY + this.#counter * 1_000).toISOString(),
      ...overrides,
    };
  }

  /** Stores utterances and returns their IDs by text. */
  async save(...drafts: UtteranceDraft[]): Promise<Map<string, string>> {
    await this.conversations().saveUtterances(
      drafts,
      parseConversationDistillationConfig(conversationConfig()),
    );
    const ids = new Map<string, string>();
    for (const record of await this.conversations().readRecords()) {
      if (record.type === "utterance")
        ids.set(record.text, record.utterance_id);
    }
    return ids;
  }

  async groupingRecords(): Promise<GroupingRecord[]> {
    try {
      return (await this.groupingFile())
        .trim()
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as GroupingRecord);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  groupingFile(): Promise<string> {
    return readFile(
      join(this.root, "conversations", "grouping-runs.jsonl"),
      "utf8",
    );
  }

  /** The records of a store, by repo ID or `rk:global`. */
  async domain(storeId: string) {
    const stores = await storageRootJobStores(this.root, () =>
      new RepositoryRegistry(this.root).listRepositories(),
    ).existing();
    const store = stores.find(({ repoId }) => repoId === storeId)!;
    return (await openStore(store).readSnapshot()).domain;
  }
}

function conversationConfig(overrides: Record<string, unknown> = {}) {
  return {
    enabled: true,
    provider: {
      allowConversationContentTransmission: true,
      consentedMode: "anthropic",
    },
    schemaVersion: 1,
    ...overrides,
  };
}
