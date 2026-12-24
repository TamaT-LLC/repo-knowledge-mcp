import { createCommandTestRunner } from "./support/command-runner.js";
import { runPilotDailyRecordCli } from "../src/pilot-daily-record-command.js";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type {
  PilotDailyRecord,
  PilotSummaryReport,
} from "../src/experimental.js";
import { repositoryRoot } from "./support/quality-gate-fixtures.js";

const CLI = join(repositoryRoot, "dist", "pilot-daily-record-cli.js");
const PILOT_ID = "m2-cron-pilot-cli-test";
const RECORD_WINDOW_ARGS = ["--start", "2026-08-01", "--days", "14"] as const;

describe.each(["in-process", "subprocess"] as const)(
  "pilot daily record CLI (%s)",
  (mode) => {
    const executeCli = createCommandTestRunner(
      mode,
      new Map([[CLI, runPilotDailyRecordCli]]),
    );
    async function runCli(argv: readonly string[]): Promise<{
      exitCode: number | undefined;
      stderr: string;
      stdout: string;
    }> {
      const result = await executeCli([CLI, ...argv], {
        cwd: repositoryRoot,
        reject: false,
      });
      return {
        exitCode: result.exitCode,
        stderr: result.stderr,
        stdout: result.stdout,
      };
    }

    let workingDirectory: string;
    let logPath: string;
    let statsPath: string;
    let gatePath: string;
    let syncLogPath: string;

    beforeAll(async () => {
      workingDirectory = await mkdtemp(join(tmpdir(), "rkm-pilot-cli-"));
      logPath = join(workingDirectory, "pilot-log.jsonl");
      statsPath = join(workingDirectory, "stats.json");
      gatePath = join(workingDirectory, "quality-gate.json");
      syncLogPath = join(workingDirectory, "sync-2026-08-01.jsonl");
      await writeFile(
        statsPath,
        JSON.stringify({
          canonical_digest: "sha256:cli",
          knowledge: { total: 7 },
          operations: {
            failed_jobs: 1,
            last_sync_checkpoint_at: "2026-08-01T23:45:00Z",
            pending_jobs: 3,
          },
          outcomes: { total: 4 },
          stats_schema_version: 1,
        }),
        "utf8",
      );
      await writeFile(
        gatePath,
        JSON.stringify({
          report_kind: "m2_quality_gate_report",
          schema_version: 1,
          status: "pass",
        }),
        "utf8",
      );
      const syncLines = [
        {
          discovered: 2,
          failed: 0,
          failures: [],
          ingested: 2,
          jobs_created: 1,
          next_cursor: null,
          unchanged: 0,
        },
        {
          discovered: 1,
          failed: 1,
          failures: [{ message: "rate limited", pr_number: 42 }],
          ingested: 0,
          jobs_created: 0,
          next_cursor: null,
          unchanged: 0,
        },
        // Wrapper marker for a run that died before printing its summary.
        { cron_run_failed: true, exit_code: 1 },
      ];
      await writeFile(
        syncLogPath,
        `${syncLines.map((line) => JSON.stringify(line)).join("\n")}\n`,
        "utf8",
      );
    });

    afterAll(async () => {
      await rm(workingDirectory, { force: true, recursive: true });
    });

    it("appends an observed record aggregated from sync log, stats, and gate report", async () => {
      const { exitCode, stdout } = await runCli([
        "record",
        "--log",
        logPath,
        "--pilot",
        PILOT_ID,
        "--date",
        "2026-08-01",
        ...RECORD_WINDOW_ARGS,
        "--sync-log",
        syncLogPath,
        "--stats",
        statsPath,
        "--quality-gate",
        gatePath,
        "--recorded-at",
        "2026-08-02T00:05:00.000Z",
      ]);

      expect(exitCode).toBe(0);
      const record = JSON.parse(stdout) as PilotDailyRecord;
      expect(record.status).toBe("observed");
      if (record.status !== "observed") return;
      expect(record.sync.runs_total).toBe(3);
      expect(record.sync.runs_failed).toBe(2);
      expect(record.sync.failed_pull_requests).toEqual([42]);
      expect(record.quality.gate_status).toBe("pass");
      expect(record.backlog.pending_jobs).toBe(3);

      const persisted = (await readFile(logPath, "utf8")).trim().split("\n");
      expect(persisted).toHaveLength(1);
      expect(JSON.parse(persisted[0]!)).toEqual(record);
    });

    it("rejects a second record for the same date with exit code 1", async () => {
      const { exitCode, stderr } = await runCli([
        "record",
        "--log",
        logPath,
        "--pilot",
        PILOT_ID,
        "--date",
        "2026-08-01",
        ...RECORD_WINDOW_ARGS,
        "--missing",
        "--reason",
        "duplicate attempt",
      ]);

      expect(exitCode).toBe(1);
      expect(stderr).toContain("PILOT_DUPLICATE_DATE");
    });

    it("appends a missing-day record with an explicit reason", async () => {
      const { exitCode, stdout } = await runCli([
        "record",
        "--log",
        logPath,
        "--pilot",
        PILOT_ID,
        "--date",
        "2026-08-02",
        ...RECORD_WINDOW_ARGS,
        "--missing",
        "--reason",
        "operator offline",
        "--recorded-at",
        "2026-08-03T00:05:00.000Z",
      ]);

      expect(exitCode).toBe(0);
      const record = JSON.parse(stdout) as PilotDailyRecord;
      expect(record.status).toBe("missing");
    });

    it("rejects an out-of-window date before creating the append-only log", async () => {
      const outOfWindowLog = join(workingDirectory, "out-of-window.jsonl");
      const { exitCode, stderr } = await runCli([
        "record",
        "--log",
        outOfWindowLog,
        "--pilot",
        PILOT_ID,
        "--date",
        "2026-07-31",
        ...RECORD_WINDOW_ARGS,
        "--missing",
        "--reason",
        "scheduler fired before pilot start",
      ]);

      expect(exitCode).toBe(1);
      expect(stderr).toContain("PILOT_DATE_OUT_OF_WINDOW");
      await expect(readFile(outOfWindowLog, "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
    });

    it.each(["2026-02-30", "2026/08/01"])(
      "reports invalid calendar day %s before applying the window guard",
      async (date) => {
        const invalidDateLog = join(workingDirectory, "invalid-date.jsonl");
        const { exitCode, stderr } = await runCli([
          "record",
          "--log",
          invalidDateLog,
          "--pilot",
          PILOT_ID,
          "--date",
          date,
          ...RECORD_WINDOW_ARGS,
          "--missing",
          "--reason",
          "invalid scheduler date",
        ]);

        expect(exitCode).toBe(1);
        expect(stderr).toContain("PILOT_RECORD_INVALID");
        expect(stderr).not.toContain("PILOT_DATE_OUT_OF_WINDOW");
        await expect(readFile(invalidDateLog, "utf8")).rejects.toMatchObject({
          code: "ENOENT",
        });
      },
    );

    it("summarizes the log and enforces coverage with --require-complete", async () => {
      const complete = await runCli([
        "summarize",
        "--log",
        logPath,
        "--start",
        "2026-08-01",
        "--days",
        "2",
        "--require-complete",
      ]);
      expect(complete.exitCode).toBe(0);
      const summary = JSON.parse(complete.stdout) as PilotSummaryReport;
      expect(summary.coverage.complete).toBe(true);
      expect(summary.sync.run_success_rate).toBeCloseTo(1 / 3, 10);
      expect(summary.missing_days).toEqual([
        { date: "2026-08-02", reason: "operator offline" },
      ]);

      const incomplete = await runCli([
        "summarize",
        "--log",
        logPath,
        "--start",
        "2026-08-01",
        "--days",
        "14",
        "--require-complete",
      ]);
      expect(incomplete.exitCode).toBe(1);
      expect(incomplete.stderr).toContain("PILOT_COVERAGE_INCOMPLETE");
      const incompleteSummary = JSON.parse(
        incomplete.stdout,
      ) as PilotSummaryReport;
      expect(incompleteSummary.coverage.unrecorded_dates).toHaveLength(12);
    });

    it("serializes concurrent record runs on one log via the lock file", async () => {
      const contendedLogPath = join(workingDirectory, "contended-log.jsonl");
      const recordArgv = (reason: string): readonly string[] => [
        "record",
        "--log",
        contendedLogPath,
        "--pilot",
        PILOT_ID,
        "--date",
        "2026-08-05",
        ...RECORD_WINDOW_ARGS,
        "--missing",
        "--reason",
        reason,
        "--recorded-at",
        "2026-08-06T00:05:00.000Z",
      ];

      const [first, second] = await Promise.all([
        runCli(recordArgv("writer a")),
        runCli(recordArgv("writer b")),
      ]);

      // The lock turns the race into a deterministic outcome: exactly one
      // append wins and the loser fails the duplicate-date check.
      const exitCodes = [first.exitCode, second.exitCode].sort();
      expect(exitCodes).toEqual([0, 1]);
      const loser = first.exitCode === 0 ? second : first;
      expect(loser.stderr).toContain("PILOT_DUPLICATE_DATE");
      const persisted = (await readFile(contendedLogPath, "utf8"))
        .trim()
        .split("\n");
      expect(persisted).toHaveLength(1);
    });

    it("locks one log addressed through a symlink alias and its real path alike", async () => {
      const realLogPath = join(workingDirectory, "aliased-real.jsonl");
      await writeFile(realLogPath, "", "utf8");
      const aliasLogPath = join(workingDirectory, "aliased-link.jsonl");
      await symlink(realLogPath, aliasLogPath);
      const recordArgv = (logArgument: string): readonly string[] => [
        "record",
        "--log",
        logArgument,
        "--pilot",
        PILOT_ID,
        "--date",
        "2026-08-06",
        ...RECORD_WINDOW_ARGS,
        "--missing",
        "--reason",
        "alias contention",
        "--recorded-at",
        "2026-08-07T00:05:00.000Z",
      ];

      const [viaReal, viaAlias] = await Promise.all([
        runCli(recordArgv(realLogPath)),
        runCli(recordArgv(aliasLogPath)),
      ]);

      // Both spellings canonicalize to the same lock, so the race stays
      // deterministic: one append wins, the other sees the duplicate date.
      const exitCodes = [viaReal.exitCode, viaAlias.exitCode].sort();
      expect(exitCodes).toEqual([0, 1]);
      const loser = viaReal.exitCode === 0 ? viaAlias : viaReal;
      expect(loser.stderr).toContain("PILOT_DUPLICATE_DATE");
      const persisted = (await readFile(realLogPath, "utf8"))
        .trim()
        .split("\n");
      expect(persisted).toHaveLength(1);
    });

    it("locks one not-yet-created log addressed through a dangling symlink and its real path alike", async () => {
      // The target does not exist yet: the symlink is dangling, but both
      // spellings must still canonicalize to the same lock because
      // appendFile writes through the link to the same target file.
      const realLogPath = join(workingDirectory, "dangling-real.jsonl");
      const aliasLogPath = join(workingDirectory, "dangling-link.jsonl");
      await symlink(realLogPath, aliasLogPath);
      const recordArgv = (logArgument: string): readonly string[] => [
        "record",
        "--log",
        logArgument,
        "--pilot",
        PILOT_ID,
        "--date",
        "2026-08-07",
        ...RECORD_WINDOW_ARGS,
        "--missing",
        "--reason",
        "dangling alias contention",
        "--recorded-at",
        "2026-08-08T00:05:00.000Z",
      ];

      const [viaReal, viaAlias] = await Promise.all([
        runCli(recordArgv(realLogPath)),
        runCli(recordArgv(aliasLogPath)),
      ]);

      const exitCodes = [viaReal.exitCode, viaAlias.exitCode].sort();
      expect(exitCodes).toEqual([0, 1]);
      const loser = viaReal.exitCode === 0 ? viaAlias : viaReal;
      expect(loser.stderr).toContain("PILOT_DUPLICATE_DATE");
      const persisted = (await readFile(realLogPath, "utf8"))
        .trim()
        .split("\n");
      expect(persisted).toHaveLength(1);
    });

    it("keeps the notes and the given time of both kinds of record", async () => {
      const notesLog = join(workingDirectory, "notes-log.jsonl");
      const common = [
        "record",
        "--log",
        notesLog,
        "--pilot",
        PILOT_ID,
        ...RECORD_WINDOW_ARGS,
        "--recorded-at",
        "2026-08-03T01:02:03.000Z",
        "--notes",
        "Runner was moved.",
      ];

      for (const observation of [
        ["--date", "2026-08-01", "--missing", "--reason", "outage"],
        [
          "--date",
          "2026-08-02",
          "--sync-log",
          syncLogPath,
          "--stats",
          statsPath,
        ],
      ]) {
        const result = await runCli([...common, ...observation]);
        expect(result).toMatchObject({ exitCode: 0, stderr: "" });
        expect(JSON.parse(result.stdout)).toMatchObject({
          notes: "Runner was moved.",
          recorded_at: "2026-08-03T01:02:03.000Z",
        });
      }
    });

    it("does not take an unreadable log for an empty one", async () => {
      const result = await runCli([
        "summarize",
        "--log",
        workingDirectory,
        "--start",
        "2026-08-01",
      ]);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("EISDIR");
    });

    it("does not record into a path below a regular file", async () => {
      const result = await runCli([
        "record",
        "--log",
        join(statsPath, "log.jsonl"),
        "--pilot",
        PILOT_ID,
        "--date",
        "2026-08-01",
        ...RECORD_WINDOW_ARGS,
        "--missing",
        "--reason",
        "outage",
      ]);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("ENOTDIR");
    });

    it.each([
      ["--log", []],
      ["--pilot", ["--log", "x"]],
      ["--date", ["--log", "x", "--pilot", "p"]],
      ["--start", ["--log", "x", "--pilot", "p", "--date", "2026-08-01"]],
      [
        "--sync-log",
        [
          ...["--log", "x", "--pilot", "p", "--date", "2026-08-01"],
          ...["--start", "2026-08-01"],
        ],
      ],
      [
        "--stats",
        [
          ...["--log", "x", "--pilot", "p", "--date", "2026-08-01"],
          ...["--start", "2026-08-01", "--sync-log", "x"],
        ],
      ],
    ])("asks for %s when it is the first one missing", async (name, argv) => {
      const result = await runCli(["record", ...argv]);

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toMatch(new RegExp(`^${name} is required`, "u"));
    });

    it("asks where to start a summary", async () => {
      const result = await runCli(["summarize", "--log", "x"]);

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toMatch(/^--start is required/u);
    });

    it("does not take an unreadable log for a new one", async () => {
      const { exitCode, stderr } = await runCli([
        "record",
        "--log",
        workingDirectory,
        "--pilot",
        PILOT_ID,
        "--date",
        "2026-08-08",
        ...RECORD_WINDOW_ARGS,
        "--missing",
        "--reason",
        "directory",
      ]);

      expect(exitCode).toBe(1);
      expect(stderr).toContain(
        "EISDIR: illegal operation on a directory, read",
      );
    });

    it("follows a link whose target goes back out of another link", async () => {
      const workspace = join(workingDirectory, "links");
      await mkdir(join(workspace, "real", "current"), { recursive: true });
      await mkdir(join(workspace, "real", "logs"));
      await mkdir(join(workspace, "alias", "logs"), { recursive: true });
      const log = join(workspace, "real", "logs", "pilot.jsonl");
      await writeFile(log, "");
      await symlink(
        join(workspace, "real", "current"),
        join(workspace, "alias", "current"),
      );
      const alias = join(workspace, "alias", "pilot.jsonl");
      await symlink("current/../logs/pilot.jsonl", alias);

      const { exitCode } = await runCli([
        "record",
        "--log",
        alias,
        "--pilot",
        PILOT_ID,
        "--date",
        "2026-08-08",
        ...RECORD_WINDOW_ARGS,
        "--missing",
        "--reason",
        "links",
      ]);

      expect(exitCode).toBe(0);
      expect(await readFile(log, "utf8")).not.toBe("");
    });

    it("fails closed on a symlink cycle instead of looping", async () => {
      const cycleA = join(workingDirectory, "cycle-a.jsonl");
      const cycleB = join(workingDirectory, "cycle-b.jsonl");
      await symlink(cycleB, cycleA);
      await symlink(cycleA, cycleB);

      const { exitCode, stderr } = await runCli([
        "record",
        "--log",
        cycleA,
        "--pilot",
        PILOT_ID,
        "--date",
        "2026-08-08",
        ...RECORD_WINDOW_ARGS,
        "--missing",
        "--reason",
        "cycle",
      ]);

      expect(exitCode).toBe(1);
      expect(stderr).toContain("symbolic links");
    });

    it("reports an unreadable input with exit code 1", async () => {
      const { exitCode } = await runCli([
        "record",
        "--log",
        join(workingDirectory, "other-log.jsonl"),
        "--pilot",
        PILOT_ID,
        "--date",
        "2026-08-01",
        ...RECORD_WINDOW_ARGS,
        "--sync-log",
        join(workingDirectory, "does-not-exist.jsonl"),
        "--stats",
        statsPath,
      ]);

      expect(exitCode).toBe(1);
    });

    it.each([
      ["reason without missing", "--reason requires --missing"],
      [
        "missing with quality gate",
        "--missing cannot be combined with --quality-gate",
      ],
    ])("rejects %s without creating a record", async (combination, message) => {
      const rejectedLog = join(workingDirectory, `${combination}.jsonl`);
      const result = await runCli([
        "record",
        "--log",
        rejectedLog,
        "--pilot",
        PILOT_ID,
        "--date",
        "2026-08-03",
        ...RECORD_WINDOW_ARGS,
        "--reason",
        "operator offline",
        ...(combination === "reason without missing"
          ? ["--sync-log", syncLogPath, "--stats", statsPath]
          : ["--missing", "--quality-gate", gatePath]),
      ]);

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain(message);
      expect(result.stdout).toBe("");
      await expect(readFile(rejectedLog, "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
    });

    it.each(["--stats", "--quality-gate"])(
      "identifies the resolved input path for malformed JSON in %s",
      async (flag) => {
        const malformedPath = join(workingDirectory, `malformed-${flag}.json`);
        const rejectedLog = join(workingDirectory, `malformed-${flag}.jsonl`);
        await writeFile(malformedPath, "{broken");
        const result = await runCli([
          "record",
          "--log",
          rejectedLog,
          "--pilot",
          PILOT_ID,
          "--date",
          "2026-08-03",
          ...RECORD_WINDOW_ARGS,
          "--sync-log",
          syncLogPath,
          "--stats",
          flag === "--stats"
            ? relative(repositoryRoot, malformedPath)
            : statsPath,
          ...(flag === "--quality-gate"
            ? [flag, relative(repositoryRoot, malformedPath)]
            : []),
        ]);

        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain(`Invalid JSON in ${malformedPath}:`);
        expect(result.stdout).toBe("");
        await expect(readFile(rejectedLog, "utf8")).rejects.toMatchObject({
          code: "ENOENT",
        });
      },
    );

    it("rejects usage errors with exit code 2", async () => {
      const unknownCommand = await runCli(["frobnicate"]);
      expect(unknownCommand.exitCode).toBe(2);
      expect(unknownCommand.stderr).toContain("unknown command frobnicate");
      expect(unknownCommand.stderr).toContain("Usage:");

      const missingReason = await runCli([
        "record",
        "--log",
        logPath,
        "--pilot",
        PILOT_ID,
        "--date",
        "2026-08-03",
        ...RECORD_WINDOW_ARGS,
        "--missing",
      ]);
      expect(missingReason.exitCode).toBe(2);
      expect(missingReason.stderr).toContain("--reason is required");

      const missingWindow = await runCli([
        "record",
        "--log",
        join(workingDirectory, "missing-window.jsonl"),
        "--pilot",
        PILOT_ID,
        "--date",
        "2026-08-03",
        "--missing",
        "--reason",
        "missing window declaration",
      ]);
      expect(missingWindow.exitCode).toBe(2);
      expect(missingWindow.stderr).toContain("--start is required");

      const badDays = await runCli([
        "summarize",
        "--log",
        logPath,
        "--start",
        "2026-08-01",
        "--days",
        "zero",
      ]);
      expect(badDays.exitCode).toBe(2);
      expect(badDays.stderr).toContain("--days must be a positive integer");
    });
  },
);
