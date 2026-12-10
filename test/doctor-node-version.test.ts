import { describe, expect, it } from "vitest";

import { isSupportedNodeVersion } from "../src/doctor/util.js";

describe("isSupportedNodeVersion", () => {
  it("accepts the engines.node floors and newer releases", () => {
    expect(isSupportedNodeVersion("22.24.0")).toBe(true);
    expect(isSupportedNodeVersion("24.24.0")).toBe(true);
    expect(isSupportedNodeVersion("24.25.1")).toBe(true);
    expect(isSupportedNodeVersion("26.0.0")).toBe(true);
  });

  it("rejects releases below the floors and unsupported lines", () => {
    expect(isSupportedNodeVersion("22.23.5")).toBe(false);
    expect(isSupportedNodeVersion("24.23.9")).toBe(false);
    expect(isSupportedNodeVersion("23.11.0")).toBe(false);
    expect(isSupportedNodeVersion("20.19.0")).toBe(false);
    expect(isSupportedNodeVersion("latest")).toBe(false);
  });
});
