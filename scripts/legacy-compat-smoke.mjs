/* global URL, clearTimeout, process, setTimeout */

// M4-AC-029: a store written by this tree (conversation job records,
// projection v4) still opens with the previous release. The previous
// release, pinned below, is installed from the registry; this tree's
// `dist/` (run `npm run build` first) seeds the store from synthetic
// turns. No network access beyond the npm install, no GitHub credential:
// a fake `gh` resolves the one repository.

import { spawn } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The release before conversation jobs; bump after each release. */
const LEGACY_PACKAGE_SPEC = "@tamat-llc/repo-knowledge-mcp@0.4.4";
const REPOSITORY = "owner/repository";
const REPO_ID = "R_legacy_compat_repository";
const KNOWLEDGE_ID = "kn_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const RULE = "Keep backend boundaries explicit";

const repositoryRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const dist = (name) => import(join(repositoryRoot, "dist", name));

async function main() {
  const packageSpec = process.argv[2] ?? LEGACY_PACKAGE_SPEC;
  const temporaryRoot = await mkdtemp(join(tmpdir(), "rkm-legacy-compat-"));
  try {
    const home = join(temporaryRoot, "home");
    const bin = join(temporaryRoot, "bin");
    const install = join(temporaryRoot, "install");
    await mkdir(home, { mode: 0o700, recursive: true });
    await mkdir(bin, { recursive: true });
    await mkdir(install, { recursive: true });
    await writeFile(join(bin, "gh"), FAKE_GH, "utf8");
    await chmod(join(bin, "gh"), 0o755);
    const env = {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      REPO_KNOWLEDGE_HOME: home,
    };

    const jobs = await seed(home);
    // The current CLI first: it rebuilds the projection at the new version.
    const current = join(repositoryRoot, "dist", "bin.js");
    await expectListed(
      await run(process.execPath, [current, "list", REPOSITORY], env),
    );

    await writeFile(
      join(install, "package.json"),
      `${JSON.stringify({ name: "legacy-compat-smoke", private: true })}\n`,
    );
    await run(
      "npm",
      ["install", "--no-audit", "--no-fund", "--loglevel=error", packageSpec],
      { ...process.env },
      install,
    );
    const legacy = join(install, "node_modules", ".bin", "repo-knowledge");
    const { version } = JSON.parse(
      await readFile(
        join(
          install,
          "node_modules",
          "@tamat-llc",
          "repo-knowledge-mcp",
          "package.json",
        ),
        "utf8",
      ),
    );
    assert(
      packageSpec.endsWith(`@${version}`),
      `installed ${version}, not ${packageSpec}`,
    );
    await expectListed(await run(legacy, ["list", REPOSITORY], env));
    await expectRules(legacy, env, temporaryRoot);

    // And back: the current version still reads its jobs afterwards.
    const status = JSON.parse(
      await run(process.execPath, [current, "conversations", "status"], env),
    );
    assert(
      status.jobs?.pending === jobs,
      `current status lost the jobs: ${JSON.stringify(status.jobs)}`,
    );
    process.stdout.write(
      `${JSON.stringify({ jobs, legacy: packageSpec, ok: true })}\n`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`LEGACY_COMPAT_FAILED: ${message}\n`);
    process.exitCode = 1;
  } finally {
    await rm(temporaryRoot, { force: true, recursive: true });
  }
}

