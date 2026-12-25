import { z } from "zod";

import { compareCodeUnits } from "./canonical.js";
import { clusterResolver } from "./conversation-clustering.js";
import { readRemoteKnowledge } from "./conversation-cross-store.js";
import {
  type ConversationEvidence,
  type ConversationCrossStoreRelation,
  conversationEvidenceCounts,
  countedConversationEvidence,
} from "./conversation-evidence.js";
import {
  EnforcementHintSchema,
  enforcementHint,
  isConversationKnowledge,
  isLiveKnowledge,
  openConflicts,
} from "./conversation-knowledge-summary.js";
import {
  ConversationSourceSchema,
  type UtteranceRecord,
} from "./conversation-records.js";
import type { ConversationStore } from "./conversation-store.js";
import type { ConversationThresholds } from "./conversation-threshold.js";
import { resolveUtteranceId } from "./conversation-finalize-plan.js";
import type { ProjectedKnowledge } from "./domain-projection.js";
import {
  EvidenceIdSchema,
  IsoDateTimeSchema,
  KnowledgeIdSchema,
  KnowledgeStatusSchema,
  NonEmptyStringSchema,
  RepositoryIdSchema,
  SeveritySchema,
} from "./domain-schemas.js";
import { GLOBAL_STORE_ID } from "./global-always-return.js";
import type { StoreReference } from "./global-store.js";
import type { CanonicalProjectionSnapshot } from "./sqlite-projection.js";

/** Rejected tool uses in the evidence from which a hook is recommended. */
const HOOK_REJECT_COUNT = 2;
/** Newest evidence shown for a rule displayed beside the reviewed one. */
const RELATED_RULE_EVIDENCE_LIMIT = 3;

const CountSchema = z.number().int().nonnegative();
const TierCountsSchema = z.strictObject({
  projects: CountSchema,
  sessions: CountSchema,
});
const PeriodSchema = z.strictObject({
  from: IsoDateTimeSchema,
  to: IsoDateTimeSchema,
});

const ConversationExcerptSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("available"),
    /** The assistant message before the utterance, when it was kept. */
    context: z.string().nullable(),
    /** `owner/name`, or null outside a repository. */
    project: z.string().nullable(),
    text: z.string(),
  }),
  /** The evidence was withdrawn: the user removed the utterance. */
  z.strictObject({ state: z.literal("deleted") }),
  /** The evidence still counts, but `retentionDays` removed the utterance. */
  z.strictObject({ state: z.literal("expired") }),
  /** The conversation data area cannot be read now. */
  z.strictObject({
    code: NonEmptyStringSchema,
    state: z.literal("unreadable"),
  }),
]);

const ConversationReviewEvidenceSchema = z.strictObject({
  evidence_id: EvidenceIdSchema,
  excerpt: ConversationExcerptSchema,
  human_tier: z.enum(["human", "sdk_allowlisted"]),
  observed_at: IsoDateTimeSchema,
  polarity: z.enum(["supports", "contradicts"]),
  signals: z.array(NonEmptyStringSchema),
  source: ConversationSourceSchema,
});

const RelatedRuleSchema = z.strictObject({
  id: KnowledgeIdSchema,
  rule: NonEmptyStringSchema,
  severity: SeveritySchema,
  status: KnowledgeStatusSchema,
  /** `owner/name`, or `rk:global`. */
  store: NonEmptyStringSchema,
});

/** A rule shown beside the reviewed one, with what supports it. */
const ComparedRuleSchema = RelatedRuleSchema.extend({
  /** The newest conversation evidence. */
  evidence: z.array(ConversationReviewEvidenceSchema),
  evidence_count: CountSchema,
  /** Of its active supporting evidence, pull-request reviews included. */
  period: PeriodSchema.nullable(),
});

/** The exact generation of the repository rule a reviewer may deprecate. */
const ReviewDeprecationTargetSchema = z.strictObject({
  etag: NonEmptyStringSchema,
  id: KnowledgeIdSchema,
  revision: z.number().int().positive(),
  rule: NonEmptyStringSchema,
  store: NonEmptyStringSchema,
  store_id: RepositoryIdSchema,
});
export type ReviewDeprecationTarget = z.infer<
  typeof ReviewDeprecationTargetSchema
>;

const CrossStoreRuleSchema = z.discriminatedUnion("state", [
  z.strictObject({ rule: ComparedRuleSchema, state: z.literal("found") }),
  z.strictObject({
    id: KnowledgeIdSchema,
    /** `missing`: no such store or rule; `unreadable`: the store read failed. */
    state: z.enum(["missing", "unreadable"]),
    store: NonEmptyStringSchema,
  }),
]);

