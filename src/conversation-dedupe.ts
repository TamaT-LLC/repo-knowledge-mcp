import type {
  ConversationDataRecord,
  ConversationSource,
} from "./conversation-records.js";
import type { SourceFile } from "./conversation-source.js";
import { projectHmacKey, type SupersededPair } from "./conversation-store.js";

/** Dedupe window for re-sends and history/transcript copies. */
const DUPLICATE_WINDOW_MS = 10 * 60_000;

export interface DedupeCandidate {
  readonly digest: string;
  readonly message_key: string | null;
  readonly origin: SourceFile["origin"];
  /** Joined prefix HMACs of the project path, or null without one. */
  readonly project: string | null;
  readonly session_id: string;
  readonly source: ConversationSource;
  /** Whether `session_id` came from the source (not a file-name fallback). */
  readonly source_session: boolean;
  readonly time: number;
}

export interface DedupeInput<T extends DedupeCandidate> {
  readonly candidates: readonly T[];
  readonly cutoff: number | null;
  /** Transcript messages stored by earlier runs. */
  readonly messageKeys: ReadonlySet<string>;
  readonly records: readonly ConversationDataRecord[];
}

export interface KeptUtterance<T> {
  readonly candidate: T;
  /** Stored history copies this transcript copy replaces (rule 2). */
  readonly supersedes: readonly string[];
}

export interface DedupeResult<T> {
  readonly duplicates: readonly T[];
  readonly kept: readonly KeptUtterance<T>[];
  /** Stored copies an earlier, interrupted run left unlinked (rule 2). */
  readonly repairs: readonly SupersededPair[];
}

/**
 * Dedupe (design: 重複除去): (1) a transcript message UUID seen before,
 * (3) the same text re-sent in one session within 10 minutes, (2) a
 * history copy of a transcript utterance, in either order and across
 * runs: the transcript copy wins, and a stored history copy is linked to
 * it with `superseded`. A copy past the retention `cutoff` will not be
 * stored, so it takes part in no rule: it is passed on for the store to
 * count as expired, and never costs a kept copy its place.
 */
export function deduplicateUtterances<T extends DedupeCandidate>(
  input: DedupeInput<T>,
): DedupeResult<T> {
  const { cutoff } = input;
  const stored = storedIndex(input.records, cutoff);
  const isExpired = (candidate: T) =>
    cutoff !== null && candidate.time < cutoff;
  const live = input.candidates
    .filter((candidate) => !isExpired(candidate))
    .sort(compareCandidates);
  const resends = dropResends(live, input.messageKeys, stored.bySession);
  // Rule 2 compares copies of one text only: index them by digest.
  const unlinked = stored.copies.filter(
    (copy) => !stored.superseded.has(copy.id),
  );
  const historyCopies = Map.groupBy(
    unlinked.filter((copy) => copy.origin === "history"),
    copyKey,
  );
  const repairs = unlinkedCopies(stored.copies, historyCopies);
  const repaired = new Set(repairs.map((pair) => pair.utterance_id));
  const transcripts = Map.groupBy(
    [
      ...unlinked.filter((copy) => copy.origin === "transcript"),
      ...resends.kept
        .filter((candidate) => candidate.origin === "transcript")
        .map(candidateCopy),
    ],
    copyKey,
  );
  const isHistoryCopy = (candidate: T) => {
    const copy = candidateCopy(candidate);
    return (
      candidate.origin === "history" &&
      (transcripts.get(copyKey(copy)) ?? []).some((transcript) =>
        sameUtterance(transcript, copy),
      )
    );
  };
  const historyDuplicates = new Set(resends.kept.filter(isHistoryCopy));
  const supersededBy = (candidate: T): readonly string[] => {
    if (candidate.origin === "history") return [];
    const copy = candidateCopy(candidate);
    return (historyCopies.get(copyKey(copy)) ?? [])
      .filter(
        (history) => !repaired.has(history.id) && sameUtterance(history, copy),
      )
      .map((history) => history.id);
  };
  return {
    duplicates: [...resends.duplicates, ...historyDuplicates],
    kept: [
      ...input.candidates
        .filter(isExpired)
        .sort(compareCandidates)
        .map((candidate) => ({ candidate, supersedes: [] })),
      ...resends.kept
        .filter((candidate) => !historyDuplicates.has(candidate))
        .map((candidate) => ({
          candidate,
          supersedes: supersededBy(candidate),
        })),
    ],
    repairs,
  };
}

/** By time; at one instant the transcript copy is considered first. */
function compareCandidates(
  left: DedupeCandidate,
  right: DedupeCandidate,
): number {
  return (
    left.time - right.time ||
    originOrder(left.origin) - originOrder(right.origin)
  );
}

function originOrder(origin: DedupeCandidate["origin"]): number {
  return origin === "transcript" ? 0 : 1;
}

