import type { CommandIo } from "./command-io.js";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import {
  buildUnreadableConversationInputOutcome,
  runConversationQualityGate,
  type ConversationQualityGateRunOutcome,
} from "./conversation-quality-gate.js";
import { loadDistillationPrompt } from "./distillation-prompt.js";
import { TrustConfigSchema } from "./domain-schemas.js";
import {
  buildUnreadableInputOutcome,
  runQualityGate,
  type QualityGateRunOutcome,
} from "./quality-gate-runner.js";

const USAGE = [
  "Usage:",
  "  quality-gate-cli [--artifact <baseline.json>] [--thresholds <thresholds.json>]",
  "                   [--corpus <corpus.json>] [--recorded <recorded-predictions.json>]",
  "                   [--prompt <distill.md>] [--trust <trust.json>]",
  "  quality-gate-cli --conversation [--artifact <baseline.json>] [--thresholds <thresholds.json>]",
  "                   [--corpus <corpus.json>] [--recorded <recorded-responses.json>]",
  "                   [--grouping-corpus <corpus.json>] [--grouping-recorded <recorded-responses.json>]",
  "",
  "Runs the offline M2 quality gate from recorded predictions only, or with",
  "--conversation the one for conversation distillation. No network",
  "access and no provider credential is required. The machine-readable report",
  "is always written to stdout.",
  "",
  "Exit codes:",
  "  0  every metric is at or above its reviewed minimum",
  "  1  at least one metric dropped below its minimum",
  "  2  integrity failure (invalid input, baseline mismatch, fixture drift)",
].join("\n");

const DEFAULT_PROMPT_PATH = "prompts/distill.md";
const DEFAULT_REVIEW_PATHS: GateInputPaths = {
  artifactPath: "test/fixtures/golden/m2-provider-baseline.json",
  corpusPath: "test/fixtures/golden/m2-anonymized-corpus.json",
  recordedPath: "test/fixtures/golden/m2-recorded-predictions.json",
  thresholdsPath: "test/fixtures/golden/m2-quality-thresholds.json",
};
const DEFAULT_CONVERSATION_PATHS: GateInputPaths = {
  artifactPath: "test/fixtures/golden/conversation-baseline.json",
  corpusPath: "test/fixtures/golden/conversation-corpus.json",
  recordedPath: "test/fixtures/golden/conversation-recorded-responses.json",
  thresholdsPath: "test/fixtures/golden/conversation-quality-thresholds.json",
};
const DEFAULT_GROUPING_CORPUS_PATH =
  "test/fixtures/golden/conversation-grouping-corpus.json";
const DEFAULT_GROUPING_RECORDED_PATH =
  "test/fixtures/golden/conversation-grouping-recorded-responses.json";
const USAGE_EXIT_CODE = 2;

interface GateInputPaths {
  readonly artifactPath: string;
  readonly corpusPath: string;
  readonly recordedPath: string;
  readonly thresholdsPath: string;
}

interface ParsedArguments extends GateInputPaths {
  readonly conversation: boolean;
  readonly groupingCorpusPath: string;
  readonly groupingRecordedPath: string;
  readonly promptPath: string;
  readonly trustPath?: string;
}

class UsageError extends Error {}

export async function runQualityGateCli(
  argv: readonly string[],
  io: CommandIo = process,
): Promise<number> {
  let outcome: ConversationQualityGateRunOutcome | QualityGateRunOutcome;
  let conversation = false;
  try {
    const parsed = parseArguments(argv);
    ({ conversation } = parsed);
    outcome = await runParsedQualityGate(parsed);
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr.write(`${error.message}\n\n${USAGE}\n`);
      return USAGE_EXIT_CODE;
    }
    const detail = error instanceof Error ? error.message : String(error);
    outcome = conversation
      ? buildUnreadableConversationInputOutcome(detail)
      : buildUnreadableInputOutcome(detail);
  }
  io.stdout.write(`${JSON.stringify(outcome.report, null, 2)}\n`);
  return outcome.exitCode;
}

