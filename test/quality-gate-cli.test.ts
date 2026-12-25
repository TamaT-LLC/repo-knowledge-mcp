import { createCommandTestRunner } from "./support/command-runner.js";
import { runQualityGateCli } from "../src/quality-gate-command.js";
import { exec } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { promisify } from "node:util";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { QualityGateRunReport } from "../src/experimental.js";
import {
  buildDegradedQualityGateScenario,
  loadQualityGateFixtures,
  repositoryRoot,
} from "./support/quality-gate-fixtures.js";

const CLI = join(repositoryRoot, "dist", "quality-gate-cli.js");

it("npm run quality:gate writes one JSON report to stdout, as the daily record reads it", async () => {
  const manifest = JSON.parse(
    await readFile(join(repositoryRoot, "package.json"), "utf8"),
  ) as { scripts: Record<string, string> };
  const script = manifest.scripts["quality:gate"]!;
  // The tests run against the build they were started with.
  const build = "npm run build && ";
  expect(script.startsWith(build)).toBe(true);
  const { stderr, stdout } = await promisify(exec)(script.slice(build.length), {
    cwd: repositoryRoot,
  });
  expect(JSON.parse(stdout)).toMatchObject({
    ok: true,
    report_kind: "m2_quality_gate_report",
  });
  expect(JSON.parse(stderr)).toMatchObject({
    ok: true,
    report_kind: "conversation_quality_gate_report",
  });
});

