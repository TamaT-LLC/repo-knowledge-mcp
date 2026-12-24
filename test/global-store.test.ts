import { describe, expect, it } from "vitest";

import { alwaysReturnRefusal } from "../src/global-store.js";

const MCP = { actor: "mcp", caller_repo_id: "R_repo" } as const;
const CLI = { actor: "cli" } as const;
const ENABLE = {
  actor: CLI,
  current: undefined,
  enabled: true,
  isActive: true,
  known: true,
  reservedCount: 0,
} as const;

describe("alwaysReturnRefusal", () => {
  it.each([
    ["enables an active rule", ENABLE, null],
    ["does not know the rule", { ...ENABLE, known: false }, "not_global"],
    ["finds the rule inactive", { ...ENABLE, isActive: false }, "not_active"],
    ["has no slot left", { ...ENABLE, reservedCount: 3 }, "limit_reached"],
    [
      "re-enables a rule that already holds a slot",
      { ...ENABLE, current: CLI, reservedCount: 3 },
      null,
    ],
    [
      "clears from MCP what the CLI set",
      { ...ENABLE, actor: MCP, current: CLI, enabled: false },
      "set_by_cli",
    ],
    [
      "clears from MCP what MCP set",
      { ...ENABLE, actor: MCP, current: MCP, enabled: false },
      null,
    ],
    [
      "enables from MCP what the CLI set",
      { ...ENABLE, actor: MCP, current: CLI },
      null,
    ],
    [
      "clears from MCP a rule that is gone",
      {
        ...ENABLE,
        actor: MCP,
        current: MCP,
        enabled: false,
        isActive: false,
        known: false,
      },
      "not_global",
    ],
    [
      "clears from MCP a rule that is inactive",
      { ...ENABLE, actor: MCP, current: MCP, enabled: false, isActive: false },
      "not_active",
    ],
    [
      "clears from the CLI a rule that is gone",
      {
        ...ENABLE,
        current: MCP,
        enabled: false,
        isActive: false,
        known: false,
      },
      null,
    ],
    [
      "clears from the CLI a setting that does not exist",
      { ...ENABLE, enabled: false, isActive: false, known: false },
      "not_global",
    ],
  ] as const)("answers when it %s", (_, request, expected) => {
    expect(alwaysReturnRefusal(request)).toBe(expected);
  });
});