async function runParsedQualityGate(
  parsed: ParsedArguments,
): Promise<ConversationQualityGateRunOutcome | QualityGateRunOutcome> {
  const [artifact, corpus, recordedPredictions, thresholds] = await Promise.all(
    [
      readJson(parsed.artifactPath),
      readJson(parsed.corpusPath),
      readJson(parsed.recordedPath),
      readJson(parsed.thresholdsPath),
    ],
  );
  if (parsed.conversation) {
    return runConversationQualityGate({
      artifact,
      corpus,
      grouping: {
        corpus: await readJson(parsed.groupingCorpusPath),
        recording: await readJson(parsed.groupingRecordedPath),
      },
      recordedResponses: recordedPredictions,
      thresholds,
    });
  }
  const prompt = await loadDistillationPrompt(resolve(parsed.promptPath));
  const trust = TrustConfigSchema.safeParse(
    parsed.trustPath === undefined ? {} : await readJson(parsed.trustPath),
  );
  if (!trust.success) {
    const detail = trust.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    // Invalid file contents retain the JSON failure report on stdout.
    throw new TypeError(`trust configuration failed validation: ${detail}`);
  }
  return runQualityGate({
    artifact,
    corpus,
    prompt,
    recordedPredictions,
    thresholds,
    trust: trust.data,
  });
}

function parseArguments(argv: readonly string[]): ParsedArguments {
  const conversation = argv.includes("--conversation");
  const paths: { -readonly [Key in keyof GateInputPaths]: string } = {
    ...(conversation ? DEFAULT_CONVERSATION_PATHS : DEFAULT_REVIEW_PATHS),
  };
  let groupingCorpusPath: string | undefined;
  let groupingRecordedPath: string | undefined;
  let promptPath: string | undefined;
  let trustPath: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    switch (argument) {
      case "--conversation":
        break;
      case "--artifact":
        paths.artifactPath = requireValue(argv, index, argument);
        index += 1;
        break;
      case "--corpus":
        paths.corpusPath = requireValue(argv, index, argument);
        index += 1;
        break;
      case "--grouping-corpus":
        groupingCorpusPath = requireValue(argv, index, argument);
        index += 1;
        break;
      case "--grouping-recorded":
        groupingRecordedPath = requireValue(argv, index, argument);
        index += 1;
        break;
      case "--prompt":
        promptPath = requireValue(argv, index, argument);
        index += 1;
        break;
      case "--recorded":
        paths.recordedPath = requireValue(argv, index, argument);
        index += 1;
        break;
      case "--thresholds":
        paths.thresholdsPath = requireValue(argv, index, argument);
        index += 1;
        break;
      case "--trust":
        trustPath = requireValue(argv, index, argument);
        index += 1;
        break;
      default:
        throw new UsageError(`unknown argument ${argument}`);
    }
  }
  if (conversation && (promptPath ?? trustPath) !== undefined) {
    throw new UsageError(
      "--prompt and --trust do not apply to --conversation: its prompts are part of the package",
    );
  }
  if (
    !conversation &&
    (groupingCorpusPath ?? groupingRecordedPath) !== undefined
  ) {
    throw new UsageError(
      "--grouping-corpus and --grouping-recorded need --conversation",
    );
  }
  return {
    ...paths,
    conversation,
    groupingCorpusPath: groupingCorpusPath ?? DEFAULT_GROUPING_CORPUS_PATH,
    groupingRecordedPath:
      groupingRecordedPath ?? DEFAULT_GROUPING_RECORDED_PATH,
    promptPath: promptPath ?? DEFAULT_PROMPT_PATH,
    ...(trustPath === undefined ? {} : { trustPath }),
  };
}

function requireValue(
  argv: readonly string[],
  index: number,
  argument: string,
): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new UsageError(`${argument} requires a value`);
  }
  return value;
}

async function readJson(path: string): Promise<unknown> {
  const resolvedPath = resolve(path);
  const content = await readFile(resolvedPath, "utf8");
  try {
    return JSON.parse(content) as unknown;
  } catch (cause) {
    throw new Error(`Invalid JSON in ${resolvedPath}: ${String(cause)}`, {
      cause,
    });
  }
}
