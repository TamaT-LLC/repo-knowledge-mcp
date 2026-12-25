import { z } from "zod";

import { sha256Jcs } from "./canonical.js";
import {
  redactConversationText,
  type ConversationRedactionKind,
} from "./conversation-redaction.js";
import {
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  Sha256DigestSchema,
} from "./domain-schemas.js";
import type {
  LlmProviderAdapter,
  StructuredCompletionRequest,
  StructuredCompletionResponse,
} from "./llm-provider.js";
import { addCustomIssue } from "./zod-issues.js";

/** What every section of the conversation golden baseline is recorded with. */

/** `provider` of responses written by hand, never produced by a model. */
export const FIXTURE_REPLAY_PROVIDER = "fixture-replay";

export type ConversationGoldenErrorCode =
  | "CONVERSATION_GOLDEN_CORPUS_INVALID"
  | "CONVERSATION_GOLDEN_FIXTURE_NOT_SYNTHETIC"
  | "CONVERSATION_GOLDEN_RECORDING_STALE"
  | "CONVERSATION_GOLDEN_RESPONSE_INVALID"
  | "CONVERSATION_GOLDEN_RESPONSE_MISSING";

export class ConversationGoldenError extends Error {
  constructor(
    readonly code: ConversationGoldenErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "ConversationGoldenError";
  }
}

export const RecordingSourceSchema = z.enum([
  "fixture_replay",
  "live_measurement",
]);

export const RecordingIdentityShape = {
  model: NonEmptyStringSchema,
  provider: NonEmptyStringSchema,
};

/** Hand-written responses must say so, and measured ones must not. */
export function checkRecordingSource(
  context: z.core.ParsePayload<{
    readonly provenance: { readonly provider: string };
    readonly source: z.infer<typeof RecordingSourceSchema>;
  }>,
): void {
  const { provenance, source } = context.value;
  if (
    (source === "fixture_replay") !==
    (provenance.provider === FIXTURE_REPLAY_PROVIDER)
  ) {
    addCustomIssue(context, {
      message: `source fixture_replay and provider ${FIXTURE_REPLAY_PROVIDER} belong together`,
      path: ["source"],
    });
  }
}

export const ConversationGoldenRecordingSchema = z
  .strictObject({
    corpus_id: NonEmptyStringSchema,
    /** By case ID: the parsed answer to that case's request. */
    outputs: z.record(NonEmptyStringSchema, z.unknown()),
    provenance: z.strictObject(RecordingIdentityShape),
    recorded_at: IsoDateTimeSchema,
    /** Binds the answers to the exact prompts, schemas and inputs. */
    requests_digest: Sha256DigestSchema,
    schema_version: z.literal(1),
    source: RecordingSourceSchema,
    synthetic: z.literal(true),
  })
  .check(checkRecordingSource);
export type ConversationGoldenRecording = z.infer<
  typeof ConversationGoldenRecordingSchema
>;

function readRecordedOutput<T>(caseId: string, read: () => T): T {
  try {
    return read();
  } catch {
    // The parser's message can quote a model's own text: name the case only.
    throw new ConversationGoldenError(
      "CONVERSATION_GOLDEN_RESPONSE_INVALID",
      `the response for case ${caseId} is not a valid answer`,
    );
  }
}

export function goldenDigestOf(value: unknown): string {
  return `sha256:${sha256Jcs(value)}`;
}

interface ConversationFixtureFinding {
  readonly kind: ConversationRedactionKind;
  readonly path: string;
}

/**
 * Refuses a fixture that does not declare itself synthetic or that holds
 * anything the masking rules would replace: a home directory path, an
 * e-mail address, a credential. Reports paths and kinds, never values.
 */
export function assertSyntheticConversationFixture(value: unknown): void {
  if (
    typeof value !== "object" ||
    value === null ||
    (value as { synthetic?: unknown }).synthetic !== true
  ) {
    throw new ConversationGoldenError(
      "CONVERSATION_GOLDEN_FIXTURE_NOT_SYNTHETIC",
      "a conversation golden fixture must set synthetic: true",
    );
  }
  const findings = findUnmaskedContent(value, "$");
  if (findings.length > 0) {
    throw new ConversationGoldenError(
      "CONVERSATION_GOLDEN_FIXTURE_NOT_SYNTHETIC",
      `the fixture holds content that masking would replace: ${findings
        .map((finding) => `${finding.kind} at ${finding.path}`)
        .join("; ")}`,
    );
  }
}