/** Rules 1 and 3, over candidates in time order. */
function dropResends<T extends DedupeCandidate>(
  ordered: readonly T[],
  messageKeys: ReadonlySet<string>,
  storedTimes: ReadonlyMap<string, readonly number[]>,
): { readonly duplicates: readonly T[]; readonly kept: readonly T[] } {
  const seenMessages = new Set(messageKeys);
  const keptTimes = new Map<string, readonly number[]>();
  const duplicates: T[] = [];
  const kept: T[] = [];
  for (const candidate of ordered) {
    if (candidate.message_key !== null) {
      if (seenMessages.has(candidate.message_key)) {
        duplicates.push(candidate);
        continue;
      }
      seenMessages.add(candidate.message_key);
    }
    const key = resendKey(
      candidate.source,
      candidate.origin,
      candidate.session_id,
      candidate.digest,
    );
    const isResend = [storedTimes, keptTimes].some((times) =>
      times
        .get(key)
        ?.some(
          (time) => Math.abs(time - candidate.time) <= DUPLICATE_WINDOW_MS,
        ),
    );
    if (isResend) {
      duplicates.push(candidate);
      continue;
    }
    keptTimes.set(key, [...(keptTimes.get(key) ?? []), candidate.time]);
    kept.push(candidate);
  }
  return { duplicates, kept };
}

/**
 * A crash between saving utterances and their links leaves a stored history
 * copy beside its stored transcript copy: each is linked to its first match.
 */
function unlinkedCopies(
  copies: readonly StoredCopy[],
  historyCopies: ReadonlyMap<string, readonly StoredCopy[]>,
): readonly SupersededPair[] {
  const repairs = new Map<string, SupersededPair>();
  for (const transcript of copies) {
    if (transcript.origin !== "transcript") continue;
    for (const history of historyCopies.get(copyKey(transcript)) ?? []) {
      if (!repairs.has(history.id) && sameUtterance(history, transcript)) {
        repairs.set(history.id, {
          superseded_by: transcript.id,
          utterance_id: history.id,
        });
      }
    }
  }
  return [...repairs.values()];
}

function candidateCopy(candidate: DedupeCandidate): UtteranceCopy {
  return {
    digest: candidate.digest,
    origin: candidate.origin,
    project: candidate.project,
    // Only a real session's ID comes from the source.
    session: candidate.source_session ? candidate.session_id : null,
    source: candidate.source,
    time: candidate.time,
  };
}

interface UtteranceCopy {
  readonly digest: string;
  readonly origin: SourceFile["origin"];
  /** Joined prefix HMACs of the project path, or null without one. */
  readonly project: string | null;
  /** The source session ID, when it is a real one. */
  readonly session: string | null;
  readonly source: ConversationSource;
  readonly time: number;
}

interface StoredCopy extends UtteranceCopy {
  readonly id: string;
}

/**
 * Whether two copies of one text from one source (see `copyKey`) are one
 * utterance: within 10 minutes, and in the same project or session.
 */
function sameUtterance(left: UtteranceCopy, right: UtteranceCopy): boolean {
  return (
    Math.abs(left.time - right.time) <= DUPLICATE_WINDOW_MS &&
    ((left.project !== null && left.project === right.project) ||
      (left.session !== null && left.session === right.session))
  );
}

/**
 * Rule 3 compares copies of one origin only: a history copy of a
 * transcript turn is rule 2's, which keeps the transcript copy.
 */
function resendKey(
  source: ConversationSource,
  origin: "history" | "transcript",
  session: string,
  digest: string,
): string {
  return `${source}\0${origin}\0${session}\0${digest}`;
}

/** Stored copies dedupe can match; one past `cutoff` is about to go. */
function storedIndex(
  records: readonly ConversationDataRecord[],
  cutoff: number | null,
): {
  readonly bySession: ReadonlyMap<string, readonly number[]>;
  readonly copies: readonly StoredCopy[];
  readonly superseded: ReadonlySet<string>;
} {
  const live = records
    .filter((record) => record.type === "utterance")
    .map((record) => ({ ...record, time: Date.parse(record.timestamp) }))
    // The store drops the others in this run's compaction: matching one
    // would let a copy that is kept be skipped in favour of one that is not.
    .filter(({ time }) => cutoff === null || time >= cutoff);
  const recordsBySession = Map.groupBy(live, (record) =>
    resendKey(
      record.source,
      record.source_origin,
      record.session_id,
      record.text_digest,
    ),
  );
  return {
    bySession: new Map(
      [...recordsBySession].map(([key, sent]) => [
        key,
        sent.map(({ time }) => time),
      ]),
    ),
    copies: live.map((record) => ({
      digest: record.text_digest,
      id: record.utterance_id,
      origin: record.source_origin,
      project:
        record.project.path_prefix_hmacs.length === 0
          ? null
          : projectHmacKey(record.project.path_prefix_hmacs),
      session: record.session_kind === "real" ? record.session_id : null,
      source: record.source,
      time: record.time,
    })),
    superseded: new Set(
      records
        .filter((record) => record.type === "superseded")
        .map((record) => record.utterance_id),
    ),
  };
}

/** Copies that may be one utterance share a source and a text. */
function copyKey(copy: UtteranceCopy): string {
  return `${copy.source}\0${copy.digest}`;
}
