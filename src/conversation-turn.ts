import type { FileCarry } from "./conversation-checkpoint-store.js";
import type {
  CorrectionSignal,
  NormalizedUtterance,
} from "./conversation-normalizer.js";
import type {
  RawConversationEvent,
  SourceFile,
} from "./conversation-source.js";

export type UserTurnEvent = Extract<
  RawConversationEvent,
  { readonly type: "user" }
>;

type AcceptedUtterance = Extract<
  NormalizedUtterance,
  { readonly kind: "accepted" }
>;

/** What a user turn counts as, once every rule has been applied to it. */
export type TurnOutcome =
  /** Not a person's turn, by a rule or because its project is unknown. */
  | { readonly kind: "excluded"; readonly reason: string }
  | { readonly accepted: AcceptedUtterance; readonly kind: "no_signal" }
  | { readonly accepted: AcceptedUtterance; readonly kind: "before_since" }
  | { readonly accepted: AcceptedUtterance; readonly kind: "candidate" };

/** What the lines between two user turns leave behind for the next turn. */
export function carryAfterEvent(
  carry: FileCarry,
  event: Exclude<RawConversationEvent, UserTurnEvent>,
  keepContext: boolean,
): FileCarry {
  switch (event.type) {
    case "meta":
      return {
        ...carry,
        cwd: event.cwd ?? carry.cwd,
        entrypoint: event.entrypoint ?? carry.entrypoint,
        session_id: event.session_id ?? carry.session_id,
      };
    case "assistant":
      return {
        ...carry,
        context:
          keepContext && event.text !== null ? event.text : carry.context,
        last_assistant_at: event.timestamp ?? carry.last_assistant_at,
      };
    case "interrupt":
      return withPending(carry, "after_interrupt");
    case "tool_result":
      return event.rejected ? withPending(carry, "after_reject") : carry;
  }
}

function withPending(carry: FileCarry, signal: CorrectionSignal): FileCarry {
  return carry.pending.includes(signal)
    ? carry
    : { ...carry, pending: [...carry.pending, signal] };
}

/** The carry once a turn has stated its own cwd and session, if it did. */
export function carryIntoTurn(
  carry: FileCarry,
  event: UserTurnEvent,
  origin: SourceFile["origin"],
): FileCarry {
  return {
    ...carry,
    cwd: event.cwd ?? carry.cwd,
    session_id:
      origin === "transcript"
        ? (event.session_id ?? carry.session_id)
        : carry.session_id,
  };
}

/**
 * The carry for the lines after a turn. An excluded turn is not a person's:
 * a reject or interrupt before it, and the assistant output, still belong to
 * the next one that is.
 */
export function carryAfterTurn(
  carry: FileCarry,
  normalized: NormalizedUtterance,
): FileCarry {
  const utterances = carry.utterances + 1;
  return normalized.kind === "excluded"
    ? { ...carry, utterances }
    : {
        ...carry,
        agent_start: carry.agent_start ?? normalized.agentFormat,
        context: null,
        pending: [],
        utterances,
      };
}

export function turnOutcome(
  normalized: NormalizedUtterance,
  time: number,
  since: number | null,
): TurnOutcome {
  if (normalized.kind === "excluded") {
    return { kind: "excluded", reason: normalized.rule };
  }
  if (normalized.signals.length === 0) {
    return { accepted: normalized, kind: "no_signal" };
  }
  return since !== null && time < since
    ? { accepted: normalized, kind: "before_since" }
    : { accepted: normalized, kind: "candidate" };
}

/** A gap this long starts a new pseudo session (design: 擬似セッション). */
const PSEUDO_SESSION_GAP_MS = 2 * 60 * 60_000;

export interface PseudoSession {
  readonly last_timestamp: string;
  readonly session_id: string;
}

/** The bucket's session with this turn in it, or a new one after a gap. */
export function pseudoSessionWith(
  last: PseudoSession | undefined,
  project: string,
  timestamp: string,
): PseudoSession {
  const time = Date.parse(timestamp);
  if (
    last === undefined ||
    Math.abs(time - Date.parse(last.last_timestamp)) >= PSEUDO_SESSION_GAP_MS
  ) {
    return {
      last_timestamp: timestamp,
      session_id: `pseudo:${project}:${timestamp}`,
    };
  }
  return {
    last_timestamp:
      Date.parse(last.last_timestamp) > time ? last.last_timestamp : timestamp,
    session_id: last.session_id,
  };
}
