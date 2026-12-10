/* global URL, process */

// M4-AC-029: a store written by this tree (conversation job records,
// projection v4) still opens with the previous release. `dist/` seeds the
// store from synthetic turns; a fake `gh` resolves the one repository, so
// nothing but the npm install of the pinned release reaches the network.

import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

/** The release before conversation jobs; bump after each release. */
const LEGACY = "@tamat-llc/repo-knowledge-mcp@0.4.4";
const REPOSITORY = "owner/repository";
const REPO_ID = "R_legacy_compat_repository";
const KNOWLEDGE_ID = "kn_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const NOW = "2026-08-09T00:00:00.000Z";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const dist = (name) => import(join(root, "dist", name));
const run = promisify(execFile);

const temporary = await mkdtemp(join(tmpdir(), "rkm-legacy-compat-"));
try {
  const home = join(temporary, "home");
  const bin = join(temporary, "bin");
  await mkdir(home, { mode: 0o700 });
  await mkdir(bin);
  await writeFile(join(bin, "gh"), FAKE_GH());
  await chmod(join(bin, "gh"), 0o755);
  const env = {
    ...process.env,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    REPO_KNOWLEDGE_HOME: home,
  };
  await seed(home);

  // The current CLI first, so the projection on disk is version 4.
  const current = join(root, "dist", "bin.js");
  await expectListed(process.execPath, [current], env);

  // No lockfile ships with the release, so its dependencies resolve fresh:
  // install without their lifecycle scripts, then build only the native
  // module the CLI needs, as the checks job builds the approved ones.
  await run("npm", [
    "install",
    "--prefix",
    temporary,
    "--no-save",
    "--ignore-scripts",
    LEGACY,
  ]);
  await run("npm", ["rebuild", "--prefix", temporary, "better-sqlite3"]);
  const legacy = join(temporary, "node_modules", ".bin", "repo-knowledge");
  await expectListed(legacy, [], env);
  await expectRules(legacy, env);
  process.stdout.write(`${JSON.stringify({ legacy: LEGACY, ok: true })}\n`);
} catch (error) {
  process.stderr.write(`LEGACY_COMPAT_FAILED: ${error?.message ?? error}\n`);
  process.exitCode = 1;
} finally {
  await rm(temporary, { force: true, recursive: true });
}

/** One active rule, and one conversation job made the real way. */
async function seed(home) {
  const { RepositoryRegistry, serializeKnowledgeDocument } =
    await dist("experimental.js");
  const { ConversationStore } = await dist("conversation-store.js");
  const { ConversationJobCoordinator, storageRootJobStores } = await dist(
    "conversation-job-coordinator.js",
  );
  const { parseConversationDistillationConfig } = await dist(
    "conversation-config.js",
  );
  const registry = new RepositoryRegistry(home);
  const store = await registry.register({
    currentName: REPOSITORY,
    repoId: REPO_ID,
  });
  const path = `knowledge/${KNOWLEDGE_ID}.md`;
  await mkdir(join(store.absolutePath, "knowledge"), { recursive: true });
  await writeFile(
    join(store.absolutePath, path),
    serializeKnowledgeDocument(
      path,
      {
        category: "architecture",
        created_at: NOW,
        id: KNOWLEDGE_ID,
        repo_id: REPO_ID,
        revision: 1,
        rule: "Keep backend boundaries explicit",
        schema_version: 1,
        scope: ["backend/**"],
        severity: "should",
        status: "active",
        updated_at: NOW,
      },
      "Synthetic legacy-compatibility fixture.\n",
    ),
  );

  const config = parseConversationDistillationConfig({
    enabled: true,
    schemaVersion: 1,
  });
  const conversations = new ConversationStore(home);
  // Two real sessions: the repository threshold, so one job is created.
  await conversations.saveUtterances(
    ["one", "two"].map((session) => ({
      assistant_context: null,
      detector_version: "detector-v1",
      flags: [],
      human_confidence: "high",
      human_reasons: [],
      project: {
        kind: "repository",
        name_with_owner: REPOSITORY,
        raw_path: "/home/tester/work/repository",
        repo_id: REPO_ID,
      },
      session_id: `session-${session}`,
      session_kind: "real",
      signals: ["correction_keyword"],
      source: "claude-code",
      source_message_id: `message-${session}`,
      source_origin: "transcript",
      text: "Write the test before the implementation, every time.",
      timestamp: NOW,
    })),
    config,
  );
  const report = await new ConversationJobCoordinator(
    storageRootJobStores(home, () => registry.listRepositories()),
  ).distill(conversations, {
    config,
    isDenied: () => false,
    isExcluded: () => false,
    limit: 20,
    plan: false,
    scope: "all",
  });
  assert(report.jobs.length === 1, "seeding made no conversation job");
}

async function expectListed(command, args, env) {
  const { stdout } = await run(command, [...args, "list", REPOSITORY], {
    cwd: temporary,
    env,
  });
  assert(
    stdout.includes(KNOWLEDGE_ID),
    `list did not show the rule: ${stdout}`,
  );
}

async function expectRules(command, env) {
  const client = new Client({ name: "legacy-compat-smoke", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({ command, cwd: temporary, env }),
  );
  try {
    const result = await client.callTool({
      arguments: { file_paths: ["backend/api.ts"], repo: REPOSITORY },
      name: "get_rules",
    });
    const rules = result.structuredContent?.rules ?? [];
    assert(
      result.isError !== true && rules.some((rule) => rule.id === KNOWLEDGE_ID),
      `legacy get_rules did not return the rule: ${JSON.stringify(result)}`,
    );
  } finally {
    await client.close();
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

/** Resolves the one repository; anything else fails, so no call goes out. */
function FAKE_GH() {
  const reply = JSON.stringify({
    data: { repository: { id: REPO_ID, nameWithOwner: REPOSITORY } },
  });
  return `#!/usr/bin/env node
const [command, sub, ...rest] = process.argv.slice(2);
if (command === "--version") { process.stdout.write("gh version 0.0.0-fake\\n"); process.exit(0); }
if (command === "auth" && sub === "status") process.exit(0);
if (command !== "api" || sub !== "graphql" || !rest.some((value) => value.includes("query ResolveRepository"))) process.exit(1);
process.stdout.write(${JSON.stringify(reply)} + "\\n");
`;
}
