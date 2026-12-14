import { z } from "zod";

import { renderSessionRules } from "./cli-render.js";
import type { RuleExporter } from "./rule-export-service.js";
import { shellQuote } from "./sync-schedule.js";

/**
 * Agents whose session-start hook can add personal rules to the context.
 * Claude Code and Codex add plain stdout; Antigravity reads `injectSteps`.
 */
export const SessionHookAgentSchema = z.enum([
  "claude-code",
  "codex",
  "antigravity",
]);
export type SessionHookAgent = z.infer<typeof SessionHookAgentSchema>;

/** Where the hook command finds this installation and its storage. */
export interface SessionHookTarget {
  readonly binPath: string;
  readonly nodePath: string;
  readonly storageRoot: string;
}

/** Seconds an agent waits for the hook; export itself gives up after ~2 s. */
const SESSION_HOOK_TIMEOUT_SECONDS = 10;

/** The configuration file each agent reads user-scope hooks from. */
export const SESSION_HOOK_CONFIG_PATHS: Readonly<
  Record<SessionHookAgent, string>
> = {
  antigravity: "~/.gemini/config/hooks.json",
  "claude-code": "~/.claude/settings.json",
  codex: "~/.codex/hooks.json",
};

/**
 * The shell command an agent runs at session start. The storage root and the
 * Node binary are pinned so the hook reads the same store as this CLI even
 * when the agent starts with another environment or PATH.
 */
export function sessionHookCommand(
  agent: SessionHookAgent,
  target: SessionHookTarget,
): string {
  return [
    `REPO_KNOWLEDGE_HOME=${shellQuote(target.storageRoot)}`,
    shellQuote(target.nodePath),
    shellQuote(target.binPath),
    "hook",
    "session-start",
    "--agent",
    agent,
  ].join(" ");
}

/**
 * Renders the JSON fragment to merge into the agent's hook file. Nothing is
 * written: those files also hold the user's own settings and hooks.
 */
export function renderSessionHookConfig(
  agent: SessionHookAgent,
  target: SessionHookTarget,
): string {
  const handler = {
    command: sessionHookCommand(agent, target),
    timeout: SESSION_HOOK_TIMEOUT_SECONDS,
    type: "command",
  };
  const fragment =
    agent === "antigravity"
      ? // Antigravity keys hooks by name and ignores matchers on SessionStart.
        { "repo-knowledge": { SessionStart: [handler] } }
      : {
          hooks: {
            SessionStart: [
              {
                hooks: [handler],
                // Re-add the rules after compaction and in cleared or resumed sessions.
                matcher:
                  agent === "codex"
                    ? "startup|resume|clear|compact|fork"
                    : "startup|resume|clear|compact",
              },
            ],
          },
        };
  return `${JSON.stringify(fragment, null, 2)}\n`;
}

/** Wraps the rule text in the payload the agent's session-start hook expects. */
export function formatSessionHookOutput(
  agent: SessionHookAgent,
  text: string,
): string {
  if (agent !== "antigravity") return text;
  return `${JSON.stringify({
    injectSteps: [{ systemMessage: { systemMessage: text } }],
  })}\n`;
}

export interface SessionHookResult {
  /** A one-line reason when no rules could be read; the session still starts. */
  readonly diagnostic?: string;
  /** The payload for stdout; empty when there is nothing to add. */
  readonly stdout: string;
}

/**
 * Keeps the generated rules skill current; implemented by the skill service.
 * Only its result shape matters here, so this module does not depend on it.
 */
export interface SessionSkillRefresher {
  readonly skillName: string;
  refresh(): Promise<{
    readonly agents?: readonly SessionHookAgent[];
    readonly state: string;
  }>;
}

/**
 * Reads the personal store's active rules for one session start. It never
 * throws: a hook that fails would only add noise to the session, so a read
 * failure leaves the context unchanged and is reported on stderr.
 *
 * With an installed rules skill, the hook first brings it up to date and
 * then adds only rules without a scope; scoped rules stay in the skill and
 * are read when the agent changes a matching file.
 */
export async function runSessionStartHook(
  agent: SessionHookAgent,
  exporter: RuleExporter,
  skill?: SessionSkillRefresher,
): Promise<SessionHookResult> {
  let skillName: string | undefined;
  let skillDiagnostic: string | undefined;
  if (skill !== undefined) {
    try {
      const refreshed = await skill.refresh();
      if (refreshed.agents?.includes(agent) === true)
        skillName = skill.skillName;
    } catch (error) {
      skillDiagnostic = `repo-knowledge hook: ${errorCode(error)}; the rules skill was not updated`;
    }
  }
  try {
    const rules = await exporter.collect({ origin: "all", store: "global" });
    const text = renderSessionRules(rules, skillName);
    return {
      ...(skillDiagnostic === undefined ? {} : { diagnostic: skillDiagnostic }),
      stdout: text === undefined ? "" : formatSessionHookOutput(agent, text),
    };
  } catch (error) {
    return {
      diagnostic: `repo-knowledge hook: ${errorCode(error)}; no personal rules were added to this session`,
      stdout: "",
    };
  }
}

function errorCode(error: unknown): string {
  return typeof (error as { code?: unknown } | null)?.code === "string"
    ? (error as { code: string }).code
    : "SESSION_HOOK_FAILED";
}
