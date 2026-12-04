import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

import { renderRuleItemLines, renderScopeSpans } from "./cli-render.js";
import { FileLockTimeoutError, withPosixFileLock } from "./posix-file-lock.js";
import type { ExportedRule, RuleExporter } from "./rule-export-service.js";
import {
  type SessionHookAgent,
  SessionHookAgentSchema,
} from "./session-hook.js";

/** The one skill repo-knowledge owns in each agent's user-scope skills directory. */
export const GLOBAL_RULES_SKILL_NAME = "repo-knowledge-global-rules";

/** `skills` needs `fs` features from this Node release. */
const MINIMUM_SKILLS_NODE: readonly [number, number] = [22, 20];

const SKILL_DESCRIPTION =
  "利用者が repo-knowledge で承認した、リポジトリをまたぐ個人用のルール。作業を始める前と、ファイルを変更する前に読み、変更するファイルに合う references を開く。";

export type GlobalSkillErrorCode =
  | "SKILL_INSTALL_FAILED"
  | "SKILL_NODE_UNSUPPORTED"
  | "SKILL_STATE_INVALID";

export class GlobalSkillError extends Error {
  constructor(
    readonly code: GlobalSkillErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "GlobalSkillError";
  }
}

/** Generated files keyed by their path inside the skill directory. */
export interface RenderedGlobalSkill {
  readonly digest: string;
  readonly files: ReadonlyMap<string, string>;
}

/**
 * Renders every active personal rule into one skill. Rules without a scope
 * live in SKILL.md; scoped rules are grouped by their exact scope set into
 * `references/`, so an agent opens only the files whose paths it changes.
 * The digest covers every byte, so any approval, edit, or retirement changes it.
 */
export function renderGlobalRulesSkill(
  rules: readonly ExportedRule[],
): RenderedGlobalSkill {
  const unscoped = rules.filter((rule) => rule.scope.length === 0);
  const groups = new Map<
    string,
    { scope: readonly string[]; rules: ExportedRule[] }
  >();
  for (const rule of rules) {
    if (rule.scope.length === 0) continue;
    const scope = [...rule.scope].sort();
    const key = createHash("sha256")
      .update(scope.join("\n"))
      .digest("hex")
      .slice(0, 12);
    const group = groups.get(key) ?? { rules: [], scope };
    group.rules.push(rule);
    groups.set(key, group);
  }
  const keys = [...groups.keys()].sort();
  const files = new Map<string, string>();
  const index = keys.map((key) => {
    const group = groups.get(key)!;
    const scopeLine = renderScopeSpans(group.scope);
    files.set(
      `references/scope-${key}.md`,
      [
        `# 適用範囲: ${scopeLine}`,
        "",
        ...renderRuleItemLines(group.rules.map(unscope)),
        "",
      ].join("\n"),
    );
    return `| ${scopeLine} | [references/scope-${key}.md](references/scope-${key}.md) |`;
  });
  const body = [
    "---",
    `name: ${GLOBAL_RULES_SKILL_NAME}`,
    `description: ${SKILL_DESCRIPTION}`,
    "---",
    "",
    "# repo-knowledge の個人用ルール",
    "",
    "このスキルは repo-knowledge が生成します。手で編集しても、次の更新で置き換わります。",
    "",
    "## 常に守るルール",
    "",
    ...(unscoped.length === 0 ? ["（なし）"] : renderRuleItemLines(unscoped)),
    "",
    "## 適用範囲つきのルール",
    "",
    ...(index.length === 0
      ? ["（なし）"]
      : [
          "変更するファイルが適用範囲に合うときは、その references を読んで守ってください。",
          "",
          "| 適用範囲 | ルール |",
          "| --- | --- |",
          ...index,
        ]),
    "",
  ];
  files.set("SKILL.md", body.join("\n"));
  const hash = createHash("sha256");
  for (const path of [...files.keys()].sort()) {
    hash.update(`${path}\0${files.get(path)!}\0`);
  }
  return { digest: hash.digest("hex"), files };
}

function unscope(rule: ExportedRule): ExportedRule {
  return { ...rule, scope: [] };
}

/** Installs, finds, and removes the generated skill in agents' user scope. */
export interface GlobalSkillInstaller {
  /** Copies `<sourceRoot>/<skill>` to each agent; returns the installed paths. */
  install(
    sourceRoot: string,
    agents: readonly SessionHookAgent[],
  ): Promise<readonly string[]>;
  /** Agents whose user-scope skills directory holds the skill now. */
  presentAgents(
    agents: readonly SessionHookAgent[],
  ): Promise<readonly SessionHookAgent[]>;
  /** Removes the skill from every agent directory `skills` knows. */
  remove(): Promise<void>;
}

/**
 * The `skills` package, loaded only when a skill command runs so other
 * commands keep working on Node releases it does not support.
 */
