/* global URL, process */

// M4-AC-029: a store written by this tree (conversation job records,
// conversation evidence, conflicts, cross-store conflicts and links, revision
// links, submission receipts, a revision proposal with empty evidence_ids;
// projection v6) still opens with the previous release. `dist/` seeds the store from synthetic turns through
// host-assisted distillation; a fake `gh` resolves the one repository, so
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
const GLOBAL_KNOWLEDGE_ID = "kn_01ARZ3NDEKTSV4RRFFQ69G5FAW";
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

  // The current CLI first, so the projection on disk is version 6.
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

/**
 * One active rule, then conversation records made the real way: a severity
 * raise on the rule (evidence, a proposal with empty evidence_ids and its
 * link), a new proposed rule, a newer contradiction of it (a conflict), a
 * contradiction of and a link to a global rule (cross-store records), and a
 * purge that withdraws evidence. Every submit leaves a receipt.
 */
async function seed(home) {
  const { RepositoryRegistry, serializeKnowledgeDocument } =
    await dist("experimental.js");
  const { ConversationStore } = await dist("conversation-store.js");
  const { GlobalStore } = await dist("global-store.js");
  const { ConversationJobCoordinator, storageRootJobStores } = await dist(
    "conversation-job-coordinator.js",
  );
  const { parseConversationDistillationConfig } = await dist(
    "conversation-config.js",
  );
  const { CanonicalTransactionStore } = await dist(
    "canonical-transaction-store.js",
  );
  const { HostAssistedConversationService } = await dist(
    "host-assisted-conversation-service.js",
  );
  const registry = new RepositoryRegistry(home);
  const store = await registry.register({
    currentName: REPOSITORY,
    repoId: REPO_ID,
  });
  await mkdir(join(store.absolutePath, "knowledge"), { recursive: true });
  const writeRule = async (directory, repoId, id, rule) => {
    const path = `knowledge/${id}.md`;
    await writeFile(
      join(directory, path),
      serializeKnowledgeDocument(
        path,
        {
          category: "architecture",
          created_at: NOW,
          id,
          repo_id: repoId,
          revision: 1,
          rule,
          schema_version: 1,
          scope: ["backend/**"],
          severity: "should",
          status: "active",
          updated_at: NOW,
        },
        "Synthetic legacy-compatibility fixture.\n",
      ),
    );
  };
  await writeRule(
    store.absolutePath,
    REPO_ID,
    KNOWLEDGE_ID,
    "Keep backend boundaries explicit",
  );
  const global = new GlobalStore(home);
  await global.initialize();
  await writeRule(
    global.reference.absolutePath,
    global.reference.repoId,
    GLOBAL_KNOWLEDGE_ID,
    "Squash commits before merging a branch",
  );

  const config = parseConversationDistillationConfig({
    enabled: true,
    hostAssisted: {
      allowConversationContentTransmission: true,
      // The cross-store rounds compare with a global rule.
      allowGlobalStore: true,
      enabled: true,
    },
    schemaVersion: 1,
  });
  const stores = storageRootJobStores(home, () => registry.listRepositories());
  const coordinator = new ConversationJobCoordinator(stores);
  const conversations = new ConversationStore(home, { followUp: coordinator });
  const service = new HostAssistedConversationService({
    conversations,
    loadConfig: async () => ({ config, present: true, private: true }),
    policies: async () => ({ isDenied: () => false, isExcluded: () => false }),
    stores,
  });
  let submissions = 0;
  const submit = (job, request) => {
    submissions += 1;
    return service.submit({
      job_id: job.job_id,
      lease_generation: job.lease_generation,
      lease_token: job.lease_token,
      submission_id: `legacy-compat-${submissions}`,
      ...request,
    });
  };

  /** Two real sessions saying `text`: the repository threshold, one job. */
  const round = async (name, text, timestamp, candidate, decide) => {
    await conversations.saveUtterances(
      [1, 2].map((index) => ({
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
        session_id: `session-${name}-${index}`,
        session_kind: "real",
        signals: ["correction_keyword"],
        source: "claude-code",
        source_message_id: `message-${name}-${index}`,
        source_origin: "transcript",
        text,
        timestamp,
      })),
      config,
    );
    const report = await coordinator.distill(conversations, {
      config,
      isDenied: () => false,
      isExcluded: () => false,
      limit: 20,
      plan: false,
      scope: "all",
    });
    assert(report.jobs.length === 1, `round ${name} made no job`);
    const prepared = await service.prepare({
      limit: 1,
      target: {
        absolutePath: store.absolutePath,
        kind: "repository",
        repoId: REPO_ID,
      },
    });
    const [job] = prepared.jobs ?? [];
    assert(job?.phase === "extract", `round ${name} prepared no job`);
    const extracted = await submit(job, {
      output: {
        candidates: [
          {
            category: "architecture",
            confidence: 0.8,
            detail: "Synthetic legacy-compatibility candidate.",
            enforcement_hint: { kind: "prose", rationale: "Synthetic." },
            evidence: job.utterances.map((utterance) => ({
              polarity: "supports",
              utterance_id: utterance.id,
            })),
            scope: [],
            severity: "should",
            tags: [],
            ...candidate,
          },
        ],
        skip_reason: null,
      },
      phase: "extract",
    });
    assert(
      extracted.state === "merge_decision_required",
      `round ${name} extract: ${JSON.stringify(extracted)}`,
    );
    const finalized = await submit(job, {
      candidate_set_sha256: extracted.candidate_set_sha256,
      decisions: extracted.candidates.map((entry) => ({
        candidate_id: entry.candidate_id,
        ...decide,
      })),
      finalize_handle: extracted.finalize_handle,
      match_set_digest: extracted.match_set_digest,
      phase: "finalize",
    });
    assert(
      finalized.state === "completed",
      `round ${name} finalize: ${JSON.stringify(finalized)}`,
    );
    return finalized;
  };

  const raised = await round(
    "raise",
    "Keep backend boundaries explicit; this matters a lot.",
    NOW,
    { rule: "Keep backend boundaries explicit" },
    { relation: "same", severity_change: "raise", target_id: KNOWLEDGE_ID },
  );
  assert(raised.revision_proposals.length === 1, "no severity proposal");
  const created = await round(
    "new",
    "Write the test before the implementation, every time.",
    NOW,
    { rule: "Write the test before the implementation" },
    { relation: "different" },
  );
  const [proposed] = created.created_proposed;
  assert(proposed !== undefined, "no proposed rule");
  const contradicted = await round(
    "contradict",
    "Tests may come after the implementation in spikes.",
    "2026-08-10T00:00:00.000Z",
    { rule: "Write the test after the implementation in spikes" },
    { relation: "contradicts", target_id: proposed },
  );
  assert(contradicted.conflicts.length === 1, "no conflict recorded");
  const crossStoreConflict = await round(
    "cross-store-conflict",
    "Never squash; the full history of a branch stays.",
    NOW,
    { rule: "Merge a branch without squash commits" },
    { relation: "contradicts", target_id: GLOBAL_KNOWLEDGE_ID },
  );
  assert(
    crossStoreConflict.cross_store_conflicts?.length === 1,
    "no cross-store conflict recorded",
  );
  const crossStoreLink = await round(
    "cross-store-link",
    "Give release branches one commit per change on merging.",
    NOW,
    { rule: "Squash commits before merging a release branch" },
    { relation: "overlaps", target_id: GLOBAL_KNOWLEDGE_ID },
  );
  assert(
    crossStoreLink.cross_store_links?.length === 1,
    "no cross-store link recorded",
  );
  // Purge stage 4 withdraws the evidence of the severity raise.
  await conversations.purge({ session_id: "session-raise-1" });
  const { domain } = await new CanonicalTransactionStore(
    store.absolutePath,
  ).readSnapshot();
  assert(
    domain.conversationEvidence.some((entry) => entry.status === "withdrawn") &&
      domain.conversationSubmissionReceipts.length === 10 &&
      domain.conversationCrossStoreRelations.length === 2 &&
      domain.conversationRevisionLinks.length === 1 &&
      domain.revisionProposals.some((entry) => entry.evidence_ids.length === 0),
    "seeding missed a conversation record type",
  );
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