const CrossStoreRelationReviewSchema = z.strictObject({
  /**
   * The repository rule to deprecate, when the global rule is the newer side
   * of the conflict and the repository rule is still in use. Null on a
   * proposal that replaces the text the conflict is about.
   */
  deprecation: ReviewDeprecationTargetSchema.nullable(),
  kind: z.enum(["conflict", "link"]),
  /** The newer side of a conflict; null for a link. */
  newer: z.enum(["other", "this"]).nullable(),
  other: CrossStoreRuleSchema,
  relation_id: NonEmptyStringSchema,
});

/** What a review shows of an item's conversations. CLI `review` only. */
export const ConversationReviewSchema = z.strictObject({
  by_human_tier: z.strictObject({
    human: TierCountsSchema,
    sdk_allowlisted: TierCountsSchema,
  }),
  /**
   * Which text `conflicts` and `cross_store` are about. A proposal that
   * replaces the text was not compared with those rules: only the rule as it
   * is was.
   */
  compared_text: z.enum(["current_rule", "item"]),
  conflicts: z.array(
    z.strictObject({
      newer: z.enum(["other", "this"]),
      other: ComparedRuleSchema,
    }),
  ),
  cross_store: z.array(CrossStoreRelationReviewSchema),
  /** The rule as it is, for a revision proposal. */
  current_rule: ComparedRuleSchema.nullable(),
  enforcement_hint: EnforcementHintSchema.nullable(),
  evidence: z.array(ConversationReviewEvidenceSchema),
  /** Every active supporting utterance came through `sdkAllowlist`. */
  no_human_evidence: z.boolean(),
  period: PeriodSchema.nullable(),
  project_count: CountSchema,
  recommended_enforcement: z.literal("hook").nullable(),
  /** Live rules that earlier jobs of the same cluster made. */
  same_cluster: z.array(RelatedRuleSchema),
  session_count: CountSchema,
  /**
   * False when the other stores could not be listed, or not named: what they
   * recorded may be missing, and `unreadable_stores` may not name them all.
   */
  stores_listed: z.boolean(),
  /**
   * Repositories whose conflicts with global rules are not recorded, because
   * `repoPolicies` refuses to send their rules. Null when the settings that
   * say so cannot be read.
   */
  unrecorded_conflicts: z.array(NonEmptyStringSchema).nullable(),
  /** Stores that could not be read: what they recorded is not shown. */
  unreadable_stores: z.array(NonEmptyStringSchema),
});
export type ConversationReview = z.infer<typeof ConversationReviewSchema>;

/** The inbox item to describe, as the projection holds it. */
export interface ConversationReviewSubject {
  readonly knowledge: ProjectedKnowledge;
  /** Null when the item is the rule itself. */
  readonly proposalId: string | null;
  /** True for a proposal that changes what the rule says. */
  readonly replacesText: boolean;
}

/** Describes the items of one inbox page; each source is read at most once. */
export interface ConversationReviewPage {
  /** Undefined when no conversation has to do with the item. */
  describe(
    subject: ConversationReviewSubject,
  ): Promise<ConversationReview | undefined>;
}

export interface ConversationReviewReader {
  open(snapshot: CanonicalProjectionSnapshot): ConversationReviewPage;
  thresholds(): Promise<ConversationThresholds>;
}

export interface ConversationReviewSources {
  readonly conversations: Pick<ConversationStore, "readOnlyPlanningArea">;
  /** True when `repoPolicies` refuses transmission for the repository. */
  isDenied(): Promise<(repoId: string) => boolean>;
  /** The registered repositories; `currentName` names their store. */
  repositories(): Promise<
    readonly { readonly currentName: string; readonly repoId: string }[]
  >;
  /** Every store that exists, global included when it does. */
  stores(): Promise<readonly StoreReference[]>;
  thresholds(): Promise<ConversationThresholds>;
}

interface StoreView {
  readonly name: string;
  readonly snapshot: CanonicalProjectionSnapshot;
  readonly storeId: string;
}

interface OtherStores {
  readonly listed: boolean;
  readonly unreadable: ReadonlySet<string>;
  readonly views: ReadonlyMap<string, StoreView>;
}

interface UtteranceLookup {
  /** The cluster a merge left of a job's cluster. */
  cluster(clusterId: string): string;
  excerpt(utteranceId: string): z.infer<typeof ConversationExcerptSchema>;
  /** The copy kept of an utterance; the ID itself when that is unknown. */
  kept(utteranceId: string): string;
}

