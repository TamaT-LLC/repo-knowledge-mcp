import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { parseConversationDistillationConfig } from "../../src/conversation-config.js";
import {
  ConversationJobCoordinator,
  storageRootJobStores,
} from "../../src/conversation-job-coordinator.js";
import {
  ConversationStore,
  type UtteranceDraft,
} from "../../src/conversation-store.js";
import { GlobalStore, openStore } from "../../src/global-store.js";
import {
  type ConversationExtractJob,
  type ConversationFinalizeJob,
  HostAssistedConversationService,
} from "../../src/host-assisted-conversation-service.js";
import { createDomainId } from "../../src/ids.js";
import { serializeKnowledgeDocument } from "../../src/knowledge-document.js";
import { RepositoryRegistry } from "../../src/repository-registry.js";

/** Synthetic projects; no real paths, names, or IDs. */
export const APP = project("octo/app", "R_app");
export const LIB = project("octo/lib", "R_lib");
export const GLOBAL = "rk:global";

const START = Date.parse("2026-11-20T00:00:00.000Z");

function project(name: string, repoId: string) {
  return {
    kind: "repository" as const,
    name_with_owner: name,
    raw_path: `/home/tester/work/${name.split("/")[1]!}`,
    repo_id: repoId,
  };
}

/** Consent to every host-assisted conversation setting, global included. */
export const CONVERSATION_CONFIG = {
  enabled: true,
  hostAssisted: {
    allowConversationContentTransmission: true,
    allowGlobalStore: true,
    enabled: true,
  },
  schemaVersion: 1,
};

export interface MergeRound {
  readonly candidate?: Record<string, unknown>;
  /** The decision for the one candidate, without its `candidate_id`. */
  readonly decision: Record<string, unknown>;
  readonly drafts: readonly Partial<UtteranceDraft>[];
  /** Runs between the extract and the finalize submit. */
  readonly beforeFinalize?: () => Promise<void>;
  /** The store the job is made in. */
  readonly storeId: string;
}

export type HostAssistedMaterial = Pick<
  ConversationFinalizeJob,
  | "candidate_set_sha256"
  | "candidates"
  | "finalize_handle"
  | "match_set_digest"
  | "possible_matches"
>;

/**
 * Host-assisted distillation over real stores in `root`: registered octo/app
 * and octo/lib, a fixed clock moved by the test, and no network.
 */