/** One knowledge document and conversation jobs made the real way. */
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
  const repository = await registry.register({
    currentName: REPOSITORY,
    repoId: REPO_ID,
  });
  const root = repository.absolutePath;
  await mkdir(join(root, "events"), { recursive: true });
  await mkdir(join(root, "knowledge"), { recursive: true });
  const now = "2026-08-09T00:00:00.000Z";
  const path = `knowledge/${KNOWLEDGE_ID}.md`;
  await writeFile(
    join(root, path),
    serializeKnowledgeDocument(
      path,
      {
        category: "architecture",
        created_at: now,
        id: KNOWLEDGE_ID,
        repo_id: REPO_ID,
        revision: 1,
        rule: RULE,
        schema_version: 1,
        scope: ["backend/**"],
        severity: "should",
        status: "active",
        updated_at: now,
      },
      "Synthetic legacy-compatibility fixture.\n",
    ),
  );

  const config = parseConversationDistillationConfig({
    enabled: true,
    schemaVersion: 1,
  });
  const project = {
    kind: "repository",
    name_with_owner: REPOSITORY,
    raw_path: "/home/tester/work/repository",
    repo_id: REPO_ID,
  };
  const drafts = ["one", "two"].map((session) => ({
    assistant_context: null,
    detector_version: "detector-v1",
    flags: [],
    human_confidence: "high",
    human_reasons: [],
    project,
    session_id: `session-${session}`,
    session_kind: "real",
    signals: ["correction_keyword"],
    source: "claude-code",
    source_message_id: `message-${session}`,
    source_origin: "transcript",
    text: "Write the test before the implementation, every time.",
    timestamp: now,
  }));
  const store = new ConversationStore(home);
  await store.saveUtterances(drafts, config);
  const coordinator = new ConversationJobCoordinator(
    storageRootJobStores(home, () => registry.listRepositories()),
  );
  const report = await coordinator.distill(store, {
    config,
    isDenied: () => false,
    limit: 20,
    plan: false,
    scope: "all",
  });
  assert(report.jobs.length === 1, "seeding made no conversation job");
  const events = await readFile(
    join(root, "events", "conversation_distillation.jsonl"),
    "utf8",
  );
  assert(events.includes("ConversationDistillJobCreated"), "no job record");
  return report.jobs.length;
}

async function expectListed(stdout) {
  assert(
    stdout.includes(KNOWLEDGE_ID),
    `list did not show the rule: ${stdout}`,
  );
}

async function expectRules(executable, env, cwd) {
  const child = spawn(executable, [], {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "";
  let stderr = "";
  const waiting = new Map();
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
      if (line === "") continue;
      const message = JSON.parse(line);
      waiting.get(message.id)?.(message);
    }
  });
  let nextId = 0;
  const request = (method, params) =>
    new Promise((resolvePromise, rejectPromise) => {
      nextId += 1;
      const id = nextId;
      const timer = setTimeout(
        () => rejectPromise(new Error(`timed out on ${method}: ${stderr}`)),
        15_000,
      );
      waiting.set(id, (message) => {
        clearTimeout(timer);
        resolvePromise(message);
      });
      child.stdin.write(
        `${JSON.stringify({ id, jsonrpc: "2.0", method, params })}\n`,
      );
    });
  try {
    const initialized = await request("initialize", {
      capabilities: {},
      clientInfo: { name: "legacy-compat-smoke", version: "1.0.0" },
      protocolVersion: "2025-06-18",
    });
    assert(initialized.error === undefined, "legacy MCP initialize failed");
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
    );
    const reply = await request("tools/call", {
      arguments: { file_paths: ["backend/api.ts"], repo: REPOSITORY },
      name: "get_rules",
    });
    const result = reply.result ?? {};
    const rules = result.structuredContent?.rules ?? [];
    assert(
      reply.error === undefined &&
        result.isError !== true &&
        rules.some((rule) => rule.id === KNOWLEDGE_ID),
      `legacy get_rules did not return the rule: ${JSON.stringify(reply)}`,
    );
  } finally {
    child.kill();
  }
}

function run(command, args, env, cwd = repositoryRoot) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", rejectPromise);
    child.once("close", (code) => {
      if (code === 0) resolvePromise(stdout);
      else
        rejectPromise(
          new Error(
            `${[command, ...args].join(" ")} exited ${String(code)}: ${stderr}`,
          ),
        );
    });
  });
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

/** Resolves the one repository; anything else fails, so no call goes out. */
const FAKE_GH = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("gh version 0.0.0-legacy-compat\\n");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "status") process.exit(0);
const query = args.find((value) => value.startsWith("query=")) ?? "";
if (args[0] !== "api" || args[1] !== "graphql" || !query.includes("query ResolveRepository")) {
  process.stderr.write("fake gh: unsupported invocation\\n");
  process.exit(1);
}
process.stdout.write(JSON.stringify({ data: { repository: { id: ${JSON.stringify(REPO_ID)}, nameWithOwner: ${JSON.stringify(REPOSITORY)} } } }) + "\\n");
`;

await main();
