import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { execa } from "execa";
import { afterEach, describe, expect, it } from "vitest";

import { GLOBAL_STORE_ID } from "../src/global-always-return.js";
import {
  GLOBAL_RULES_SKILL_NAME,
  GlobalRulesSkillService,
  type GlobalSkillInstaller,
  renderGlobalRulesSkill,
  VercelSkillsInstaller,
} from "../src/global-rules-skill.js";
import { withPosixFileLock } from "../src/posix-file-lock.js";
import type { ExportedRule } from "../src/rule-export-service.js";
import type { SessionHookAgent } from "../src/session-hook.js";
import { runSessionStartHook } from "../src/session-hook.js";
import {
  createRuleExportHome,
  RULES,
  writeKnowledge,
} from "./helpers/rule-export-fixture.js";

const BIN = join(process.cwd(), "dist", "bin.js");
const E2E_TIMEOUT_MS = 120_000;
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((path) => rm(path, { force: true, recursive: true })),
  );
});

const rule = (
  id: string,
  text: string,
  scope: string[] = [],
  hook = false,
): ExportedRule => ({ hook, id, rule: text, scope });

class FakeInstaller implements GlobalSkillInstaller {
  readonly installs: {
    agents: readonly SessionHookAgent[];
    files: string[];
  }[] = [];
  present: SessionHookAgent[] = [];
  removed = 0;

  async install(
    sourceRoot: string,
    agents: readonly SessionHookAgent[],
  ): Promise<readonly string[]> {
    const root = join(sourceRoot, GLOBAL_RULES_SKILL_NAME);
    const files = ["SKILL.md"];
    for (const name of existsSync(join(root, "references"))
      ? await import("node:fs/promises").then((fs) =>
          fs.readdir(join(root, "references")),
        )
      : []) {
      files.push(`references/${name}`);
    }
    this.installs.push({ agents, files: files.sort() });
    this.present = [...agents];
    return agents.map((agent) => `/home/${agent}/${GLOBAL_RULES_SKILL_NAME}`);
  }

  async presentAgents(
    agents: readonly SessionHookAgent[],
  ): Promise<readonly SessionHookAgent[]> {
    return agents.filter((agent) => this.present.includes(agent));
  }

  async remove(): Promise<void> {
    this.removed += 1;
    this.present = [];
  }
}

async function serviceFixture(initial: ExportedRule[]) {
  const storageRoot = await mkdtemp(join(tmpdir(), "rkm-skill-"));
  temporaryDirectories.push(storageRoot);
  let rules = initial;
  const installer = new FakeInstaller();
  const service = new GlobalRulesSkillService({
    exporter: { collect: async () => rules },
    installer,
    now: () => new Date("2026-12-04T00:00:00.000Z"),
    storageRoot,
  });
  return {
    installer,
    service,
    setRules(next: ExportedRule[]) {
      rules = next;
    },
    storageRoot,
  };
}

