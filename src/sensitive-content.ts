import { z } from "zod";
import { compileWhenHot } from "./zod-compile-when-hot.js";

export const SENSITIVE_CONTENT_DETECTED = "SENSITIVE_CONTENT_DETECTED";

export const SensitiveContentBoundarySchema = z.enum([
  "conversation_host_assisted_payload",
  "conversation_provider_payload",
  "host_assisted_payload",
  "jev_merge_payload",
  "provider_distillation_payload",
  "provider_merge_payload",
]);

export const SensitiveContentKindSchema = z.enum([
  "authorization_header",
  "aws_access_key_id",
  "email_address",
  "generic_secret_assignment",
  "github_token",
  "google_api_key",
  "private_key_block",
  "provider_api_key",
  "slack_token",
]);

const SensitiveContentPathSchema = compileWhenHot(
  z
    .string()
    .regex(
      /^\$(?:(?:\.[A-Za-z_][A-Za-z0-9_-]{0,63}|\.\*)|\[(?:0|[1-9][0-9]*)\])*$/u,
      "path must contain only scanner-generated field names and indexes",
    ),
);

export const SensitiveContentFindingSchema = z.strictObject({
  kind: SensitiveContentKindSchema,
  path: SensitiveContentPathSchema,
});

export const SensitiveContentFindingsSchema = compileWhenHot(
  z.array(SensitiveContentFindingSchema).min(1),
);

export type SensitiveContentBoundary = z.infer<
  typeof SensitiveContentBoundarySchema
>;
export type SensitiveContentKind = z.infer<typeof SensitiveContentKindSchema>;
export type SensitiveContentFinding = z.infer<
  typeof SensitiveContentFindingSchema
>;

export interface SensitivePattern {
  readonly kind: SensitiveContentKind;
  readonly pattern: RegExp;
}

/**
 * Deny-list for credentials and non-anonymized identities. Patterns are
 * deliberately conservative because every caller is an external boundary.
 * Conversation redaction reuses these exact patterns (see
 * `conversation-redaction.ts`); the patterns are non-global, so sharing them
 * cannot leak `lastIndex` state between callers.
 */
export const SENSITIVE_PATTERNS: readonly SensitivePattern[] = Object.freeze([
  // Generic `sk-` covers Anthropic, OpenAI, and other provider key formats.
  { kind: "provider_api_key", pattern: /\bsk-[A-Za-z0-9_-]{10,}/u },
  {
    kind: "github_token",
    pattern:
      /\b(?:gh[oprsu]|ghp)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/u,
  },
  { kind: "slack_token", pattern: /xox[abprs]-[A-Za-z0-9-]{10,}/u },
  { kind: "aws_access_key_id", pattern: /\bAKIA[0-9A-Z]{16}\b/u },
  { kind: "google_api_key", pattern: /\bAIza[0-9A-Za-z_-]{35}/u },
  {
    kind: "private_key_block",
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/u,
  },
  {
    kind: "authorization_header",
    pattern: /\bauthorization\s*:\s*(?:bearer|basic)\s+\S+/iu,
  },
  {
    kind: "generic_secret_assignment",
    pattern:
      /\b(?:api[_-]?key|apikey|secret|token|password|credential)s?\s*[:=]\s*["']?[A-Za-z0-9_-]{16,}/iu,
  },
  {
    kind: "email_address",
    pattern:
      /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@(?:(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}|\d{1,3}(?:\.\d{1,3}){3})/u,
  },
]);

/** Scans every string value while returning only safe kind/path metadata. */
export function findSensitiveContent(
  value: unknown,
  path = "$",
): SensitiveContentFinding[] {
  return scanSensitiveContent(value, SensitiveContentPathSchema.parse(path));
}

function scanSensitiveContent(
  value: unknown,
  path: string,
): SensitiveContentFinding[] {
  if (typeof value === "string") {
    return matchingKinds(value).map((kind) => ({ kind, path }));
  }
  if (Array.isArray(value)) {
    return value.flatMap((entry, index) =>
      scanSensitiveContent(entry, `${path}[${String(index)}]`),
    );
  }
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).flatMap(([key, entry]) => {
      const keyKinds = matchingKinds(key);
      const entryPath = fieldPath(path, key, keyKinds);
      return [
        ...keyKinds.map((kind) => ({ kind, path: entryPath })),
        ...scanSensitiveContent(entry, entryPath),
      ];
    });
  }
  return [];
}

/** A content-free rejection shared by every runtime transmission boundary. */
export class SensitiveContentTransmissionError extends Error {
  readonly code = SENSITIVE_CONTENT_DETECTED;
  readonly findings: readonly SensitiveContentFinding[];

  constructor(
    readonly boundary: SensitiveContentBoundary,
    findings: readonly SensitiveContentFinding[],
  ) {
    const parsed = SensitiveContentFindingsSchema.parse(findings);
    super(
      `${SENSITIVE_CONTENT_DETECTED}: ${boundary} contains ${String(
        parsed.length,
      )} sensitive field(s): ${parsed
        .map((finding) => `${finding.kind} at ${finding.path}`)
        .join("; ")}`,
    );
    this.name = "SensitiveContentTransmissionError";
    this.findings = parsed;
  }
}

/** Throws before transmission without retaining or echoing matched values. */
export function assertNoSensitiveContent(
  value: unknown,
  boundary: SensitiveContentBoundary,
): void {
  const findings = findSensitiveContent(value);
  if (findings.length > 0) {
    throw new SensitiveContentTransmissionError(boundary, findings);
  }
}

function matchingKinds(value: string): SensitiveContentKind[] {
  return SENSITIVE_PATTERNS.filter((entry) => entry.pattern.test(value)).map(
    (entry) => entry.kind,
  );
}

function fieldPath(
  parent: string,
  key: string,
  keyKinds: readonly SensitiveContentKind[],
): string {
  const safeKey = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/u.test(key);
  return safeKey && keyKinds.length === 0 ? `${parent}.${key}` : `${parent}.*`;
}
