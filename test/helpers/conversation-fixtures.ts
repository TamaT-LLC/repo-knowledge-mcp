import { createHash } from "node:crypto";

import type { UtteranceRecord } from "../../src/conversation-records.js";

/** Synthetic projects; no real paths, names, or IDs. */
export const PROJECTS = {
  appRepository: {
    kind: "repository",
    name_with_owner: "octo/app",
    path: "~/work/app",
    path_prefix_hmacs: [hex("app-1"), hex("app-2")].sort(),
    repo_id: "R_app",
  },
  libRepository: {
    kind: "repository",
    name_with_owner: "octo/lib",
    path: "~/work/lib",
    path_prefix_hmacs: [hex("lib-1"), hex("lib-2")].sort(),
    repo_id: "R_lib",
  },
  scratch: {
    kind: "no_repository",
    name_with_owner: null,
    path: "~/scratch",
    path_prefix_hmacs: [hex("scratch-1")],
    repo_id: null,
  },
  notes: {
    kind: "no_repository",
    name_with_owner: null,
    path: "~/notes",
    path_prefix_hmacs: [hex("notes-1")],
    repo_id: null,
  },
  unregistered: {
    kind: "unregistered",
    name_with_owner: "octo/other",
    path: "~/work/other",
    path_prefix_hmacs: [hex("other-1")],
    repo_id: null,
  },
  unresolved: {
    kind: "unresolved",
    name_with_owner: null,
    path: null,
    path_prefix_hmacs: [],
    repo_id: null,
  },
} as const satisfies Record<string, UtteranceRecord["project"]>;

export function hex(label: string, length = 32): string {
  return createHash("sha256").update(label).digest("hex").slice(0, length);
}

export const BASE_TIME = Date.parse("2026-11-01T00:00:00.000Z");

/** Minutes after {@link BASE_TIME}, as an ISO timestamp. */
export function at(minutes: number): string {
  return new Date(BASE_TIME + minutes * 60_000).toISOString();
}

let counter = 0;

/** A stored, already-masked synthetic utterance. */
export function utterance(
  overrides: Partial<UtteranceRecord> & { readonly label?: string } = {},
): UtteranceRecord {
  counter += 1;
  const { label = `u${String(counter)}`, ...rest } = overrides;
  const text = rest.text ?? "テストを必ず先に書いてから実装してください";
  return {
    type: "utterance",
    utterance_id: `utt_${hex(`utterance:${label}`)}`,
    source: "claude-code",
    source_origin: "transcript",
    session_id: "session-a",
    session_kind: "real",
    timestamp: at(0),
    project: PROJECTS.appRepository,
    text,
    text_digest: `sha256:${hex(`text:${text}`, 64)}`,
    context: null,
    signals: ["correction_keyword"],
    human_confidence: "high",
    human_reasons: [],
    redactions: [],
    flags: [],
    detector_version: "detector-v1",
    masking_version: "masking-v1",
    ...rest,
  };
}