describe("global rules skill", () => {
  it("keeps unscoped rules in SKILL.md and groups scoped rules by their scope set", () => {
    const rendered = renderGlobalRulesSkill([
      rule("kn_a", "応答は日本語で行う。"),
      rule("kn_b", "Use strict schemas", ["src/**/*.ts", "lib/**"]),
      rule("kn_c", "Close <!-- x --> markers", ["lib/**", "src/**/*.ts"]),
      rule("kn_d", "Run lint", ["docs/**"], true),
      rule("kn_e", "commit only when asked", [], true),
    ]);
    const paths = [...rendered.files.keys()].sort();
    expect(paths).toHaveLength(3);
    const skill = rendered.files.get("SKILL.md")!;
    expect(skill).toMatch(
      new RegExp(
        `^---\\nname: ${GLOBAL_RULES_SKILL_NAME}\\ndescription: `,
        "u",
      ),
    );
    expect(skill).toContain("- 応答は日本語で行う。\n");
    expect(skill).toContain("- commit only when asked（hook での強制を推奨）");
    expect(skill).toContain("| `lib/**`, `src/**/*.ts` | [references/scope-");
    const both = paths.find(
      (path) =>
        path !== "SKILL.md" &&
        rendered.files.get(path)!.includes("Use strict schemas"),
    )!;
    // Same scope set in another order lands in the same reference file.
    expect(rendered.files.get(both)).toBe(
      "# 適用範囲: `lib/**`, `src/**/*.ts`\n\n- Use strict schemas\n- Close &lt;!-- x --&gt; markers\n",
    );
    const docs = paths.find((path) => path !== "SKILL.md" && path !== both)!;
    expect(rendered.files.get(docs)).toContain(
      "- Run lint（hook での強制を推奨）",
    );

    const empty = renderGlobalRulesSkill([]);
    expect([...empty.files.keys()]).toEqual(["SKILL.md"]);
    expect(empty.files.get("SKILL.md")).toContain(
      "## 常に守るルール\n\n（なし）",
    );
    expect(empty.digest).not.toBe(rendered.digest);
    expect(
      renderGlobalRulesSkill([rule("kn_a", "応答は日本語で行う。")]).digest,
    ).not.toBe(
      renderGlobalRulesSkill([rule("kn_a", "応答は英語で行う。")]).digest,
    );
  });

  it("installs, reports, refreshes only changed rules, and drops agents the user removed", async () => {
    const fixture = await serviceFixture([
      rule("kn_a", "Prefer small PRs"),
      rule("kn_b", "Use strict schemas", ["src/**"]),
    ]);
    const { installer, service } = fixture;

    expect(await service.refresh()).toEqual({ state: "not-installed" });
    expect(await service.status()).toEqual({
      agents: [],
      installed: false,
      present_agents: [],
      up_to_date: false,
    });

    const installed = await service.install(["claude-code", "codex"]);
    expect(installed.rules).toBe(2);
    expect(installer.installs[0]!.files).toHaveLength(2);
    const stateDirectory = join(fixture.storageRoot, "skill");
    expect((await stat(stateDirectory)).mode & 0o777).toBe(0o700);
    const statePath = join(stateDirectory, "state.json");
    expect((await stat(statePath)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(statePath, "utf8"))).toEqual({
      agents: ["claude-code", "codex"],
      digest: installed.digest,
      installed_at: "2026-12-04T00:00:00.000Z",
      schema_version: 1,
    });
    expect(await service.status()).toMatchObject({ up_to_date: true });

    expect(await service.refresh()).toEqual({
      agents: ["claude-code", "codex"],
      state: "current",
    });
    expect(installer.installs).toHaveLength(1);

    // Retiring the scoped rule removes its reference on the next refresh.
    fixture.setRules([rule("kn_a", "Prefer small PRs")]);
    expect(await service.status()).toMatchObject({ up_to_date: false });
    expect(await service.refresh()).toMatchObject({ state: "refreshed" });
    expect(installer.installs[1]!.files).toEqual(["SKILL.md"]);

    // A copy the user deleted is not put back.
    installer.present = ["claude-code"];
    expect(await service.refresh()).toEqual({
      agents: ["claude-code"],
      state: "refreshed",
    });
    expect(installer.installs[2]!.agents).toEqual(["claude-code"]);
    expect(await service.refresh()).toMatchObject({ state: "current" });
    installer.present = [];
    expect(await service.refresh()).toEqual({ state: "removed" });
    expect(installer.installs).toHaveLength(3);

    expect(await service.uninstall()).toEqual({ removed: true });
    expect(existsSync(stateDirectory)).toBe(false);
    expect(await service.uninstall()).toEqual({ removed: false });
    expect(installer.removed).toBe(2);
  });

  it("skips a refresh while another session holds the update lock", async () => {
    const fixture = await serviceFixture([rule("kn_a", "Prefer small PRs")]);
    await fixture.service.install(["codex"]);
    fixture.setRules([rule("kn_a", "Prefer tiny PRs")]);
    const lockPath = join(fixture.storageRoot, "skill", "update.lock");
    const result = await withPosixFileLock(lockPath, 1_000, () =>
      fixture.service.refresh(),
    );
    expect(result).toEqual({ agents: ["codex"], state: "busy" });
    expect(fixture.installer.installs).toHaveLength(1);
  });

  it("refuses a state file it did not write and still uninstalls", async () => {
    const fixture = await serviceFixture([]);
    await mkdir(join(fixture.storageRoot, "skill"), { recursive: true });
    await writeFile(
      join(fixture.storageRoot, "skill", "state.json"),
      JSON.stringify({ agents: [], schema_version: 1 }),
    );
    await expect(fixture.service.refresh()).rejects.toMatchObject({
      code: "SKILL_STATE_INVALID",
    });
    await writeFile(join(fixture.storageRoot, "skill", "state.json"), "{");
    await expect(fixture.service.status()).rejects.toMatchObject({
      code: "SKILL_STATE_INVALID",
    });
    // The error points at uninstall, so uninstall must not stop on it.
    expect(await fixture.service.uninstall()).toEqual({ removed: true });
    expect(existsSync(join(fixture.storageRoot, "skill"))).toBe(false);
    expect(fixture.installer.removed).toBe(1);
  });

  it("refuses to load skills on a Node release it does not support", async () => {
    const installer = new VercelSkillsInstaller("/nonexistent", "22.13.0");
    await expect(installer.presentAgents(["codex"])).rejects.toMatchObject({
      code: "SKILL_NODE_UNSUPPORTED",
    });
  });

  it("adds only unscoped rules to the session when the skill carries scoped ones", async () => {
    const exporter = {
      collect: async () => [
        rule("kn_a", "Prefer small PRs"),
        rule("kn_b", "Use strict schemas", ["src/**"]),
      ],
    };
    const deferred = await runSessionStartHook("codex", exporter, {
      refresh: async () => ({ agents: ["codex"], state: "current" }),
      skillName: GLOBAL_RULES_SKILL_NAME,
    });
    expect(deferred.stdout).toContain("- Prefer small PRs");
    expect(deferred.stdout).not.toContain("Use strict schemas");
    expect(deferred.stdout).toContain(
      `適用範囲つきのルール（1 件）は \`${GLOBAL_RULES_SKILL_NAME}\` スキルにあります。`,
    );

    // Not installed for this agent, or a failed refresh: everything stays inline.
    const otherAgent = await runSessionStartHook("antigravity", exporter, {
      refresh: async () => ({ agents: ["codex"], state: "current" }),
      skillName: GLOBAL_RULES_SKILL_NAME,
    });
    expect(otherAgent.stdout).toContain("Use strict schemas");
    const failed = await runSessionStartHook("codex", exporter, {
      refresh: async () => {
        throw Object.assign(new Error("x"), { code: "SKILL_INSTALL_FAILED" });
      },
      skillName: GLOBAL_RULES_SKILL_NAME,
    });
    expect(failed.stdout).toContain("Use strict schemas");
    expect(failed.diagnostic).toBe(
      "repo-knowledge hook: SKILL_INSTALL_FAILED; the rules skill was not updated",
    );
  });

  it("installs with skills, refreshes from the hook, and uninstalls every copy", {
    timeout: E2E_TIMEOUT_MS,
  }, async () => {
    const home = await createRuleExportHome(temporaryDirectories);
    const userHome = join(home.root, "user-home");
    await mkdir(userHome, { recursive: true });
    const run = (...args: string[]) =>
      execa(process.execPath, [BIN, ...args], {
        cwd: home.workspace,
        env: {
          ...process.env,
          DISABLE_TELEMETRY: "1",
          HOME: userHome,
          REPO_KNOWLEDGE_HOME: home.storageRoot,
        },
        reject: false,
      });
    const copies = {
      antigravity: join(userHome, ".gemini", "config", "skills"),
      "claude-code": join(userHome, ".claude", "skills"),
      codex: join(userHome, ".agents", "skills"),
    };
    const skillFile = (agent: keyof typeof copies, path = "SKILL.md") =>
      join(copies[agent], GLOBAL_RULES_SKILL_NAME, path);

    const install = await run("skill", "install");
    expect(install.exitCode).toBe(0);
    expect(JSON.parse(install.stdout)).toMatchObject({
      agents: ["claude-code", "codex", "antigravity"],
      rules: 2,
    });
    for (const agent of Object.keys(copies) as (keyof typeof copies)[]) {
      expect(await readFile(skillFile(agent), "utf8")).toContain(
        RULES.globalManual,
      );
      expect((await stat(skillFile(agent))).mode & 0o777).toBe(0o600);
    }

    // A new scoped rule reaches the skill at the next session start.
    await writeKnowledge(
      home.globalRoot,
      "kn_01ARZ3NDEKTSV4RRFFQ69G5FB8",
      "active",
      GLOBAL_STORE_ID,
      {
        activation: { origin: "human", pinned: false },
        origin: { type: "manual" },
        rule: "Validate API responses before storing them.",
        scope: ["src/api/**"],
      },
    );
    await run("reindex", "--global");
    const hook = await run("hook", "session-start", "--agent", "claude-code");
    expect(hook.exitCode).toBe(0);
    expect(hook.stdout).toContain(RULES.globalManual);
    expect(hook.stdout).not.toContain("Validate API responses");
    expect(hook.stdout).toContain(GLOBAL_RULES_SKILL_NAME);
    const skill = await readFile(skillFile("codex"), "utf8");
    const reference = /\((references\/scope-[0-9a-f]{12}\.md)\)/u.exec(
      skill,
    )![1]!;
    expect(await readFile(skillFile("codex", reference), "utf8")).toContain(
      "Validate API responses",
    );

    // Retiring it removes the reference file from every copy.
    await writeKnowledge(
      home.globalRoot,
      "kn_01ARZ3NDEKTSV4RRFFQ69G5FB8",
      "deprecated",
      GLOBAL_STORE_ID,
      { origin: { type: "manual" }, scope: ["src/api/**"] },
    );
    await run("reindex", "--global");
    await run("hook", "session-start", "--agent", "codex");
    for (const agent of Object.keys(copies) as (keyof typeof copies)[]) {
      expect(existsSync(skillFile(agent, reference))).toBe(false);
    }

    const status = await run("skill", "status");
    expect(JSON.parse(status.stdout)).toMatchObject({
      installed: true,
      up_to_date: true,
    });
    const uninstall = await run("skill", "uninstall");
    expect(JSON.parse(uninstall.stdout)).toEqual({ removed: true });
    for (const agent of Object.keys(copies) as (keyof typeof copies)[]) {
      expect(existsSync(skillFile(agent))).toBe(false);
    }
  });
});
