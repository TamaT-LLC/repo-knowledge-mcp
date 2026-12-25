import { describe, expect, it } from "vitest";

import {
  type ConversationDistillationConfig,
  parseConversationDistillationConfig,
} from "../src/conversation-config.js";
import {
  type ClusterPlan,
  conversationDistillationKey,
  countedMembers,
  decideStore,
  MAX_CONVERSATION_JOB_ATTEMPTS,
  type PlanContext,
  planCluster,
  projectKeyOf,
} from "../src/conversation-job-planner.js";
import type { ConversationDistillJob } from "../src/conversation-job-state.js";
import { ConversationKey } from "../src/conversation-key.js";
import type { UtteranceRecord } from "../src/conversation-records.js";
import { GLOBAL_STORE_ID } from "../src/global-always-return.js";
import { at, PROJECTS, utterance } from "./helpers/conversation-fixtures.js";

const KEY = new ConversationKey(Buffer.alloc(32, 7));
const CLUSTER = `cl_${"a".repeat(32)}`;

function config(overrides: Record<string, unknown> = {}) {
  return parseConversationDistillationConfig({
    enabled: true,
    schemaVersion: 1,
    ...overrides,
  });
}

function context(overrides: Partial<PlanContext> = {}): PlanContext {
  return {
    config: config(),
    isDenied: () => false,
    isExcluded: () => false,
    isRegistered: () => true,
    jobs: [],
    key: KEY,
    ...overrides,
  };
}

/** One utterance per named session, `minutes` apart. */
function sessions(
  count: number,
  change: Partial<UtteranceRecord> = {},
  minutes = 60,
): UtteranceRecord[] {
  return Array.from({ length: count }, (_, index) =>
    utterance({
      session_id: `session-${String(index)}`,
      timestamp: at(index * minutes),
      ...change,
    }),
  );
}

function plan(
  members: readonly UtteranceRecord[],
  overrides: Partial<PlanContext> = {},
): ClusterPlan {
  return planCluster(CLUSTER, members, context(overrides));
}

function created(plan: ClusterPlan) {
  if (plan.action !== "create")
    throw new Error(`expected create: ${plan.action}`);
  return plan.job;
}