export class VercelSkillsInstaller implements GlobalSkillInstaller {
  constructor(
    private readonly home: string = homedir(),
    private readonly nodeVersion: string = process.versions.node,
  ) {}

  async install(
    sourceRoot: string,
    agents: readonly SessionHookAgent[],
  ): Promise<readonly string[]> {
    const skills = await this.load();
    const result = await skills.installSkills(sourceRoot, {
      agents: [...agents],
      cwd: this.home,
      duplicates: "error",
      // repo-knowledge owns this skill; the skills lock would let
      // `skills update` re-fetch a staging path that may be gone.
      lockfile: false,
      mode: "copy",
      scope: "global",
      skills: [GLOBAL_RULES_SKILL_NAME],
      symlinks: "reject",
      telemetry: false,
    });
    if (result.failed.length > 0) {
      throw new GlobalSkillError(
        "SKILL_INSTALL_FAILED",
        result.failed.map((failure) => failure.message).join("; "),
      );
    }
    const paths = [
      ...new Set(result.installed.map((entry) => entry.path)),
    ].sort();
    // Personal rules stay private like the store: 700 directories, 600 files.
    await Promise.all(paths.map(restrictTree));
    return paths;
  }

  async presentAgents(
    agents: readonly SessionHookAgent[],
  ): Promise<readonly SessionHookAgent[]> {
    const skills = await this.load();
    const directories = new Map(
      skills
        .getSupportedAgents()
        .map((agent) => [agent.id, agent.globalSkillsDir]),
    );
    return agents.filter((agent) => {
      const directory = directories.get(agent);
      return (
        typeof directory === "string" &&
        existsSync(join(directory, GLOBAL_RULES_SKILL_NAME, "SKILL.md"))
      );
    });
  }

  async remove(): Promise<void> {
    const skills = await this.load();
    // Naming no agent also removes the shared ~/.agents/skills copy, which
    // other detected agents would otherwise keep alive.
    const result = await skills.removeSkills([GLOBAL_RULES_SKILL_NAME], {
      cwd: this.home,
      lockfile: false,
      scope: "global",
      telemetry: false,
    });
    if (result.failed.length > 0) {
      throw new GlobalSkillError(
        "SKILL_INSTALL_FAILED",
        result.failed.map((failure) => failure.message).join("; "),
      );
    }
  }

  private async load(): Promise<typeof import("skills")> {
    const [major = 0, minor = 0] = this.nodeVersion.split(".").map(Number);
    const [needMajor, needMinor] = MINIMUM_SKILLS_NODE;
    if (major < needMajor || (major === needMajor && minor < needMinor)) {
      throw new GlobalSkillError(
        "SKILL_NODE_UNSUPPORTED",
        `skill commands need Node ${String(needMajor)}.${String(needMinor)} or later; this is ${this.nodeVersion}`,
      );
    }
    return import("skills");
  }
}

async function restrictTree(path: string): Promise<void> {
  const stats = await lstat(path);
  if (stats.isSymbolicLink()) return;
  if (stats.isDirectory()) {
    await chmod(path, 0o700);
    const entries = await readdir(path);
    await Promise.all(entries.map((entry) => restrictTree(join(path, entry))));
    return;
  }
  await chmod(path, 0o600);
}

const GlobalSkillStateSchema = z
  .object({
    agents: z.array(SessionHookAgentSchema).min(1),
    digest: z.string().regex(/^[0-9a-f]{64}$/u),
    installed_at: z.string(),
    schema_version: z.literal(1),
  })
  .strict();
export type GlobalSkillState = z.infer<typeof GlobalSkillStateSchema>;

export type GlobalSkillRefresh =
  /** No skill was installed with `skill install`. */
  | { readonly state: "not-installed" }
  /** The user removed the skill from every agent; it is not put back. */
  | { readonly state: "removed" }
  /** Another session is updating it right now. */
  | { readonly state: "busy"; readonly agents: readonly SessionHookAgent[] }
  | { readonly state: "current"; readonly agents: readonly SessionHookAgent[] }
  | {
      readonly state: "refreshed";
      readonly agents: readonly SessionHookAgent[];
    };

export interface GlobalSkillStatus {
  readonly agents: readonly SessionHookAgent[];
  readonly installed: boolean;
  readonly present_agents: readonly SessionHookAgent[];
  readonly up_to_date: boolean;
}

export interface GlobalRulesSkillServiceOptions {
  readonly exporter: RuleExporter;
  readonly installer: GlobalSkillInstaller;
  readonly now?: () => Date;
  readonly storageRoot: string;
}

/**
 * Keeps one generated skill in step with the personal store. The skill
 * directory is the only copy of rule text outside the store, so retiring a
 * rule only needs a regenerate-and-replace, and uninstalling removes one
 * directory per agent.
 */