/**
 * Reads what the review inbox shows of conversations: excerpts from the data
 * area, and the rules of other stores without their writer locks. Nothing
 * is written.
 */
export function createConversationReviewReader(
  storeId: string,
  sources: ConversationReviewSources,
): ConversationReviewReader {
  return {
    open: (snapshot) => new ReviewPage(storeId, snapshot, sources),
    thresholds: () => sources.thresholds(),
  };
}

class ReviewPage implements ConversationReviewPage {
  readonly #sources: ConversationReviewSources;
  readonly #storeId: string;
  readonly #snapshot: CanonicalProjectionSnapshot;
  #isDenied: Promise<((repoId: string) => boolean) | null> | undefined;
  #names: Promise<ReadonlyMap<string, string>> | undefined;
  #others: Promise<OtherStores> | undefined;
  #utterances: Promise<UtteranceLookup> | undefined;

  constructor(
    storeId: string,
    snapshot: CanonicalProjectionSnapshot,
    sources: ConversationReviewSources,
  ) {
    this.#storeId = storeId;
    this.#snapshot = snapshot;
    this.#sources = sources;
  }

  async describe(
    subject: ConversationReviewSubject,
  ): Promise<ConversationReview | undefined> {
    const { knowledge, proposalId, replacesText } = subject;
    const evidence = await this.#evidenceOf(subject);
    const conflicts = openConflicts(this.#snapshot, knowledge.id);
    const crossStore = await this.#crossStoreRelations(subject);
    const document = this.#snapshot.knowledge.find(
      (entry) => entry.frontmatter.id === knowledge.id,
    )!;
    const fromConversation =
      proposalId === null && isConversationKnowledge(document.frontmatter);
    if (
      !fromConversation &&
      evidence.length === 0 &&
      conflicts.length === 0 &&
      crossStore.length === 0
    ) {
      return undefined;
    }

    const self = await this.#self();
    const names = await this.#storeNames();
    const others = await this.#readOthers();
    const counted = [...countedConversationEvidence(evidence).values()].flat();
    const [counts] = conversationEvidenceCounts(evidence);
    return ConversationReviewSchema.parse({
      by_human_tier: counts?.by_human_tier ?? {
        human: { projects: 0, sessions: 0 },
        sdk_allowlisted: { projects: 0, sessions: 0 },
      },
      compared_text: replacesText ? "current_rule" : "item",
      conflicts: await Promise.all(
        conflicts.map(async (conflict) => {
          const otherId = conflict.knowledge_ids.find(
            (id) => id !== knowledge.id,
          )!;
          return {
            newer:
              conflict.newer_knowledge_id === knowledge.id ? "this" : "other",
            other: await this.#comparedRule(
              self,
              findKnowledge(self.snapshot, otherId)!,
            ),
          };
        }),
      ),
      cross_store: crossStore,
      current_rule:
        proposalId === null ? null : await this.#comparedRule(self, knowledge),
      enforcement_hint:
        proposalId === null ? enforcementHint(document.frontmatter) : null,
      evidence: await this.#reviewEvidence(evidence),
      no_human_evidence:
        counted.length > 0 &&
        counted.every((item) => item.human_tier === "sdk_allowlisted"),
      period:
        counts === undefined
          ? null
          : { from: counts.first_observed_at, to: counts.last_observed_at },
      project_count: counts?.project_count ?? 0,
      recommended_enforcement:
        counted.filter((item) => item.signals.includes("after_reject"))
          .length >= HOOK_REJECT_COUNT
          ? "hook"
          : null,
      same_cluster: await this.#sameClusterRules(subject),
      session_count: counts?.session_count ?? 0,
      stores_listed: others.listed,
      unreadable_stores: [...others.unreadable].map(
        (storeId) => names.get(storeId) ?? storeId,
      ),
      unrecorded_conflicts: await this.#unrecordedConflicts(),
    });
  }

  /**
   * A proposal's own `evidence_ids` are empty: its link record names them.
   * Evidence a later job replaced with that of the kept copy of the same
   * utterance is shown, and counts, through its replacement. While that is
   * not found, as when the data area cannot be read, the replaced one stays.
   */
  async #evidenceOf(
    subject: ConversationReviewSubject,
  ): Promise<ConversationEvidence[]> {
    const { conversationEvidence, conversationRevisionLinks } =
      this.#snapshot.domain;
    if (subject.proposalId === null) {
      return currentEvidence(conversationEvidence, subject.knowledge.id);
    }
    const linked = new Set(
      conversationRevisionLinks
        .filter((link) => link.proposal_id === subject.proposalId)
        .flatMap((link) => link.evidence_ids),
    );
    const replaced = conversationEvidence.filter(
      (item) => linked.has(item.evidence_id) && item.status === "superseded",
    );
    const lookup =
      replaced.length === 0 ? undefined : await this.#readUtterances();
    const shown = new Set(
      replaced.flatMap((old) => {
        const replacements = conversationEvidence.filter(
          (item) =>
            item.status !== "superseded" &&
            old.knowledge_id === item.knowledge_id &&
            old.polarity === item.polarity &&
            lookup?.kept(old.utterance_id) === lookup?.kept(item.utterance_id),
        );
        return replacements.length === 0 ? [old] : replacements;
      }),
    );
    const evidence = conversationEvidence.filter(
      (item) =>
        shown.has(item) ||
        (linked.has(item.evidence_id) && item.status !== "superseded"),
    );
    // A proposal to replace a rule rests on evidence stored against that
    // rule; what contradicts the rule supports the proposal.
    return evidence.some((item) => item.polarity === "supports")
      ? evidence
      : evidence.map((item) => ({ ...item, polarity: "supports" }));
  }

  async #reviewEvidence(evidence: readonly ConversationEvidence[]) {
    const shown = evidence.toSorted(
      (left, right) =>
        Date.parse(right.observed_at) - Date.parse(left.observed_at) ||
        compareCodeUnits(left.evidence_id, right.evidence_id),
    );
    if (shown.length === 0) return [];
    const lookup = await this.#readUtterances();
    return shown.map((item) => ({
      evidence_id: item.evidence_id,
      excerpt:
        item.status === "withdrawn"
          ? ({ state: "deleted" } as const)
          : lookup.excerpt(item.utterance_id),
      human_tier: item.human_tier,
      observed_at: item.observed_at,
      polarity: item.polarity,
      signals: item.signals,
      source: item.source,
    }));
  }

  #readUtterances(): Promise<UtteranceLookup> {
    this.#utterances ??= readUtterances(this.#sources.conversations);
    return this.#utterances;
  }

  /** The rule with its period and newest excerpts, for a side-by-side view. */
  async #comparedRule(store: StoreView, knowledge: ProjectedKnowledge) {
    const { conversationEvidence, evidence } = store.snapshot.domain;
    const own = currentEvidence(conversationEvidence, knowledge.id);
    const times = [
      ...own.filter((item) => item.polarity === "supports"),
      ...evidence.filter((item) => item.knowledge_id === knowledge.id),
    ]
      .filter((item) => item.status === "active")
      .map((item) => item.observed_at)
      .sort((left, right) => Date.parse(left) - Date.parse(right));
    const shown = await this.#reviewEvidence(own);
    return {
      ...relatedRule(store, knowledge),
      evidence: shown.slice(0, RELATED_RULE_EVIDENCE_LIMIT),
      evidence_count: shown.length,
      period:
        times.length === 0 ? null : { from: times[0]!, to: times.at(-1)! },
    };
  }

  /**
   * Relations recorded here, and those another store recorded about this
   * rule (design: 読み取り時の扱い). A side that was rejected or deprecated
   * settles its relation.
   */
  async #crossStoreRelations({
    knowledge,
    replacesText,
  }: ConversationReviewSubject) {
    const others = await this.#readOthers();
    const names = await this.#storeNames();
    const found: {
      readonly id: string;
      readonly recordedHere: boolean;
      readonly relation: ConversationCrossStoreRelation;
      readonly storeId: string;
    }[] = [];
    for (const relation of this.#snapshot.domain
      .conversationCrossStoreRelations) {
      if (relation.local_knowledge_id !== knowledge.id) continue;
      found.push({
        id: relation.remote.knowledge_id,
        recordedHere: true,
        relation,
        storeId: relation.remote.store_id,
      });
    }
    for (const view of others.views.values()) {
      for (const relation of view.snapshot.domain
        .conversationCrossStoreRelations) {
        if (
          relation.remote.store_id !== this.#storeId ||
          relation.remote.knowledge_id !== knowledge.id
        ) {
          continue;
        }
        found.push({
          id: relation.local_knowledge_id,
          recordedHere: false,
          relation,
          storeId: view.storeId,
        });
      }
    }
    // Two jobs can relate the same pair; the latest one stands.
    const latest = new Map(
      found
        .sort(
          (left, right) =>
            Date.parse(left.relation.recorded_at) -
            Date.parse(right.relation.recorded_at),
        )
        .map((entry) => [
          `${entry.relation.kind}:${entry.storeId}:${entry.id}`,
          entry,
        ]),
    );
    const reviews: z.infer<typeof CrossStoreRelationReviewSchema>[] = [];
    for (const { id, recordedHere, relation, storeId } of latest.values()) {
      const base = {
        kind: relation.kind,
        newer:
          relation.kind === "link"
            ? null
            : (relation.newer_side === "local") === recordedHere
              ? ("this" as const)
              : ("other" as const),
        relation_id: relation.relation_id,
      };
      const view = others.views.get(storeId);
      const other = view && findKnowledge(view.snapshot, id);
      if (view === undefined || other === undefined) {
        reviews.push({
          ...base,
          deprecation: null,
          other: {
            id,
            state:
              others.listed && !others.unreadable.has(storeId)
                ? "missing"
                : "unreadable",
            store: names.get(storeId) ?? storeId,
          },
        });
        continue;
      }
      if (!isLiveKnowledge(other)) continue;
      const global = this.#storeId === GLOBAL_STORE_ID ? "this" : "other";
      reviews.push({
        ...base,
        deprecation:
          base.newer !== global || replacesText
            ? null
            : global === "this"
              ? deprecationTarget(view, other)
              : deprecationTarget(await this.#self(), knowledge),
        other: { rule: await this.#comparedRule(view, other), state: "found" },
      });
    }
    return reviews;
  }

  /** design: ストアをまたぐクラスタ. Jobs are ordered by their ULID. */
  async #sameClusterRules(subject: ConversationReviewSubject) {
    const { domain } = this.#snapshot;
    const created = finalizeReceipts(this.#snapshot).filter(
      ({ stable_response: response }) =>
        subject.proposalId === null
          ? response.created_proposed.includes(subject.knowledge.id)
          : response.revision_proposals.includes(subject.proposalId),
    );
    const jobId = created[0]?.job_id;
    const clusterId = domain.conversationJobs.find(
      (job) => job.job_id === jobId,
    )?.cluster_id;
    if (jobId === undefined || clusterId === undefined) return [];
    // Jobs keep the ID their cluster had; it may have been merged since.
    const { cluster } = await this.#readUtterances();
    const others = await this.#readOthers();
    const rules: z.infer<typeof RelatedRuleSchema>[] = [];
    for (const store of [await this.#self(), ...others.views.values()]) {
      const earlier = new Set(
        store.snapshot.domain.conversationJobs
          .filter(
            (job) =>
              cluster(job.cluster_id) === cluster(clusterId) &&
              job.job_id < jobId,
          )
          .map((job) => job.job_id),
      );
      const ids = new Set(
        finalizeReceipts(store.snapshot)
          .filter((receipt) => earlier.has(receipt.job_id))
          .flatMap((receipt) => receipt.stable_response.created_proposed),
      );
      for (const id of ids) {
        const knowledge = findKnowledge(store.snapshot, id);
        if (knowledge === undefined || !isLiveKnowledge(knowledge)) continue;
        rules.push(relatedRule(store, knowledge));
      }
    }
    return rules;
  }

  /** Only a note, so settings that cannot be read do not end the review. */
  async #unrecordedConflicts(): Promise<string[] | null> {
    this.#isDenied ??= this.#sources.isDenied().catch(() => null);
    const isDenied = await this.#isDenied;
    if (isDenied === null) return null;
    return [...(await this.#storeNames())]
      .filter(
        ([repoId]) =>
          isDenied(repoId) &&
          (this.#storeId === GLOBAL_STORE_ID || repoId === this.#storeId),
      )
      .map(([, name]) => name)
      .sort(compareCodeUnits);
  }

  async #self(): Promise<StoreView> {
    return {
      name: (await this.#storeNames()).get(this.#storeId) ?? this.#storeId,
      snapshot: this.#snapshot,
      storeId: this.#storeId,
    };
  }

  /** Empty when the registry cannot be read: stores are shown by their ID. */
  #storeNames(): Promise<ReadonlyMap<string, string>> {
    this.#names ??= this.#sources.repositories().then(
      (repositories) =>
        new Map(repositories.map((entry) => [entry.repoId, entry.currentName])),
      () => new Map(),
    );
    return this.#names;
  }

  /**
   * The stores whose rules can be related to this one's: the global store for
   * a repository, every repository for the global store.
   */
  #readOthers(): Promise<OtherStores> {
    this.#others ??= (async () => {
      const kind = this.#storeId === GLOBAL_STORE_ID ? "repository" : "global";
      const names = await this.#storeNames();
      const views = new Map<string, StoreView>();
      const unreadable = new Set<string>();
      let stores: readonly StoreReference[];
      try {
        stores = await this.#sources.stores();
      } catch {
        // One invalid store fails the listing without saying which it is.
        return {
          listed: false,
          unreadable: new Set(
            kind === "global" ? [GLOBAL_STORE_ID] : names.keys(),
          ),
          views,
        };
      }
      for (const store of stores) {
        if (store.kind !== kind) continue;
        try {
          const [remote] = await readRemoteKnowledge([store], () => []);
          views.set(store.repoId, {
            name: names.get(store.repoId) ?? store.repoId,
            snapshot: remote!.view.snapshot,
            storeId: store.repoId,
          });
        } catch {
          // Shown per relation; doctor diagnoses the store.
          unreadable.add(store.repoId);
        }
      }
      return { listed: true, unreadable, views };
    })();
    return this.#others;
  }
}

