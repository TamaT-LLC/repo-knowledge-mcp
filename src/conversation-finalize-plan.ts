import { compareCodeUnits, sortAndDedupeStrings } from "./canonical.js";
import type { CanonicalJsonlRecord } from "./canonical-jsonl.js";
import { REVISION_PROPOSAL_EVENT_PATH } from "./canonical-finalize-types.js";
import type { CanonicalFileWriteRequest } from "./canonical-transaction-store.js";
import type { RemoteKnowledgeView } from "./conversation-cross-store.js";
import {
  CONVERSATION_EVIDENCE_EVENTS_FILE,
  CONVERSATION_RECORD_TYPES,
  ConversationConflictSchema,
  ConversationCrossStoreConflictSchema,
  ConversationCrossStoreLinkSchema,
  ConversationEvidenceSchema,
  ConversationRevisionEvidenceLinkSchema,
  type ConversationEvidence,
  type ConversationExtractCandidate,
  type ConversationMergeDecision,
} from "./conversation-evidence.js";
import {
  CONVERSATION_OUTPUT_SCHEMA_DIGEST,
  CONVERSATION_PROMPT_DIGEST,
  CONVERSATION_PROMPT_VERSION,
} from "./conversation-distillation-prompt.js";
import type { ConversationDistillJob } from "./conversation-job-state.js";
import { projectKeyOf } from "./conversation-job-planner.js";
import type { ConversationKey } from "./conversation-key.js";
import type { UtteranceRecord } from "./conversation-records.js";
import {
  KnowledgeRevisionProposalSchema,
  type Severity,
} from "./domain-schemas.js";
import { serializeKnowledgeDocument } from "./knowledge-document.js";
import type { CanonicalProjectionSnapshot } from "./sqlite-projection.js";

/** What a finalize writes, beside the job and receipt records. */
export interface ConversationFinalizePlan {
  readonly appendRecords: readonly {
    readonly record: CanonicalJsonlRecord;
    readonly targetPath: string;
  }[];
  readonly fileWrites: readonly CanonicalFileWriteRequest[];
  readonly response: {
    readonly conflicts: string[];
    readonly created_proposed: string[];
    readonly cross_store_conflicts?: string[];
    readonly cross_store_links?: string[];
    readonly merged_evidence: string[];
    readonly revision_proposals: string[];
  };
}

export interface ConversationFinalizeInput {
  readonly candidates: readonly ConversationExtractCandidate[];
  /** In candidate order, checked against the offered matches. */
  readonly decisions: readonly ConversationMergeDecision[];
  readonly ids: {
    readonly conflict: () => string;
    readonly event: () => string;
    readonly evidence: () => string;
    readonly knowledge: () => string;
    readonly proposal: () => string;
    readonly relation: () => string;
  };
  readonly job: ConversationDistillJob;
  readonly key: ConversationKey;
  readonly provenance: { readonly model: string; readonly provider: string };
  readonly recordedAt: string;
  /** Stored utterances by ID, as read under the store lock. */
  readonly records: ReadonlyMap<string, UtteranceRecord>;
  /** Offered rules of other stores, by ID; these stores are never written. */
  readonly remoteById: ReadonlyMap<string, RemoteKnowledgeView>;
  readonly snapshot: CanonicalProjectionSnapshot;
  /** `superseded` links: duplicate ID to the ID kept. */
  readonly superseded: ReadonlyMap<string, string>;
  readonly transactionId: string;
}

const NEXT_SEVERITY: Readonly<Record<Severity, Severity>> = {
  consider: "should",
  must: "must",
  should: "must",
};

/** Follows `superseded` links to the utterance that is kept. */
export function resolveUtteranceId(
  id: string,
  superseded: ReadonlyMap<string, string>,
): string {
  const seen = new Set<string>();
  let current = id;
  while (superseded.has(current) && !seen.has(current)) {
    seen.add(current);
    current = superseded.get(current)!;
  }
  return current;
}

/**
 * Plans design 10 (保存) for one finalize: knowledge, conversation evidence
 * (with `superseded` IDs resolved), revision proposals and their links,
 * conflicts. Everything is written in the caller's single transaction.
 */
