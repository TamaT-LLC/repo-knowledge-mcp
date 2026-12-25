import { describe, expect, it } from "vitest";

import { errorCodeOf, hasErrorCode } from "../src/error-code.js";

describe("error codes", () => {
  it("reads the string code of an error", () => {
    const error = Object.assign(new Error("missing"), { code: "ENOENT" });

    expect(errorCodeOf(error)).toBe("ENOENT");
    expect(hasErrorCode(error, "ENOENT")).toBe(true);
    expect(hasErrorCode(error, "EINVAL", "ENOENT")).toBe(true);
    expect(hasErrorCode(error, "EEXIST")).toBe(false);
  });

  it.each([null, undefined, "ENOENT", new Error("no code"), { code: 2 }])(
    "treats %j as carrying no code",
    (value) => {
      expect(errorCodeOf(value)).toBeUndefined();
      expect(hasErrorCode(value, "ENOENT")).toBe(false);
    },
  );
});
