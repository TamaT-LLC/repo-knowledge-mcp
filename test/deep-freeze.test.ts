import { describe, expect, it } from "vitest";

import { deepFreezeJson } from "../src/deep-freeze.js";

describe("deepFreezeJson", () => {
  it("freezes nested objects and arrays and returns the same value", () => {
    const value = { list: [{ name: "a" }], nested: { count: 1 } };

    expect(deepFreezeJson(value)).toBe(value);
    expect(Object.isFrozen(value)).toBe(true);
    expect(Object.isFrozen(value.list)).toBe(true);
    expect(Object.isFrozen(value.list[0])).toBe(true);
    expect(Object.isFrozen(value.nested)).toBe(true);
  });

  it.each([null, 1, "text", true])("returns %j as it is", (value) => {
    expect(deepFreezeJson(value)).toBe(value);
  });
});