export function planConversationFinalize(
  input: ConversationFinalizeInput,
): ConversationFinalizePlan {
  const appendRecords: {
    record: CanonicalJsonlRecord;
    targetPath: string;
  }[] = [];
  const fileWrites: CanonicalFileWriteRequest[] = [];
  const created: string[] = [];
  const merged: string[] = [];
  const proposals: string[] = [];
  const conflicts: string[] = [];
  const crossStoreConflicts: string[] = [];
  const crossStoreLinks: string[] = [];
  const domain = input.snapshot.domain;
  const evidence = [...domain.conversationEvidence];

  const append = (recordType: string, payload: unknown, targetPath: string) =>
    appendRecords.push({
      record: {
        payload,
        record_id: input.ids.event(),
        record_type: recordType,
        recorded_at: input.recordedAt,
        schema_version: 1,
        transaction_id: input.transactionId,
      },
      targetPath,
    });
  const appendEvidence = (recordType: string, payload: unknown) =>
    append(recordType, payload, CONVERSATION_EVIDENCE_EVENTS_FILE);

  /**
   * Adds evidence to a knowledge item. `added` is what this finalize
   * created; `cited` also holds the active evidence the citation already had.
   */
  const addEvidence = (
    knowledgeId: string,
    items: readonly {
      readonly polarity: ConversationEvidence["polarity"];
      readonly utterance_id: string;
    }[],
  ): { readonly added: string[]; readonly cited: string[] } => {
    const added: string[] = [];
    const cited: string[] = [];
    for (const item of items) {
      const utteranceId = resolveUtteranceId(
        item.utterance_id,
        input.superseded,
      );
      const record = input.records.get(utteranceId);
      // Expired since extract: only a tombstone is left, which has no
      // signals or tier to record, so the citation is dropped.
      if (record === undefined) continue;
      const existing = evidence.filter(
        (entry) =>
          entry.knowledge_id === knowledgeId && entry.status === "active",
      );
      const same = existing.find(
        (entry) =>
          entry.utterance_id === utteranceId &&
          entry.polarity === item.polarity,
      );
      if (same !== undefined) {
        cited.push(same.evidence_id);
        continue;
      }
      // An older copy of the same utterance (a history copy a transcript
      // superseded) must not count as a second session (M4-AC-033).
      for (const entry of existing) {
        if (
          entry.utterance_id !== utteranceId &&
          resolveUtteranceId(entry.utterance_id, input.superseded) ===
            utteranceId
        ) {
          const superseded = ConversationEvidenceSchema.parse({
            ...entry,
            status: "superseded",
          });
          appendEvidence(
            CONVERSATION_RECORD_TYPES.evidenceSuperseded,
            superseded,
          );
          evidence[evidence.indexOf(entry)] = superseded;
        }
      }
      const payload = ConversationEvidenceSchema.parse({
        evidence_id: input.ids.evidence(),
        human_tier:
          record.human_confidence === "high" ? "human" : "sdk_allowlisted",
        key_id: input.job.key_id,
        knowledge_id: knowledgeId,
        observed_at: record.timestamp,
        polarity: item.polarity,
        project_key: projectKeyOf(record),
        session_key: input.key.sessionKey(record.source, record.session_id),
        session_kind: record.session_kind,
        signals: record.signals,
        source: record.source,
        status: "active",
        utterance_id: utteranceId,
      });
      appendEvidence(CONVERSATION_RECORD_TYPES.evidenceCreated, payload);
      evidence.push(payload);
      added.push(payload.evidence_id);
      cited.push(payload.evidence_id);
    }
    return { added, cited };
  };

  const createKnowledge = (
    entry: ConversationExtractCandidate,
    relatedIds: readonly string[],
  ): string => {
    const knowledgeId = input.ids.knowledge();
    const path = `knowledge/${knowledgeId}.md`;
    const candidate = entry.candidate;
    fileWrites.push({
      content: serializeKnowledgeDocument(
        path,
        {
          activation: { origin: "automatic", pinned: false },
          category: candidate.category,
          created_at: input.recordedAt,
          enforcement_hint: candidate.enforcement_hint,
          id: knowledgeId,
          last_automatic_update: {
            at: input.recordedAt,
            transaction_id: input.transactionId,
          },
          origin: {
            model: input.provenance.model,
            output_schema_digest: CONVERSATION_OUTPUT_SCHEMA_DIGEST,
            prompt_digest: CONVERSATION_PROMPT_DIGEST,
            prompt_version: CONVERSATION_PROMPT_VERSION,
            provider: input.provenance.provider,
            source: "conversation",
            type: "distilled",
          },
          related_ids: [...relatedIds],
          repo_id: input.job.store_id,
          revision: 1,
          rule: candidate.rule,
          schema_version: 1,
          scope: sortAndDedupeStrings(candidate.scope),
          severity: candidate.severity,
          // Never trusted-human auto-activation (Q-007).
          status: "proposed",
          tags: sortAndDedupeStrings(candidate.tags),
          updated_at: input.recordedAt,
        },
        candidate.detail,
      ),
      expectedSha256: null,
      targetPath: path,
    });
    created.push(knowledgeId);
    addEvidence(knowledgeId, candidate.evidence);
    return knowledgeId;
  };

  const propose = (
    knowledgeId: string,
    patch: Record<string, unknown>,
    evidenceIds: readonly string[],
  ) => {
    const proposalId = input.ids.proposal();
    append(
      "KnowledgeRevisionProposal",
      KnowledgeRevisionProposalSchema.parse({
        created_at: input.recordedAt,
        // Always empty: readers resolve these as review evidence; the
        // conversation evidence is linked below instead.
        evidence_ids: [],
        knowledge_id: knowledgeId,
        patch,
        proposal_id: proposalId,
        repo_id: input.job.store_id,
        status: "pending",
        updated_at: input.recordedAt,
      }),
      REVISION_PROPOSAL_EVENT_PATH,
    );
    if (evidenceIds.length > 0) {
      appendEvidence(
        CONVERSATION_RECORD_TYPES.revisionEvidenceLinked,
        ConversationRevisionEvidenceLinkSchema.parse({
          evidence_ids: sortAndDedupeStrings(evidenceIds),
          proposal_id: proposalId,
        }),
      );
    }
    proposals.push(proposalId);
  };

  const supportsOf = (entry: ConversationExtractCandidate) =>
    entry.candidate.evidence.filter((item) => item.polarity === "supports");

  /**
   * Whether a candidate's newest support is newer than its target's. A target
   * without evidence dates from `writtenAt`; without that, it is older.
   */
  const isNewerThan = (
    entry: ConversationExtractCandidate,
    targetId: string,
    target: Pick<
      CanonicalProjectionSnapshot["domain"],
      "conversationEvidence" | "evidence"
    >,
    writtenAt?: string,
  ): boolean => {
    const candidateLatest = latest(
      supportsOf(entry).flatMap((item) => {
        const record = input.records.get(
          resolveUtteranceId(item.utterance_id, input.superseded),
        );
        return record === undefined ? [] : [record.timestamp];
      }),
    );
    const supportedAt = [
      ...target.conversationEvidence
        .filter(
          (item) =>
            item.knowledge_id === targetId &&
            item.status === "active" &&
            item.polarity === "supports",
        )
        .map((item) => item.observed_at),
      ...target.evidence
        .filter(
          (item) => item.knowledge_id === targetId && item.status === "active",
        )
        .map((item) => item.observed_at),
    ];
    const targetLatest = latest(
      supportedAt.length === 0 && writtenAt !== undefined
        ? [writtenAt]
        : supportedAt,
    );
    return (
      targetLatest === null ||
      (candidateLatest !== null && candidateLatest > targetLatest)
    );
  };

  /**
   * A rule of another store is never written to, whatever the relation: the
   * candidate becomes a proposed rule here, and the pair is recorded here
   * (design: ストアをまたぐ矛盾). A `severity_change` has nothing to raise.
   */
  const relateRemote = (
    entry: ConversationExtractCandidate,
    relation: ConversationMergeDecision["relation"],
    targetId: string,
    remote: RemoteKnowledgeView,
  ) => {
    const relationId = input.ids.relation();
    const link = {
      job_id: input.job.job_id,
      local_knowledge_id: createKnowledge(entry, []),
      recorded_at: input.recordedAt,
      relation_id: relationId,
      remote: { knowledge_id: targetId, store_id: remote.storeId },
    };
    if (relation !== "contradicts") {
      appendEvidence(
        CONVERSATION_RECORD_TYPES.crossStoreLinkRecorded,
        ConversationCrossStoreLinkSchema.parse(link),
      );
      crossStoreLinks.push(relationId);
      return;
    }
    const { domain: remoteDomain } = remote.view.snapshot;
    const target = remoteDomain.knowledge.find(
      (knowledge) => knowledge.id === targetId,
    )!;
    appendEvidence(
      CONVERSATION_RECORD_TYPES.crossStoreConflictRecorded,
      ConversationCrossStoreConflictSchema.parse({
        ...link,
        newer_side: isNewerThan(entry, targetId, remoteDomain, target.updatedAt)
          ? "local"
          : "remote",
      }),
    );
    crossStoreConflicts.push(relationId);
  };

  input.decisions.forEach((decision) => {
    const entry = input.candidates.find(
      (candidate) => candidate.candidate_id === decision.candidate_id,
    )!;
    // Every supporting utterance expired since extract: nothing is left to
    // record as evidence, so the candidate is not saved in any form.
    if (
      !supportsOf(entry).some((item) =>
        input.records.has(
          resolveUtteranceId(item.utterance_id, input.superseded),
        ),
      )
    ) {
      return;
    }
    if (decision.relation === "different") {
      createKnowledge(entry, []);
      return;
    }
    const targetId = decision.target_id!;
    const remote = input.remoteById.get(targetId);
    if (remote !== undefined) {
      relateRemote(entry, decision.relation, targetId, remote);
      return;
    }
    const target = domain.knowledge.find(
      (knowledge) => knowledge.id === targetId,
    )!;
    if (decision.relation === "overlaps") {
      createKnowledge(entry, [targetId]);
      return;
    }
    if (decision.relation === "same") {
      const { added, cited } = addEvidence(targetId, entry.candidate.evidence);
      merged.push(...added);
      if (decision.severity_change === "raise" && target.severity !== "must") {
        propose(targetId, { severity: NEXT_SEVERITY[target.severity] }, cited);
      }
      return;
    }
    // contradicts (design 9): compare the newest supporting timestamps.
    const candidateIsNewer = isNewerThan(entry, targetId, {
      conversationEvidence: evidence,
      evidence: domain.evidence,
    });
    const opposing = supportsOf(entry).map((item) => ({
      polarity: "contradicts" as const,
      utterance_id: item.utterance_id,
    }));
    if (!candidateIsNewer) {
      // Branch 4: the candidate is older; it only contradicts the target.
      merged.push(...addEvidence(targetId, opposing).added);
      return;
    }
    if (target.status === "active") {
      // Branch 2: never rewrite an active rule; propose the newer one.
      const { added, cited } = addEvidence(targetId, opposing);
      merged.push(...added);
      propose(
        targetId,
        { detail: entry.candidate.detail, rule: entry.candidate.rule },
        cited,
      );
      return;
    }
    // Branch 3: both proposed; keep both and record the conflict.
    const knowledgeId = createKnowledge(entry, []);
    const conflictId = input.ids.conflict();
    appendEvidence(
      CONVERSATION_RECORD_TYPES.conflictRecorded,
      ConversationConflictSchema.parse({
        conflict_id: conflictId,
        job_id: input.job.job_id,
        knowledge_ids: [knowledgeId, targetId].sort(compareCodeUnits),
        newer_knowledge_id: knowledgeId,
        recorded_at: input.recordedAt,
      }),
    );
    conflicts.push(conflictId);
  });

  return {
    appendRecords,
    fileWrites,
    response: {
      conflicts: sortAndDedupeStrings(conflicts),
      created_proposed: sortAndDedupeStrings(created),
      ...(crossStoreConflicts.length === 0
        ? {}
        : { cross_store_conflicts: sortAndDedupeStrings(crossStoreConflicts) }),
      ...(crossStoreLinks.length === 0
        ? {}
        : { cross_store_links: sortAndDedupeStrings(crossStoreLinks) }),
      merged_evidence: sortAndDedupeStrings(merged),
      revision_proposals: sortAndDedupeStrings(proposals),
    },
  };
}

/** The latest instant in epoch milliseconds; `null` for none. */
function latest(values: readonly string[]): number | null {
  let best: number | null = null;
  for (const value of values) {
    const time = Date.parse(value);
    if (best === null || time > best) best = time;
  }
  return best;
}
