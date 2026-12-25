import { describe, expect, it } from "vitest";

import { readCommandOptions, UsageError } from "../src/command-options.js";

const KNOWN = { switches: ["--live"], values: ["--log", "--out"] } as const;

describe("readCommandOptions", () => {
  it("reads values and switches in any order", () => {
    const options = readCommandOptions(
      ["--out", "o.json", "--live", "--log", "l.jsonl"],
      KNOWN,
    );

    expect(options.value("--out")).toBe("o.json");
    expect(options.value("--log")).toBe("l.jsonl");
    expect(options.has("--live")).toBe(true);
  });

  it("reports what was not given", () => {
    const options = readCommandOptions([], KNOWN);

    expect(options.value("--log")).toBeUndefined();
    expect(options.has("--live")).toBe(false);
  });

  it("uses the last of a repeated option", () => {
    expect(
      readCommandOptions(["--log", "a", "--log", "b"], KNOWN).value("--log"),
    ).toBe("b");
  });

  it.each([
    [["--nope"], "unknown argument --nope"],
    [["stray"], "unknown argument stray"],
    [["--log"], "--log requires a value"],
    [["--log", "--live"], "--log requires a value"],
  ])("rejects %j", (argv, message) => {
    expect(() => readCommandOptions(argv, KNOWN)).toThrow(
      new UsageError(message),
    );
  });
});
