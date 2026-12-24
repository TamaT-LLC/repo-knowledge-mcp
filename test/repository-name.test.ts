import { describe, expect, it } from "vitest";

import { splitRepositoryName } from "../src/repository-name.js";

describe("splitRepositoryName", () => {
  it("splits an owner/name repository name", () => {
    expect(splitRepositoryName("owner/repo.name")).toEqual({
      name: "repo.name",
      owner: "owner",
    });
  });

  it.each(["", "owner", "owner/", "/name", "owner/name/extra"])(
    "rejects %j",
    (value) => {
      expect(() => splitRepositoryName(value)).toThrow("owner/name form");
    },
  );
});