describe.each(["in-process", "subprocess"] as const)(
  "quality gate CLI (%s)",
  (mode) => {
    const executeCli = createCommandTestRunner(
      mode,
      new Map([[CLI, runQualityGateCli]]),
    );
    async function runCli(
      argv: readonly string[],
    ): Promise<{ exitCode: number | undefined; report: QualityGateRunReport }> {
      const result = await executeCli([CLI, ...argv], {
        cwd: repositoryRoot,
        reject: false,
      });
      return {
        exitCode: result.exitCode,
        report: JSON.parse(result.stdout) as QualityGateRunReport,
      };
    }

    let workingDirectory: string;

    beforeAll(async () => {
      workingDirectory = await mkdtemp(join(tmpdir(), "rkm-quality-gate-"));
    });

    afterAll(async () => {
      await rm(workingDirectory, { force: true, recursive: true });
    });

    it("accepts explicit corpus, prompt and trust inputs", async () => {
      const trust = join(workingDirectory, "trust.json");
      await writeFile(trust, "{}");
      const { exitCode, report } = await runCli([
        "--corpus",
        join(repositoryRoot, "test/fixtures/golden/m2-anonymized-corpus.json"),
        "--prompt",
        join(repositoryRoot, "prompts/distill.md"),
        "--trust",
        trust,
      ]);
      expect(exitCode).toBe(0);
      expect(report.ok).toBe(true);
    });

    it.each([
      "--artifact",
      "--thresholds",
      "--corpus",
      "--recorded",
      "--prompt",
      "--trust",
    ])("rejects a missing value for %s", async (flag) => {
      const result = await executeCli([CLI, flag], {
        cwd: repositoryRoot,
        reject: false,
      });
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain(`${flag} requires a value`);
      expect(result.stdout).toBe("");
    });

    it("runs the conversation gate without changing the review gate", async () => {
      const conversation = await runCli(["--conversation"]);
      expect(conversation.exitCode).toBe(0);
      expect(conversation.report).toMatchObject({
        ok: true,
        report_kind: "conversation_quality_gate_report",
      });
      const review = await runCli([]);
      expect(review.report).toMatchObject({
        ok: true,
        report_kind: "m2_quality_gate_report",
      });
    });

    it("reports an unreadable conversation input in the conversation report", async () => {
      const { exitCode, report } = await runCli([
        "--conversation",
        "--recorded",
        join(workingDirectory, "absent.json"),
      ]);
      expect(exitCode).toBe(2);
      expect(report).toMatchObject({
        failures: [{ code: "INPUT_UNREADABLE" }],
        report_kind: "conversation_quality_gate_report",
      });
    });

    it.each(["--prompt", "--trust"])(
      "rejects %s with --conversation",
      async (flag) => {
        const result = await executeCli([CLI, "--conversation", flag, "x"], {
          cwd: repositoryRoot,
          reject: false,
        });
        expect(result.exitCode).toBe(2);
        expect(result.stderr).toContain("do not apply to --conversation");
      },
    );

    it("reads the grouping inputs only with --conversation", async () => {
      const path = join(repositoryRoot, "package.json");
      for (const flag of ["--grouping-corpus", "--grouping-recorded"]) {
        const refused = await executeCli([CLI, flag, path], {
          cwd: repositoryRoot,
          reject: false,
        });
        expect(refused.exitCode).toBe(2);
        expect(refused.stderr).toContain("need --conversation");
        const invalid = await runCli(["--conversation", flag, path]);
        expect(invalid.exitCode).toBe(2);
        expect(invalid.report).toMatchObject({
          failures: [{ code: "REPLAY_FAILED" }],
        });
      }
    });

    it("passes the committed fixtures offline with exit code 0", async () => {
      const first = await executeCli([CLI], {
        cwd: repositoryRoot,
        reject: false,
      });
      const second = await executeCli([CLI], {
        cwd: repositoryRoot,
        reject: false,
      });

      expect(first.exitCode).toBe(0);
      // Same inputs, same bytes: the report is deterministic across runs and
      // across Node 22/24 (both run this test in CI).
      expect(second.stdout).toBe(first.stdout);
      const report = JSON.parse(first.stdout) as QualityGateRunReport;
      expect(report.ok).toBe(true);
      expect(report.status).toBe("pass");
      expect(report.failures).toEqual([]);
    });

    it("fails with exit code 2 when the recorded predictions drift from the artifact", async () => {
      const fixtures = await loadQualityGateFixtures();
      const tampered = structuredClone(fixtures.recordedPredictions) as {
        responses: Record<
          string,
          { output: { candidates: { rule: string }[] } }
        >;
      };
      tampered.responses["m2-t01"]!.output.candidates[0]!.rule =
        "Tampered rule text that was never reviewed.";
      const tamperedPath = join(workingDirectory, "tampered-recorded.json");
      await writeFile(tamperedPath, JSON.stringify(tampered), "utf8");

      const { exitCode, report } = await runCli(["--recorded", tamperedPath]);

      expect(exitCode).toBe(2);
      expect(report.status).toBe("integrity_failure");
      expect(report.failures.map((failure) => failure.code)).toEqual([
        "FIXTURE_DRIFT",
      ]);
    });

    it("fails with exit code 1 when a metric drops below its reviewed minimum", async () => {
      const fixtures = await loadQualityGateFixtures();
      const scenario = await buildDegradedQualityGateScenario(fixtures);
      const artifactPath = join(workingDirectory, "degraded-artifact.json");
      const recordedPath = join(workingDirectory, "degraded-recorded.json");
      const thresholdsPath = join(workingDirectory, "degraded-thresholds.json");
      await writeFile(artifactPath, JSON.stringify(scenario.artifact), "utf8");
      await writeFile(
        recordedPath,
        JSON.stringify(scenario.recordedPredictions),
        "utf8",
      );
      await writeFile(
        thresholdsPath,
        JSON.stringify(scenario.thresholds),
        "utf8",
      );

      const { exitCode, report } = await runCli([
        "--artifact",
        artifactPath,
        "--recorded",
        recordedPath,
        "--thresholds",
        thresholdsPath,
      ]);

      expect(exitCode).toBe(1);
      expect(report.status).toBe("metric_failure");
      expect(
        report.failures.every(
          (failure) => failure.code === "METRIC_BELOW_MINIMUM",
        ),
      ).toBe(true);
      expect(report.failures.map((failure) => failure.metric)).toContain(
        "extraction_recall",
      );
    });

    it("reports an unreadable input machine-readably with exit code 2", async () => {
      const { exitCode, report } = await runCli([
        "--thresholds",
        join(workingDirectory, "does-not-exist.json"),
      ]);

      expect(exitCode).toBe(2);
      expect(report.status).toBe("integrity_failure");
      expect(report.failures.map((failure) => failure.code)).toEqual([
        "INPUT_UNREADABLE",
      ]);
    });

    it("formats invalid trust settings in the machine-readable failure report", async () => {
      const trustPath = join(workingDirectory, "invalid-trust.json");
      await writeFile(
        trustPath,
        JSON.stringify({
          autoActivateTrustedHuman: "true",
          trustedActorIds: [42],
        }),
      );
      const result = await executeCli([CLI, "--trust", trustPath], {
        cwd: repositoryRoot,
        reject: false,
      });

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toBe("");
      const report = JSON.parse(result.stdout) as QualityGateRunReport;
      expect(report.status).toBe("integrity_failure");
      expect(report.failures).toHaveLength(1);
      expect(report.failures[0]).toMatchObject({
        code: "INPUT_UNREADABLE",
        detail: expect.stringContaining(
          "trust configuration failed validation: autoActivateTrustedHuman:",
        ),
      });
      expect(report.failures[0]!.detail).toContain("; trustedActorIds.0:");
      expect(report.failures[0]!.detail).not.toContain('"code"');
    });

    it("identifies the resolved input path for malformed JSON", async () => {
      const malformedPath = join(workingDirectory, "malformed-thresholds.json");
      await writeFile(malformedPath, "someone@example.com");
      const { exitCode, report } = await runCli([
        "--thresholds",
        relative(repositoryRoot, malformedPath),
      ]);

      expect(exitCode).toBe(2);
      expect(report.status).toBe("integrity_failure");
      expect(report.failures).toHaveLength(1);
      expect(report.failures[0]).toMatchObject({
        code: "INPUT_UNREADABLE",
        // Without the parser's message, which quotes the file.
        detail: expect.stringContaining(`Invalid JSON in ${malformedPath}`),
      });
      expect(JSON.stringify(report)).not.toContain("someone");
    });

    it("rejects unknown arguments with usage help", async () => {
      const result = await executeCli([CLI, "--bogus"], {
        cwd: repositoryRoot,
        reject: false,
      });

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("unknown argument --bogus");
      expect(result.stderr).toContain("Usage:");
    });
  },
);
