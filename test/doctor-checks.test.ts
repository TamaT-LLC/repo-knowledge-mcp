import { describe, expect, it } from "vitest";

import { parseRepoKnowledgeConfig } from "../src/config.js";
import { resolveLocalBinding } from "../src/doctor/checks-github.js";
import { transmissionConsent } from "../src/doctor/checks-runtime.js";

const REPO_ID = "R_repo";

describe("resolveLocalBinding", () => {
  const entry = { aliases: ["old/name"], currentName: "new/name", path: "p" };
  const entries = new Map([[REPO_ID, entry]]);
  const identity = { currentName: "new/name", repoId: REPO_ID };

  it.each([
    ["the current name", "new/name", null],
    ["an alias", "old/name", null],
    ["the GitHub identity alone", null, identity],
  ])("binds by %s", (_, target, known) => {
    expect(resolveLocalBinding(entries, target, known)).toEqual({
      entry,
      kind: "bound",
      repoId: REPO_ID,
    });
  });

  it("reports a rename seen on GitHub", () => {
    expect(
      resolveLocalBinding(entries, "new/name", {
        currentName: "newer/name",
        repoId: REPO_ID,
      }),
    ).toMatchObject({ githubName: "newer/name", kind: "renamed" });
  });

  it("reports a name that GitHub gives to another repository", () => {
    expect(
      resolveLocalBinding(entries, "new/name", {
        ...identity,
        repoId: "R_other",
      }),
    ).toEqual({
      githubRepoId: "R_other",
      kind: "identity_conflict",
      registryRepoId: REPO_ID,
    });
  });

  it("does not choose between two entries that share a name", () => {
    expect(
      resolveLocalBinding(
        new Map([...entries, ["R_other", entry]]),
        "new/name",
        identity,
      ),
    ).toEqual({ kind: "ambiguous_name" });
  });

  it.each([
    ["an unknown name", "no/entry", null],
    ["nothing to look up", null, null],
    ["an unknown identity", null, { ...identity, repoId: "R_other" }],
  ])("is unregistered for %s", (_, target, known) => {
    expect(resolveLocalBinding(entries, target, known)).toEqual({
      kind: "unregistered",
    });
  });
});

describe("transmissionConsent", () => {
  const config = parseRepoKnowledgeConfig({
    llm: {
      allowCloudTransmission: true,
      mode: "anthropic",
      model: "claude",
    },
    mergeClassifier: { allowCloudTransmission: true, mode: "provider" },
    repoPolicies: { "owner/closed": { allowCloudTransmission: false } },
  });

  it("uses the global consent without a repository", () => {
    expect(transmissionConsent(config, null)).toEqual({
      mergeClassifier: {
        effective_consent: true,
        enabled: false,
        global_consent: true,
        repository_override: null,
      },
      provider: {
        effective_consent: true,
        enabled: true,
        global_consent: true,
        repository_override: null,
      },
    });
  });

  it("lets a repository opt out", () => {
    expect(transmissionConsent(config, "owner/closed").provider).toEqual({
      effective_consent: false,
      enabled: false,
      global_consent: true,
      repository_override: false,
    });
  });
});