/** Evidence replaced by another record of the same utterance says nothing new. */
function currentEvidence(
  evidence: readonly ConversationEvidence[],
  knowledgeId: string,
): ConversationEvidence[] {
  return evidence.filter(
    (item) => item.knowledge_id === knowledgeId && item.status !== "superseded",
  );
}

function findKnowledge(
  snapshot: CanonicalProjectionSnapshot,
  id: string,
): ProjectedKnowledge | undefined {
  return snapshot.domain.knowledge.find((knowledge) => knowledge.id === id);
}

function relatedRule(
  store: Pick<StoreView, "name">,
  knowledge: ProjectedKnowledge,
): z.infer<typeof RelatedRuleSchema> {
  return {
    id: knowledge.id,
    rule: knowledge.rule,
    severity: knowledge.severity,
    status: knowledge.status,
    store: store.name,
  };
}

/** Null for a proposed rule: rejecting it settles the conflict. */
function deprecationTarget(
  store: StoreView,
  knowledge: ProjectedKnowledge,
): ReviewDeprecationTarget | null {
  if (knowledge.status !== "active" && knowledge.status !== "stale")
    return null;
  return {
    etag: knowledge.etag,
    id: knowledge.id,
    revision: knowledge.revision,
    rule: knowledge.rule,
    store: store.name,
    store_id: store.storeId,
  };
}

