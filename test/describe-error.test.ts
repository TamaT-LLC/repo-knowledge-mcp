import { inspect } from "node:util";

import { describe, expect, it } from "vitest";
import { z } from "zod";

import { describeError } from "./support/describe-error.js";

// test:compiled compares what each parser threw through describeError, with
// isDeepStrictEqual and inspect; inspect would print any stack it reaches.
const same = (a: unknown, b: unknown) =>
  inspect(describeError(a), { depth: Number.POSITIVE_INFINITY }) ===
  inspect(describeError(b), { depth: Number.POSITIVE_INFINITY });

describe("describeError", () => {
  it("leaves out the stacks of the error and of an Error cause", () => {
    // Made on different lines, so every stack differs.
    const first = new Error("outer", { cause: new Error("inner") });
    const second = new Error("outer", { cause: new Error("inner") });
    expect(first.stack).not.toBe(second.stack);
    expect(same(first, second)).toBe(true);
    expect(describeError(first)).toStrictEqual({
      cause: { cause: undefined, message: "inner", name: "Error" },
      message: "outer",
      name: "Error",
    });
  });

  it("still tells apart errors whose cause differs", () => {
    expect(
      same(
        new Error("outer", { cause: new Error("a") }),
        new Error("outer", { cause: new Error("b") }),
      ),
    ).toBe(false);
  });

  it("stops at a cause that loops back", () => {
    const error = new Error("loop");
    error.cause = error;
    expect(describeError(error)).toStrictEqual({
      cause: "[Circular]",
      message: "loop",
      name: "Error",
    });
  });

  it("compares a ZodError by its issues and other values as they are", () => {
    const zodError = z.string().safeParse(1).error;
    expect(describeError(zodError)).toBe(zodError?.issues);
    expect(describeError("text")).toBe("text");
  });
});