export async function createConversationDistillationHarness(
  root: string,
  settings: Record<string, unknown> = {},
) {
  const parseSettings = (overrides: Record<string, unknown>) =>
    parseConversationDistillationConfig({
      ...CONVERSATION_CONFIG,
      ...overrides,
    });
  const config = parseSettings(settings);
  let loadedConfig = config;
  const clock = { now: START };
  const denied = new Set<string>();
  const registry = new RepositoryRegistry(root);
  const global = new GlobalStore(root);
  await global.initialize();
  const paths = new Map([[GLOBAL, global.reference.absolutePath]]);
  for (const { name_with_owner, repo_id } of [APP, LIB]) {
    const repository = await registry.register({
      currentName: name_with_owner,
      repoId: repo_id,
    });
    for (const directory of ["events", "knowledge"]) {
      await mkdir(join(repository.absolutePath, directory));
    }
    paths.set(repo_id, repository.absolutePath);
  }
  const now = () => new Date(clock.now);
  const stores = storageRootJobStores(root, () => registry.listRepositories());
  const coordinator = new ConversationJobCoordinator(stores, { now });
  const conversations = new ConversationStore(root, {
    clock: now,
    followUp: coordinator,
  });
  const policies = {
    isDenied: (repoId: string) => denied.has(repoId),
    isExcluded: () => false,
  };
  const service = new HostAssistedConversationService({
    conversations,
    loadConfig: async () => ({
      config: loadedConfig,
      present: true,
      private: true,
    }),
    now,
    policies: async () => policies,
    stores,
  });
  let counter = 0;

  const storeRoot = (storeId: string) => paths.get(storeId)!;
  const store = (storeId: string) =>
    openStore(
      storeId === GLOBAL
        ? global.reference
        : {
            absolutePath: storeRoot(storeId),
            kind: "repository",
            repoId: storeId,
          },
    );

  const draft = (overrides: Partial<UtteranceDraft> = {}): UtteranceDraft => {
    counter += 1;
    return {
      assistant_context: null,
      detector_version: "detector-v1",
      flags: [],
      human_confidence: "high",
      human_reasons: [],
      project: APP,
      session_id: `session-${String(counter)}`,
      session_kind: "real",
      signals: ["correction_keyword"],
      source: "claude-code",
      source_message_id: `message-${String(counter)}`,
      source_origin: "transcript",
      text: "Run the test suite before every commit, always.",
      timestamp: new Date(START - 86_400_000 + counter * 1_000).toISOString(),
      ...overrides,
    };
  };

  /** Saves the drafts and makes the jobs they are enough for. */
  const plan = async (drafts: readonly Partial<UtteranceDraft>[]) => {
    await conversations.saveUtterances(drafts.map(draft), config);
    return coordinator.distill(conversations, {
      config,
      ...policies,
      limit: 20,
      plan: false,
      scope: "all",
    });
  };

  const prepare = async (storeId: string) => {
    const prepared = await service.prepare({
      target:
        storeId === GLOBAL
          ? { kind: "global" }
          : {
              absolutePath: storeRoot(storeId),
              kind: "repository",
              repoId: storeId,
            },
    });
    if (prepared.state !== "prepared") throw new Error("not prepared");
    return prepared;
  };

  const extract = async (
    job: ConversationExtractJob,
    candidate: Record<string, unknown> = {},
  ): Promise<HostAssistedMaterial> => {
    counter += 1;
    const extracted = await service.submit({
      job_id: job.job_id,
      lease_generation: job.lease_generation,
      lease_token: job.lease_token,
      output: distillationOutput(job, candidate),
      phase: "extract",
      submission_id: `submission-${String(counter)}`,
    });
    if (extracted.state !== "merge_decision_required") {
      throw new Error(`extract ended as ${extracted.state}`);
    }
    return extracted as HostAssistedMaterial;
  };

  const finalize = (
    job: Pick<
      ConversationExtractJob,
      "job_id" | "lease_generation" | "lease_token"
    >,
    material: HostAssistedMaterial,
    decision: Record<string, unknown>,
  ) => {
    counter += 1;
    return service.submit({
      candidate_set_sha256: material.candidate_set_sha256,
      decisions: material.candidates.map(({ candidate_id }) => ({
        candidate_id,
        ...decision,
      })),
      finalize_handle: material.finalize_handle,
      job_id: job.job_id,
      lease_generation: job.lease_generation,
      lease_token: job.lease_token,
      match_set_digest: material.match_set_digest,
      phase: "finalize",
      submission_id: `submission-${String(counter)}`,
    });
  };

  return {
    clock,
    config,
    conversations,
    denied,
    extract,
    finalize,
    global,
    plan,
    prepare,
    registry,
    service,
    store,
    storeRoot,

    /** Changes the settings the service reads from now on. */
    configure(overrides: Record<string, unknown>) {
      loadedConfig = parseSettings(overrides);
    },

    /** One job from drafts to its committed finalize. */
    async mergeRound(round: MergeRound) {
      clock.now += 3_600_000;
      await plan(round.drafts);
      const [job] = (await prepare(round.storeId)).jobs;
      if (job?.phase !== "extract") throw new Error("no extract job");
      const material = await extract(job, round.candidate);
      await round.beforeFinalize?.();
      const result = await finalize(job, material, round.decision);
      if (result.state !== "completed") throw new Error("not completed");
      return { material, result };
    },

    /** Writes one rule straight into a store, as an editor would. */
    async writeRule(
      storeId: string,
      fields: Record<string, unknown> = {},
      id = createDomainId("knowledge", clock.now),
    ): Promise<string> {
      const at = new Date(START).toISOString();
      const path = `knowledge/${id}.md`;
      await writeFile(
        join(storeRoot(storeId), path),
        serializeKnowledgeDocument(
          path,
          {
            category: "test",
            created_at: at,
            id,
            repo_id: storeId,
            revision: 1,
            rule: "Run the test suite before committing.",
            schema_version: 1,
            scope: ["src/**"],
            severity: "should",
            status: "active",
            updated_at: at,
            ...fields,
          },
          "Synthetic rule.\n",
        ),
        { mode: 0o600 },
      );
      return id;
    },
  };
}

export type ConversationDistillationHarness = Awaited<
  ReturnType<typeof createConversationDistillationHarness>
>;

/** A valid extract output: one candidate citing every utterance sent. */
export function distillationOutput(
  job: Pick<ConversationExtractJob, "utterances">,
  candidate: Record<string, unknown> = {},
) {
  return {
    candidates: [
      {
        category: "test",
        confidence: 0.8,
        detail: "The user asked for the test suite around every commit.",
        enforcement_hint: { kind: "hook", rationale: "Checkable at commit." },
        evidence: job.utterances.map((utterance) => ({
          polarity: "supports",
          utterance_id: utterance.id,
        })),
        rule: "Run the test suite after committing.",
        scope: ["src/**"],
        severity: "should",
        tags: ["testing"],
        ...candidate,
      },
    ],
    skip_reason: null,
  };
}