function finalizeReceipts(snapshot: CanonicalProjectionSnapshot) {
  return snapshot.domain.conversationSubmissionReceipts.filter(
    (receipt) => receipt.phase === "finalize",
  );
}

/**
 * Stored utterances by ID, through the links from a history copy to its
 * transcript. Refused while a purge or a key reset is unfinished, so text
 * that is being removed is never shown.
 */
async function readUtterances(
  conversations: ConversationReviewSources["conversations"],
): Promise<UtteranceLookup> {
  const utterances = new Map<string, UtteranceRecord>();
  const replacements = new Map<string, string>();
  let cluster: UtteranceLookup["cluster"] = (clusterId) => clusterId;
  try {
    const area = await conversations.readOnlyPlanningArea();
    for (const record of await area.readRecords()) {
      if (record.type === "utterance") {
        utterances.set(record.utterance_id, record);
      } else if (record.type === "superseded") {
        replacements.set(record.utterance_id, record.superseded_by);
      }
    }
    // Last, so damaged episodes cost only the merged clusters, not excerpts.
    cluster = clusterResolver(await area.readEpisodes().catch(() => []));
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code !== "string") throw error;
    return {
      cluster: (clusterId) => clusterId,
      excerpt: () => ({ code, state: "unreadable" }),
      kept: (utteranceId) => utteranceId,
    };
  }
  const excerpt: UtteranceLookup["excerpt"] = (utteranceId) => {
    const seen = new Set<string>();
    let id: string | undefined = utteranceId;
    while (id !== undefined && !seen.has(id)) {
      const record = utterances.get(id);
      if (record !== undefined) {
        return {
          context: record.context?.text ?? null,
          project: record.project.name_with_owner,
          state: "available",
          text: record.text,
        };
      }
      seen.add(id);
      id = replacements.get(id);
    }
    return { state: "expired" };
  };
  return {
    cluster,
    excerpt,
    kept: (utteranceId) => resolveUtteranceId(utteranceId, replacements),
  };
}
