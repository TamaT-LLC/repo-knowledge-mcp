import { rm } from "node:fs/promises";
import { join } from "node:path";

import { execa } from "execa";
import { afterEach, describe, expect, it } from "vitest";

import { parseRepoKnowledgeCliArguments } from "../src/cli.js";
import { renderSessionRules } from "../src/cli-render.js";
import { RuleExportError } from "../src/rule-export-service.js";
import {
  formatSessionHookOutput,
  renderSessionHookConfig,
  runSessionStartHook,
  sessionHookCommand,
  type SessionHookTarget,
} from "../src/session-hook.js";
import {
  createRuleExportHome,
  RULES,
  snapshotTree,
} from "./helpers/rule-export-fixture.js";

const BIN = join(process.cwd(), "dist", "bin.js");
const E2E_TIMEOUT_MS = 120_000;
const TARGET: SessionHookTarget = {
  binPath: "/opt/repo knowledge/dist/bin.js",
  nodePath: "/usr/local/bin/node",
  storageRoot: "/home/me/.repo-knowledge",
};

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((path) => rm(path, { force: true, recursive: true })),
  );
});

const rule = (text: string, hook = false, scope: string[] = []) => ({
  hook,
  id: "kn_01ARZ3NDEKTSV4RRFFQ69G5FB9",
  rule: text,
  scope,
});