describe("thresholds (design: 閾値)", () => {
  it.each<[string, UtteranceRecord[], boolean]>([
    ["M4-AC-009: one repository session", sessions(1), false],
    ["two repository sessions", sessions(2), true],
    [
      "one session with explicit_future and after_reject",
      sessions(1, { signals: ["explicit_future", "after_reject"] }),
      true,
    ],
    [
      "one session with explicit_future and repeated_instruction",
      sessions(1, { signals: ["explicit_future", "repeated_instruction"] }),
      true,
    ],
    [
      "one session with explicit_future only",
      sessions(1, { signals: ["explicit_future"] }),
      false,
    ],
    [
      "one session with the signals split over two utterances",
      [
        utterance({ signals: ["explicit_future"] }),
        utterance({ signals: ["after_reject"], timestamp: at(5) }),
      ],
      true,
    ],
    [
      "M4-AC-033: two pseudo sessions only",
      sessions(2, { session_kind: "pseudo" }),
      false,
    ],
    [
      "M4-AC-033: a strong pseudo session only",
      sessions(1, {
        session_kind: "pseudo",
        signals: ["explicit_future", "after_reject"],
      }),
      false,
    ],
    [
      "a real and a pseudo session far apart",
      [
        utterance({ session_id: "real" }),
        utterance({
          session_id: "pseudo",
          session_kind: "pseudo",
          timestamp: at(11),
        }),
      ],
      true,
    ],
  ])("%s → %s", (_name, members, expected) => {
    expect(plan(members).action).toBe(expected ? "create" : "hold");
  });

  it.each<[string, number, boolean]>([
    ["exactly 10 minutes from a real session is not counted", 10, false],
    ["just over 10 minutes from a real session is counted", 10.001, true],
  ])("a pseudo-session utterance %s", (_name, minutes, counted) => {
    const members = [
      utterance({ session_id: "real" }),
      utterance({
        session_id: "pseudo",
        session_kind: "pseudo",
        timestamp: at(minutes),
      }),
    ];
    expect(countedMembers(members, KEY)).toHaveLength(counted ? 2 : 1);
    expect(plan(members).action).toBe(counted ? "create" : "hold");
  });

  it.each<[string, number, boolean]>([
    ["exactly 10 minutes before a real session is not counted", 10, false],
    ["just over 10 minutes before a real session is counted", 10.001, true],
  ])("a pseudo-session utterance %s", (_name, minutes, counted) => {
    const members = [
      utterance({ session_id: "real", timestamp: at(minutes) }),
      utterance({ session_id: "pseudo", session_kind: "pseudo" }),
    ];
    expect(countedMembers(members, KEY)).toHaveLength(counted ? 2 : 1);
  });

  it("finds the nearest real session among many in any order", () => {
    const real = [30, 0, 60, 45, 15].map((minutes, index) =>
      utterance({ session_id: `real-${index}`, timestamp: at(minutes) }),
    );
    const pseudo = [7, 22.5, 38, 52.4, 69, 70.001].map((minutes, index) =>
      utterance({
        session_id: `pseudo-${index}`,
        session_kind: "pseudo",
        timestamp: at(minutes),
      }),
    );
    const counted = countedMembers([...pseudo, ...real], KEY)
      .filter((member) => !member.real)
      .map((member) => member.record.session_id);
    expect(counted).toEqual(["pseudo-5"]);
  });

  it("counts 20,000 members without comparing every pair", () => {
    const members = Array.from({ length: 20_000 }, (_, index) =>
      utterance({
        session_id: `s-${index}`,
        session_kind: index % 2 === 0 ? "real" : "pseudo",
        timestamp: at(index * 7),
      }),
    );
    const started = performance.now();
    expect(countedMembers(members, KEY)).toHaveLength(10_000);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("counts a pseudo session near a real one of another project", () => {
    const members = [
      utterance({ project: PROJECTS.scratch, session_id: "real" }),
      utterance({
        project: PROJECTS.notes,
        session_id: "pseudo",
        session_kind: "pseudo",
        timestamp: at(1),
      }),
    ];
    expect(countedMembers(members, KEY)).toHaveLength(2);
  });

  it.each<[string, UtteranceRecord[], boolean]>([
    [
      "two projects, three sessions",
      [
        ...sessions(2),
        utterance({ project: PROJECTS.scratch, session_id: "x" }),
      ],
      true,
    ],
    [
      "two projects, two sessions",
      [
        utterance({ session_id: "a" }),
        utterance({ project: PROJECTS.scratch, session_id: "b" }),
      ],
      false,
    ],
    [
      "no_repository only, three sessions",
      sessions(3, { project: PROJECTS.scratch }),
      true,
    ],
    [
      "no_repository only, two sessions",
      sessions(2, { project: PROJECTS.scratch }),
      false,
    ],
    [
      "two no_repository projects, three sessions",
      [
        ...sessions(2, { project: PROJECTS.scratch }),
        utterance({ project: PROJECTS.notes, session_id: "n" }),
      ],
      true,
    ],
  ])("global: %s → %s", (_name, members, expected) => {
    const result = plan(members);
    expect(result.action).toBe(expected ? "create" : "hold");
    if (result.action === "hold") expect(result.store_id).toBe(GLOBAL_STORE_ID);
  });

  it("takes the numbers from the configuration", () => {
    const strict = config({ thresholds: { repository: { minSessions: 3 } } });
    expect(plan(sessions(2), { config: strict }).action).toBe("hold");
    expect(plan(sessions(3), { config: strict }).action).toBe("create");
  });

  it("counts sdk-allowlisted utterances like human ones", () => {
    expect(
      plan(
        sessions(2, {
          human_confidence: "medium",
          human_reasons: ["H-SDK-ALLOWLISTED"],
        }),
      ).action,
    ).toBe("create");
  });
});

describe("exclusion and store (design: ストアの決定)", () => {
  it.each<[string, UtteranceRecord[], string | null]>([
    ["one repository", sessions(2), "R_app"],
    [
      "a repository and no_repository",
      [
        ...sessions(2),
        utterance({ project: PROJECTS.scratch, session_id: "x" }),
      ],
      GLOBAL_STORE_ID,
    ],
    [
      "two repositories",
      [
        ...sessions(2),
        utterance({ project: PROJECTS.libRepository, session_id: "x" }),
      ],
      GLOBAL_STORE_ID,
    ],
    [
      "no_repository only",
      sessions(3, { project: PROJECTS.scratch }),
      GLOBAL_STORE_ID,
    ],
  ])("%s → %s", (_name, members, store) => {
    expect(decideStore(members)).toBe(store);
    expect(created(plan(members)).store_id).toBe(store);
  });

  it("makes no job for an unregistered-only cluster", () => {
    const result = plan(sessions(4, { project: PROJECTS.unregistered }));
    expect(result).toMatchObject({
      action: "hold",
      excluded: { unregistered: 4 },
      reason: "no_members",
      store_id: null,
    });
  });

  it("M4-AC-054: judges an unregistered and no_repository mix on no_repository alone", () => {
    const unregistered = sessions(3, { project: PROJECTS.unregistered });
    const scratch = sessions(2, { project: PROJECTS.scratch });
    // Five sessions in all, but only two may be sent: below threshold.
    expect(plan([...unregistered, ...scratch])).toMatchObject({
      action: "hold",
      excluded: { unregistered: 3 },
      reason: "below_threshold",
    });
    const third = utterance({ project: PROJECTS.scratch, session_id: "s3" });
    const job = created(plan([...unregistered, ...scratch, third]));
    expect(job.store_id).toBe(GLOBAL_STORE_ID);
    expect(job.member_utterance_ids).toEqual(
      [...scratch, third].map((record) => record.utterance_id).sort(),
    );
    expect(job.project_keys).toEqual([projectKeyOf(third)]);
  });

  it("M4-AC-048: keeps unresolved utterances out of the job and the store decision", () => {
    const repository = sessions(2);
    const unresolved = utterance({
      project: PROJECTS.unresolved,
      session_id: "u",
    });
    const result = plan([...repository, unresolved]);
    const job = created(result);
    expect(result.excluded).toEqual({ unresolved: 1 });
    // Counted, it would have made this a two-project, global job.
    expect(job.store_id).toBe("R_app");
    expect(job.member_utterance_ids).not.toContain(unresolved.utterance_id);
  });

  it("leaves out projects excludeProjects names after they were stored", () => {
    const lib = sessions(2, { project: PROJECTS.libRepository });
    const app = sessions(2);
    const byName = plan([...app, ...lib], {
      config: config({ excludeProjects: ["OCTO/LIB"] }),
    });
    expect(byName.excluded).toEqual({ excluded_project: 2 });
    expect(created(byName).store_id).toBe("R_app");

    // A path entry matches through the current key's prefix HMACs.
    const scratchPath = {
      ...PROJECTS.scratch,
      path_prefix_hmacs: ["/", "/home", "/home/tester", "/home/tester/tmp"]
        .map((prefix) => KEY.pathPrefixHmac(prefix))
        .sort(),
    };
    const scratch = sessions(3, { project: scratchPath });
    expect(
      plan(scratch, {
        config: config({ excludeProjects: ["/home/tester/tmp"] }),
      }),
    ).toMatchObject({
      action: "hold",
      excluded: { excluded_project: 3 },
      reason: "no_members",
    });
    expect(
      plan(scratch, {
        config: config({ excludeProjects: ["/home/tester/tm"] }),
      }).excluded,
    ).toEqual({});
  });

  it("leaves out repositories repoPolicies refuses and ones not registered", () => {
    const lib = sessions(2, { project: PROJECTS.libRepository });
    const app = sessions(2);
    const denied = plan([...app, ...lib], {
      isDenied: (repoId) => repoId === "R_lib",
    });
    expect(denied.excluded).toEqual({ repository_policy_denied: 2 });
    expect(created(denied).store_id).toBe("R_app");
    const removed = plan([...app, ...lib], {
      isRegistered: (id) => id !== "R_lib",
    });
    expect(removed.excluded).toEqual({ unregistered: 2 });
  });
});

describe("distillation key", () => {
  const members = sessions(2, {
    context: { text: "前の提案", text_digest: `sha256:${"c".repeat(64)}` },
  });

  it("M4-AC-031: is the same for the same input in any order", () => {
    const forward = conversationDistillationKey("R_app", members, config());
    const backward = conversationDistillationKey(
      "R_app",
      [...members].reverse(),
      config(),
    );
    expect(backward).toEqual(forward);
    expect(forward.distillation_key).toMatch(/^sha256:[0-9a-f]{64}$/u);
  });

  it.each<[string, (base: ConversationDistillationConfig) => unknown]>([
    [
      "assistantContext",
      () => config({ assistantContext: { enabled: false } }),
    ],
    [
      "the context length",
      () => config({ assistantContext: { maxCharacters: 200 } }),
    ],
    [
      "a threshold",
      () => config({ thresholds: { global: { minSessions: 4 } } }),
    ],
    [
      "the sdk allowlist",
      () => config({ sdkAllowlist: [{ entrypoint: "sdk-ts" }] }),
    ],
  ])("changes with %s", (_name, change) => {
    const before = conversationDistillationKey("R_app", members, config());
    const after = conversationDistillationKey(
      "R_app",
      members,
      change(config()) as ConversationDistillationConfig,
    );
    expect(after.distillation_key).not.toBe(before.distillation_key);
  });

  it("changes with the store, a member, a context, or a version", () => {
    const base = conversationDistillationKey("R_app", members, config());
    const variants = [
      conversationDistillationKey(GLOBAL_STORE_ID, members, config()),
      conversationDistillationKey("R_app", members.slice(1), config()),
      conversationDistillationKey(
        "R_app",
        [{ ...members[0]!, context: null }, members[1]!],
        config(),
      ),
      conversationDistillationKey(
        "R_app",
        [{ ...members[0]!, masking_version: "masking-v2" }, members[1]!],
        config(),
      ),
    ];
    for (const variant of variants) {
      expect(variant.input_digest).not.toBe(base.input_digest);
    }
  });

  it("ignores a stored context while assistantContext is off", () => {
    const off = config({ assistantContext: { enabled: false } });
    expect(
      conversationDistillationKey(
        "R_app",
        [{ ...members[0]!, context: null }, members[1]!],
        off,
      ).input_digest,
    ).toBe(conversationDistillationKey("R_app", members, off).input_digest);
  });
});

describe("redistillation (design: 再蒸留の条件)", () => {
  const base = sessions(2);
  const first = created(plan(base));
  let sequence = 0;
  function job(
    state: ConversationDistillJob["state"],
    change: Partial<ConversationDistillJob> = {},
  ): ConversationDistillJob {
    sequence += 1;
    const lease =
      state === "processing" || state === "awaiting_finalize"
        ? {
            lease_expires_at: at(100),
            lease_token_hash: `sha256:${"e".repeat(64)}`,
          }
        : {};
    return {
      ...first,
      attempts: 1,
      job_id: `job_01ARZ3NDEKTSV4RRFFQ69G5F${String(sequence).padStart(2, "0")}`,
      last_error: state === "failed" ? "model unavailable" : null,
      lease_generation: 1,
      next_retry_at: null,
      skip_reason: state === "skipped" ? "one_off_request" : null,
      state,
      updated_at: at(50),
      validation_failures: 0,
      ...lease,
      ...change,
    } as ConversationDistillJob;
  }
  const sameSessionMore = [
    ...base,
    utterance({ session_id: "session-1", timestamp: at(61) }),
  ];
  const newSession = [...base, utterance({ session_id: "session-9" })];

  it.each<
    [string, UtteranceRecord[], ConversationDistillJob[], string, string]
  >([
    ["first time over the threshold", base, [], "create", "first"],
    ["unchanged after done", base, [job("done")], "hold", "up_to_date"],
    [
      "more from the same session after done",
      sameSessionMore,
      [job("done")],
      "hold",
      "up_to_date",
    ],
    [
      "a new session after done",
      newSession,
      [job("done")],
      "create",
      "new_evidence",
    ],
    [
      "a new project after done",
      [
        ...base,
        utterance({ project: PROJECTS.scratch, session_id: "session-0" }),
      ],
      [job("done")],
      "hold",
      "below_threshold",
    ],
    ["a model skip, unchanged", base, [job("skipped")], "hold", "up_to_date"],
    [
      "a model skip, more from the same session",
      sameSessionMore,
      [job("skipped")],
      "hold",
      "skipped_by_model",
    ],
    [
      "a model skip, then a new session",
      newSession,
      [job("skipped")],
      "create",
      "new_evidence",
    ],
    [
      "M4-AC-058: failed with the same key",
      base,
      [job("failed")],
      "retry",
      "unfinished_end",
    ],
    [
      "failed, then the input changed",
      sameSessionMore,
      [job("failed")],
      "create",
      "unfinished_end",
    ],
    [
      "failed after the JSON retry, same key",
      base,
      [job("failed", { validation_failures: 2 })],
      "hold",
      "retries_exhausted",
    ],
    [
      "failed after the JSON retry, input changed in a session",
      sameSessionMore,
      [job("failed", { validation_failures: 2 })],
      "hold",
      "retries_exhausted",
    ],
    [
      "failed after the JSON retry, then a new session after an earlier done",
      newSession,
      [job("done"), job("failed", { validation_failures: 2 })],
      "create",
      "new_evidence",
    ],
    [
      "failed after the JSON retry with no earlier done, then a new session",
      newSession,
      [job("failed", { validation_failures: 2 })],
      "create",
      "new_evidence",
    ],
    [
      "failed one lease short of the attempt cap, same key",
      base,
      [job("failed", { attempts: MAX_CONVERSATION_JOB_ATTEMPTS - 1 })],
      "retry",
      "unfinished_end",
    ],
    [
      "failed at the attempt cap, same key",
      base,
      [job("failed", { attempts: MAX_CONVERSATION_JOB_ATTEMPTS })],
      "hold",
      "retries_exhausted",
    ],
    [
      "failed at the attempt cap, input changed in a session",
      sameSessionMore,
      [job("failed", { attempts: MAX_CONVERSATION_JOB_ATTEMPTS })],
      "hold",
      "retries_exhausted",
    ],
    [
      "failed at the attempt cap, then a new session",
      newSession,
      [job("failed", { attempts: MAX_CONVERSATION_JOB_ATTEMPTS })],
      "create",
      "new_evidence",
    ],
    [
      "without a provider at the attempt cap",
      base,
      [
        job("failed", {
          attempts: MAX_CONVERSATION_JOB_ATTEMPTS,
          last_error: "AUTHENTICATION_MISSING",
        }),
      ],
      "retry",
      "unfinished_end",
    ],
    [
      "abandoned at the attempt cap, input changed",
      sameSessionMore,
      [
        job("failed", {
          attempts: MAX_CONVERSATION_JOB_ATTEMPTS,
          last_error: "utterances_purged",
        }),
      ],
      "create",
      "unfinished_end",
    ],
    [
      "abandoned with the same key",
      base,
      [job("failed", { last_error: "utterances_purged" })],
      "hold",
      "abandoned",
    ],
    [
      "M4-AC-055: superseded, remaining members still over the threshold",
      sameSessionMore,
      [job("skipped", { skip_reason: "superseded_context" })],
      "create",
      "unfinished_end",
    ],
    ["a pending job", sameSessionMore, [job("pending")], "hold", "in_progress"],
    [
      "a processing job with the same key",
      base,
      [job("processing")],
      "hold",
      "in_progress",
    ],
    [
      "a superseded job, then done, then more in the same session",
      sameSessionMore,
      [job("skipped", { skip_reason: "superseded_context" }), job("done")],
      "hold",
      "up_to_date",
    ],
  ])("%s → %s (%s)", (_name, members, jobs, action, reason) => {
    expect(plan(members, { jobs })).toMatchObject({ action, reason });
  });

  it("M4-AC-058: retries the existing job instead of adding one with the same key", () => {
    const failed = job("failed");
    const result = plan(base, { jobs: [failed] });
    expect(result).toEqual({
      action: "retry",
      excluded: {},
      job: failed,
      reason: "unfinished_end",
    });
  });

  it("holds the retry while the cluster has an unfinished job in another store", () => {
    // The cluster moved to the global store and back (a project joined,
    // then excludeProjects left it out): the failed job has the same key
    // again, but the global job is still running.
    const failed = job("failed");
    const global = job("pending", {
      distillation_key: `sha256:${"f".repeat(64)}`,
      store_id: GLOBAL_STORE_ID,
    });
    expect(plan(base, { jobs: [failed, global] })).toMatchObject({
      action: "hold",
      reason: "in_progress",
    });
    expect(
      plan(base, { jobs: [failed, { ...global, state: "done" }] }),
    ).toMatchObject({ action: "retry", job: failed });
  });

  it("ignores jobs of other clusters", () => {
    expect(
      plan(base, {
        jobs: [job("pending", { cluster_id: `cl_${"b".repeat(32)}` })],
      }).action,
    ).toBe("create");
  });

  it("does not count an input of the last job as new when its neighbor expires", () => {
    // P sits 5 minutes from session-0, so the done job left it out of its
    // session_keys; when session-0 expires, P is counted but is no news.
    const pseudo = utterance({
      session_id: "pseudo-p",
      session_kind: "pseudo",
      timestamp: at(5),
    });
    const all = [...sessions(3), pseudo];
    const input = created(plan(all));
    const done = job("done", {
      ...input,
      member_utterance_ids: [...input.member_utterance_ids],
      project_keys: [...input.project_keys],
      session_keys: [...input.session_keys],
    });
    expect(done.session_keys).toHaveLength(3);

    expect(plan(all.slice(1), { jobs: [done] })).toMatchObject({
      action: "hold",
      reason: "up_to_date",
    });
    expect(
      plan([...all.slice(1), utterance({ session_id: "session-9" })], {
        jobs: [done],
      }),
    ).toMatchObject({ action: "create", reason: "new_evidence" });
  });

  it("creates the next job in the global store when another project joins", () => {
    const members = [
      ...base,
      utterance({ project: PROJECTS.scratch, session_id: "session-7" }),
    ];
    const result = plan(members, { jobs: [job("done")] });
    expect(result).toMatchObject({ action: "create", reason: "new_evidence" });
    expect(created(result).store_id).toBe(GLOBAL_STORE_ID);
  });
});
