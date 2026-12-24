import { readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import type { CommandIo } from "./command-io.js";
import { loadRepoKnowledgeConfig } from "./config.js";
import { createConfiguredProviderAdapter } from "./configured-provider-adapter.js";
import { loadConversationDistillationConfig } from "./conversation-config.js";
import {
  recordConversationGoldenResponses,
  replayConversationGoldenBaseline,
} from "./conversation-golden-baseline.js";
import { recordConversationGroupingResponses } from "./conversation-golden-grouping.js";
import { assertSyntheticConversationFixture } from "./conversation-golden-recording.js";
import { isCiEnvironment } from "./golden-baseline-command.js";
import type { LlmProviderAdapter } from "./llm-provider.js";
import { evaluateConversationProviderTransmission } from "./provider-transmission.js";

const FIXTURE_DIRECTORY = "test/fixtures/golden";
/** The corpus and the recorded responses of each baseline section. */
const DEFAULT_PATHS = {
  distillation: {
    corpus: `${FIXTURE_DIRECTORY}/conversation-corpus.json`,
    recorded: `${FIXTURE_DIRECTORY}/conversation-recorded-responses.json`,
  },
  grouping: {
    corpus: `${FIXTURE_DIRECTORY}/conversation-grouping-corpus.json`,
    recorded: `${FIXTURE_DIRECTORY}/conversation-grouping-recorded-responses.json`,
  },
} as const;
const DEFAULT_ARTIFACT_PATH = `${FIXTURE_DIRECTORY}/conversation-baseline.json`;

const USAGE = [
  "Usage:",
  "  conversation-golden-baseline-cli --check [--directory <fixtures>]",
  "  conversation-golden-baseline-cli --replay [--corpus <corpus.json>] [--recorded <recorded-responses.json>] [--grouping-corpus <corpus.json>] [--grouping-recorded <recorded-responses.json>] [--out <baseline.json>]",
  "  conversation-golden-baseline-cli --record --storage-root <path> [--section distillation|grouping] [--corpus <corpus.json>] [--out <recorded-responses.json>]",
  "",
  "  --check   verify that every conversation-*.json fixture is synthetic and",
  "            holds no home directory path, e-mail address or credential",
  "  --replay  rebuild the baseline from recorded responses; no network access",
  "  --record  send the synthetic corpus of one baseline section (distillation",
  "            unless named) to the provider of llm.mode. Needs the",
  "            conversation consent in the storage root's own settings",
  "            (conversation-distillation.json); refused in CI",
].join("\n");

const ACTIONS = ["--check", "--record", "--replay"] as const;
type Action = (typeof ACTIONS)[number];
/** Which value options each action takes. */
const OPTIONS: Readonly<Record<Action, readonly string[]>> = {
  "--check": ["--directory"],
  "--record": ["--corpus", "--out", "--section", "--storage-root"],
  "--replay": [
    "--corpus",
    "--grouping-corpus",
    "--grouping-recorded",
    "--out",
    "--recorded",
  ],
};

class UsageError extends Error {}

export interface ConversationGoldenBaselineDependencies {
  readonly adapter?: LlmProviderAdapter;
  readonly now?: () => string;
}

export async function runConversationGoldenBaselineCli(
  argv: readonly string[],
  io: CommandIo = process,
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  dependencies: ConversationGoldenBaselineDependencies = {},
): Promise<number> {
  try {
    const { action, values } = parseArguments(argv);
    switch (action) {
      case "--check":
        await checkFixtures(values.get("--directory") ?? FIXTURE_DIRECTORY, io);
        break;
      case "--replay":
        await writeJson(
          values.get("--out") ?? DEFAULT_ARTIFACT_PATH,
          replayConversationGoldenBaseline(
            await readJson(
              values.get("--corpus") ?? DEFAULT_PATHS.distillation.corpus,
            ),
            await readJson(
              values.get("--recorded") ?? DEFAULT_PATHS.distillation.recorded,
            ),
            {
              corpus: await readJson(
                values.get("--grouping-corpus") ??
                  DEFAULT_PATHS.grouping.corpus,
              ),
              recording: await readJson(
                values.get("--grouping-recorded") ??
                  DEFAULT_PATHS.grouping.recorded,
              ),
            },
          ),
          io,
        );
        break;
      case "--record":
        await record(values, io, env, dependencies);
        break;
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof UsageError) {
      io.stderr.write(`${message}\n\n${USAGE}\n`);
      return 2;
    }
    io.stderr.write(`CONVERSATION_GOLDEN_FAILED: ${message}\n`);
    return 1;
  }
}

async function record(
  values: ReadonlyMap<string, string>,
  io: CommandIo,
  env: Readonly<NodeJS.ProcessEnv>,
  dependencies: ConversationGoldenBaselineDependencies,
): Promise<void> {
  if (isCiEnvironment(env)) {
    throw new UsageError(
      "CONVERSATION_GOLDEN_RECORDING_BLOCKED_IN_CI: a provider is never called in CI",
    );
  }
  const storageRoot = values.get("--storage-root");
  // Named, never defaulted: the consent read must be the one the maintainer
  // means to use.
  if (storageRoot === undefined) {
    throw new UsageError("--storage-root is required with --record");
  }
  const section = values.get("--section") ?? "distillation";
  if (section !== "distillation" && section !== "grouping") {
    throw new UsageError("--section must be distillation or grouping");
  }
  const configPath = join(resolve(storageRoot), "config.json");
  const corpus = await readJson(
    values.get("--corpus") ?? DEFAULT_PATHS[section].corpus,
  );
  const config = await loadRepoKnowledgeConfig(configPath);
  const authorize = async () => {
    const decision = evaluateConversationProviderTransmission(
      await loadRepoKnowledgeConfig(configPath),
      await loadConversationDistillationConfig(resolve(storageRoot), {
        tightenPermissions: false,
      }),
    );
    if (!decision.allowed) {
      throw new UsageError(
        `CONVERSATION_TRANSMISSION_CONSENT_REQUIRED: nothing more was sent; set ${decision.missing_settings.join(", ")}`,
      );
    }
    if (decision.mode !== config.llm.mode) {
      throw new UsageError("llm.mode changed during the recording");
    }
  };
  const recordResponses =
    section === "grouping"
      ? recordConversationGroupingResponses
      : recordConversationGoldenResponses;
  const recording = await recordResponses({
    adapter: dependencies.adapter ?? createConfiguredProviderAdapter(config),
    authorize,
    corpus,
    now: dependencies.now ?? (() => new Date().toISOString()),
  });
  await writeJson(
    values.get("--out") ?? DEFAULT_PATHS[section].recorded,
    recording,
    io,
  );
}

async function checkFixtures(directory: string, io: CommandIo): Promise<void> {
  const names = (await readdir(resolve(directory)))
    .filter((name) => /^conversation-.*\.json$/u.test(name))
    .sort();
  if (names.length === 0) {
    throw new Error(`no conversation-*.json fixture in ${directory}`);
  }
  for (const name of names) {
    try {
      assertSyntheticConversationFixture(await readJson(join(directory, name)));
    } catch (error) {
      throw new Error(`${name}: ${String(error)}`, { cause: error });
    }
  }
  io.stdout.write(`${String(names.length)} conversation fixtures checked\n`);
}

function parseArguments(argv: readonly string[]): {
  readonly action: Action;
  readonly values: ReadonlyMap<string, string>;
} {
  const actions = ACTIONS.filter((action) => argv.includes(action));
  const [action] = actions;
  if (action === undefined || actions.length > 1) {
    throw new UsageError(
      "exactly one of --check, --record or --replay is required",
    );
  }
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument === action) continue;
    if (!OPTIONS[action].includes(argument)) {
      throw new UsageError(`${argument} does not apply to ${action}`);
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new UsageError(`${argument} requires a value`);
    }
    values.set(argument, value);
    index += 1;
  }
  return { action, values };
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(resolve(path), "utf8")) as unknown;
}

async function writeJson(
  path: string,
  value: unknown,
  io: CommandIo,
): Promise<void> {
  await writeFile(resolve(path), `${JSON.stringify(value, null, 2)}\n`, "utf8");
  io.stderr.write(`written to ${resolve(path)}\n`);
}