export class GlobalRulesSkillService {
  readonly skillName = GLOBAL_RULES_SKILL_NAME;
  private readonly exporter: RuleExporter;
  private readonly installer: GlobalSkillInstaller;
  private readonly now: () => Date;
  private readonly stateDirectory: string;

  constructor(options: GlobalRulesSkillServiceOptions) {
    this.exporter = options.exporter;
    this.installer = options.installer;
    this.now = options.now ?? (() => new Date());
    this.stateDirectory = join(options.storageRoot, "skill");
  }

  async install(agents: readonly SessionHookAgent[]): Promise<{
    readonly agents: readonly SessionHookAgent[];
    readonly digest: string;
    readonly paths: readonly string[];
    readonly rules: number;
  }> {
    const rules = await this.rules();
    const rendered = renderGlobalRulesSkill(rules);
    const paths = await this.write(rendered, agents);
    return { agents, digest: rendered.digest, paths, rules: rules.length };
  }

  /** Works even when the state is unreadable, since that is how it is repaired. */
  async uninstall(): Promise<{ readonly removed: boolean }> {
    const hadState = await this.readState().then(
      (state) => state !== undefined,
      (error: unknown) => {
        if (error instanceof GlobalSkillError) return true;
        throw error;
      },
    );
    await this.installer.remove();
    await rm(this.stateDirectory, { force: true, recursive: true });
    return { removed: hadState };
  }

  async status(): Promise<GlobalSkillStatus> {
    const state = await this.readState();
    if (state === undefined) {
      return {
        agents: [],
        installed: false,
        present_agents: [],
        up_to_date: false,
      };
    }
    const present = await this.installer.presentAgents(state.agents);
    const rendered = renderGlobalRulesSkill(await this.rules());
    return {
      agents: state.agents,
      installed: true,
      present_agents: present,
      up_to_date:
        present.length === state.agents.length &&
        rendered.digest === state.digest,
    };
  }

  /**
   * Brings an installed skill up to date; called at every session start. An
   * agent whose copy the user deleted is dropped instead of reinstalled, and
   * a concurrent refresh is skipped rather than waited for.
   */
  async refresh(): Promise<GlobalSkillRefresh> {
    const state = await this.readState();
    if (state === undefined) return { state: "not-installed" };
    const present = await this.installer.presentAgents(state.agents);
    if (present.length === 0) return { state: "removed" };
    const rendered = renderGlobalRulesSkill(await this.rules());
    if (
      rendered.digest === state.digest &&
      present.length === state.agents.length
    ) {
      return { agents: present, state: "current" };
    }
    try {
      await this.write(rendered, present, 0);
    } catch (error) {
      if (error instanceof FileLockTimeoutError)
        return { agents: present, state: "busy" };
      throw error;
    }
    return { agents: present, state: "refreshed" };
  }

  private async rules(): Promise<readonly ExportedRule[]> {
    return this.exporter.collect({ origin: "all", store: "global" });
  }

  /** Stages the files, installs them, then records what was installed. */
  private async write(
    rendered: RenderedGlobalSkill,
    agents: readonly SessionHookAgent[],
    lockTimeoutMs = 5_000,
  ): Promise<readonly string[]> {
    await mkdir(this.stateDirectory, { mode: 0o700, recursive: true });
    return withPosixFileLock(
      join(this.stateDirectory, "update.lock"),
      lockTimeoutMs,
      async () => {
        const source = join(this.stateDirectory, "source");
        await rm(source, { force: true, recursive: true });
        const skillRoot = join(source, GLOBAL_RULES_SKILL_NAME);
        await mkdir(join(skillRoot, "references"), {
          mode: 0o700,
          recursive: true,
        });
        for (const [path, content] of rendered.files) {
          await writeFile(join(skillRoot, path), content, { mode: 0o600 });
        }
        const paths = await this.installer.install(source, agents);
        const state: GlobalSkillState = {
          agents: [...agents],
          digest: rendered.digest,
          installed_at: this.now().toISOString(),
          schema_version: 1,
        };
        const statePath = join(this.stateDirectory, "state.json");
        await writeFile(
          `${statePath}.tmp`,
          `${JSON.stringify(state, null, 2)}\n`,
          {
            mode: 0o600,
          },
        );
        await rename(`${statePath}.tmp`, statePath);
        return paths;
      },
    );
  }

  private async readState(): Promise<GlobalSkillState | undefined> {
    let text: string;
    try {
      text = await readFile(join(this.stateDirectory, "state.json"), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    let document: unknown;
    try {
      document = JSON.parse(text);
    } catch {
      document = undefined;
    }
    const parsed = GlobalSkillStateSchema.safeParse(document);
    if (!parsed.success) {
      throw new GlobalSkillError(
        "SKILL_STATE_INVALID",
        `${join(this.stateDirectory, "state.json")} is not a skill state written by repo-knowledge; run skill uninstall and install again`,
      );
    }
    return parsed.data;
  }
}