function findUnmaskedContent(
  value: unknown,
  path: string,
): ConversationFixtureFinding[] {
  if (typeof value === "string") {
    // The fixtures' own digests look like long tokens.
    if (Sha256DigestSchema.safeParse(value).success) return [];
    return redactConversationText(value).redactions.map(({ kind }) => ({
      kind,
      path,
    }));
  }
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, entry], index) => {
    const inKey = findUnmaskedContent(key, `${path}.<key ${String(index)}>`);
    return [
      ...inKey,
      ...findUnmaskedContent(
        entry,
        inKey.length > 0 ? `${path}.<key ${String(index)}>` : `${path}.${key}`,
      ),
    ];
  });
}

/** A request of a golden case and how its answer is read. */
export interface GoldenRequest<Output> {
  /** What the answer is recorded under. */
  readonly key: string;
  /** Reads a committed answer. */
  readonly parse: (value: unknown) => Output;
  /** Reads a provider's text. */
  readonly parseText: (outputText: string) => Output;
  readonly request: StructuredCompletionRequest;
}

/** The committed answer to a request. */
export function recordedOutput<T>(
  recording: ConversationGoldenRecording,
  { key, parse }: Pick<GoldenRequest<T>, "key" | "parse">,
): T {
  if (!Object.hasOwn(recording.outputs, key)) {
    throw new ConversationGoldenError(
      "CONVERSATION_GOLDEN_RESPONSE_MISSING",
      `no recorded response for case ${key}`,
    );
  }
  return readRecordedOutput(key, () => parse(recording.outputs[key]));
}

/** Refuses answers to other prompts, schemas or inputs. */
export function assertRecordedRequests(
  recording: ConversationGoldenRecording,
  requestsDigest: string,
): void {
  if (recording.requests_digest !== requestsDigest) {
    throw new ConversationGoldenError(
      "CONVERSATION_GOLDEN_RECORDING_STALE",
      `the responses answer other requests; the current requests_digest is ${requestsDigest}`,
    );
  }
}

export interface ConversationGoldenRecorderOptions {
  readonly adapter: LlmProviderAdapter;
  /** Decides the transmission; runs again before each request. */
  readonly authorize: () => Promise<void>;
  readonly now: () => string;
}

/** Sends golden requests to a provider and keeps the answers to commit. */
export class ConversationGoldenRecorder {
  readonly #options: ConversationGoldenRecorderOptions;
  readonly #outputs: Record<string, unknown> = {};
  #identity: Pick<StructuredCompletionResponse, "model" | "provider"> | null =
    null;

  constructor(options: ConversationGoldenRecorderOptions) {
    this.#options = options;
  }

  async ask<T>({ key, parseText, request }: GoldenRequest<T>): Promise<T> {
    await this.#options.authorize();
    const response = await this.#options.adapter.completeStructured(request);
    if (
      this.#identity !== null &&
      (this.#identity.model !== response.model ||
        this.#identity.provider !== response.provider)
    ) {
      throw new ConversationGoldenError(
        "CONVERSATION_GOLDEN_RESPONSE_INVALID",
        "every response must come from one provider and model",
      );
    }
    this.#identity = { model: response.model, provider: response.provider };
    const output = readRecordedOutput(key, () =>
      parseText(response.outputText),
    );
    this.#outputs[key] = output;
    return output;
  }

  finish(
    corpusId: string,
    requestsDigest: string,
  ): ConversationGoldenRecording {
    const recording = ConversationGoldenRecordingSchema.parse({
      corpus_id: corpusId,
      outputs: this.#outputs,
      provenance: this.#identity,
      recorded_at: this.#options.now(),
      requests_digest: requestsDigest,
      schema_version: 1,
      source: "live_measurement",
      synthetic: true,
    });
    assertSyntheticConversationFixture(recording);
    return recording;
  }
}