describe("session-start hook", () => {
  it("parses hook commands and rejects missing or unknown agents", () => {
    expect(
      parseRepoKnowledgeCliArguments(
        ["hook", "session-start", "--agent", "codex"],
        false,
      ),
    ).toEqual({ agent: "codex", kind: "hook-session-start" });
    expect(
      parseRepoKnowledgeCliArguments(
        ["hook", "print", "--agent=antigravity"],
        false,
      ),
    ).toEqual({ agent: "antigravity", kind: "hook-print" });
    for (const [argv, message] of [
      [["hook"], "hook requires session-start or print"],
      [["hook", "install"], "hook requires session-start or print"],
      [
        ["hook", "print"],
        "hook print requires --agent claude-code|codex|antigravity",
      ],
      [["hook", "print", "--agent", "cursor"], "agent is invalid"],
      [["hook", "session-start", "--agent", "codex", "extra"], "hook"],
    ] as const) {
      expect(() => parseRepoKnowledgeCliArguments(argv, false)).toThrow(
        message,
      );
    }
  });

  it("renders personal rules without paste markers and adds nothing for an empty store", () => {
    expect(renderSessionRules([])).toBeUndefined();
    const text = renderSessionRules([
      rule("Prefer <!-- small --> PRs"),
      rule("Run `npm ci` first", false, ["src/**/*.ts"]),
      rule("commit only when asked", true),
    ]);
    expect(text).toBe(
      [
        "## repo-knowledge が学習したルール",
        "",
        "次は利用者が repo-knowledge で承認した、リポジトリをまたぐルールです。このセッションのすべてのターンで守ってください。",
        "",
        "- Prefer &lt;!-- small --&gt; PRs",
        "- Run `npm ci` first（適用範囲: `src/**/*.ts`）",
        "",
        "> 注: 次のルールは hook での強制が推奨されています。hook が設定されていなくても、指示として守ってください。",
        "",
        "- commit only when asked",
        "",
      ].join("\n"),
    );
    expect(text).not.toContain("repo-knowledge:begin");
  });

  it("wraps the text in injectSteps only for Antigravity", () => {
    expect(formatSessionHookOutput("claude-code", "x\n")).toBe("x\n");
    expect(formatSessionHookOutput("codex", "x\n")).toBe("x\n");
    expect(
      JSON.parse(formatSessionHookOutput("antigravity", 'a "quoted"\nline\n')),
    ).toEqual({
      injectSteps: [{ systemMessage: { systemMessage: 'a "quoted"\nline\n' } }],
    });
  });

  it("prints each agent's hook fragment with a pinned store and Node binary", () => {
    const command =
      "REPO_KNOWLEDGE_HOME=/home/me/.repo-knowledge /usr/local/bin/node '/opt/repo knowledge/dist/bin.js' hook session-start --agent";
    expect(sessionHookCommand("codex", TARGET)).toBe(`${command} codex`);
    expect(JSON.parse(renderSessionHookConfig("claude-code", TARGET))).toEqual({
      hooks: {
        SessionStart: [
          {
            hooks: [
              {
                command: `${command} claude-code`,
                timeout: 10,
                type: "command",
              },
            ],
            matcher: "startup|resume|clear|compact",
          },
        ],
      },
    });
    expect(
      JSON.parse(renderSessionHookConfig("codex", TARGET)).hooks.SessionStart[0]
        .matcher,
    ).toBe("startup|resume|clear|compact|fork");
    expect(JSON.parse(renderSessionHookConfig("antigravity", TARGET))).toEqual({
      "repo-knowledge": {
        SessionStart: [
          {
            command: `${command} antigravity`,
            timeout: 10,
            type: "command",
          },
        ],
      },
    });
  });

  it("reads only the personal store and turns a read failure into a diagnostic", async () => {
    const requests: unknown[] = [];
    const ok = await runSessionStartHook("codex", {
      async collect(request) {
        requests.push(request);
        return [rule("Prefer small PRs")];
      },
    });
    expect(requests).toEqual([{ origin: "all", store: "global" }]);
    expect(ok.stdout).toContain("- Prefer small PRs");
    expect(ok.diagnostic).toBeUndefined();

    const busy = await runSessionStartHook("antigravity", {
      async collect() {
        throw new RuleExportError("RULE_EXPORT_STORE_BUSY", "busy");
      },
    });
    expect(busy).toEqual({
      diagnostic:
        "repo-knowledge hook: RULE_EXPORT_STORE_BUSY; no personal rules were added to this session",
      stdout: "",
    });
    const unknown = await runSessionStartHook("codex", {
      async collect() {
        throw new Error("boom");
      },
    });
    expect(unknown.diagnostic).toContain("SESSION_HOOK_FAILED");
  });

  it("adds the personal store's active rules at session start and never fails the session", {
    timeout: E2E_TIMEOUT_MS,
  }, async () => {
    const home = await createRuleExportHome(temporaryDirectories);
    const missing = join(home.root, "missing-home");
    const before = await snapshotTree(home.root);
    const run = (storageRoot: string, ...args: string[]) =>
      execa(process.execPath, [BIN, "hook", ...args], {
        cwd: home.workspace,
        env: { ...process.env, REPO_KNOWLEDGE_HOME: storageRoot },
        reject: false,
      });

    const [claude, antigravity, noHome, print, badAgent] = await Promise.all([
      run(home.storageRoot, "session-start", "--agent", "claude-code"),
      run(home.storageRoot, "session-start", "--agent", "antigravity"),
      run(missing, "session-start", "--agent", "codex"),
      run(home.storageRoot, "print", "--agent", "codex"),
      run(home.storageRoot, "session-start", "--agent", "cursor"),
    ]);

    expect(claude.exitCode).toBe(0);
    expect(claude.stdout).toContain(`- ${RULES.globalManual}`);
    expect(claude.stdout).toContain(`- ${RULES.globalHook}`);
    // Repository rules stay with get_rules; proposed personal rules never appear.
    expect(claude.stdout).not.toContain(RULES.repoPlain);
    expect(claude.stderr).toBe("");
    const injected = JSON.parse(antigravity.stdout);
    expect(injected.injectSteps[0].systemMessage.systemMessage).toBe(
      `${claude.stdout}\n`,
    );
    expect(noHome).toMatchObject({ exitCode: 0, stderr: "", stdout: "" });
    expect(print.exitCode).toBe(0);
    expect(
      JSON.parse(print.stdout).hooks.SessionStart[0].hooks[0].command,
    ).toContain("hook session-start --agent codex");
    expect(print.stderr).toContain("~/.codex/hooks.json");
    expect(badAgent.exitCode).toBe(2);
    expect(await snapshotTree(home.root)).toEqual(before);
  });
});
