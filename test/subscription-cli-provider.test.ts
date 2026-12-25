import { access, readFile, rm, writeFile } from "node:fs/promises";

import { describe, expect, it, vi } from "vitest";

import {
  CliLlmSubscriptionInspector,
  DISTILLATION_OUTPUT_JSON_SCHEMA,
  OpenAiProviderAdapter,
  SubscriptionCliProviderAdapter,
  XaiProviderAdapter,
  subscriptionOnlyEnvironment,
  type BufferedCommandExecutor,
  type BufferedCommandRequest,
  type BufferedCommandResult,
  type SubscriptionCliInvocation,
  type SubscriptionCliParsedOutput,
} from "../src/experimental.js";

describe("OpenAiProviderAdapter", () => {
  it("runs Codex exec with ChatGPT login and private schema files", async () => {
    let captured: BufferedCommandRequest | undefined;
    let capturedSchema: unknown;
    let capturedInstructions: string | undefined;
    const executor: BufferedCommandExecutor = async (request) => {
      captured = request;
      const schemaPath = argumentValue(request.args, "--output-schema");
      const outputPath = argumentValue(request.args, "--output-last-message");
      capturedSchema = JSON.parse(
        await readFile(schemaPath, "utf8"),
      ) as unknown;
      capturedInstructions = await readFile(
        `${request.cwd!}/AGENTS.md`,
        "utf8",
      );
      await writeFile(
        outputPath,
        '{"candidates":[],"skip_reason":"pr_specific"}',
        { mode: 0o600 },
      );
      return succeeded("");
    };
    const adapter = new OpenAiProviderAdapter({
      defaultModel: "gpt-test",
      environment: {
        AWS_ACCESS_KEY_ID: "must-not-be-forwarded",
        CODEX_HOME: "/home/test/.codex-custom",
        GH_TOKEN: "must-not-be-forwarded",
        GITHUB_TOKEN: "must-not-be-forwarded",
        HOME: "/home/test",
        HTTPS_PROXY: "http://proxy.internal:8080",
        LANG: "ja_JP.UTF-8",
        NODE_EXTRA_CA_CERTS: "/etc/company/ca.pem",
        OPENAI_API_KEY: "must-not-be-forwarded",
        PATH: "/usr/bin:/bin",
      },
      executor,
    });

    const result = await adapter.completeStructured({
      input: "untrusted review data",
      jsonSchema: DISTILLATION_OUTPUT_JSON_SCHEMA,
      system: "system prompt",
    });

    expect(captured).toBeDefined();
    expect(captured!.executable).toBe("codex");
    expect(captured!.input).toBe("untrusted review data");
    expect(captured!.args).toEqual(
      expect.arrayContaining([
        "exec",
        "--ephemeral",
        "--ignore-user-config",
        "--ignore-rules",
        "--strict-config",
        "--sandbox",
        "read-only",
        "--model",
        "gpt-test",
      ]),
    );
    expect(argumentValues(captured!.args, "--disable")).toEqual([
      "apps",
      "browser_use",
      "browser_use_external",
      "browser_use_full_cdp_access",
      "code_mode_host",
      "computer_use",
      "hooks",
      "image_generation",
      "multi_agent",
      "plugins",
      "shell_tool",
      "skill_search",
      "unified_exec",
      "view_image",
      "workspace_dependencies",
    ]);
    expect(argumentValues(captured!.args, "--config")).toEqual([
      'approval_policy="never"',
      'shell_environment_policy.inherit="none"',
      'web_search="disabled"',
    ]);
    expect(captured!.args).not.toContain("untrusted review data");
    expect(captured!.environment).toEqual({
      CODEX_HOME: "/home/test/.codex-custom",
      HOME: "/home/test",
      HTTPS_PROXY: "http://proxy.internal:8080",
      LANG: "ja_JP.UTF-8",
      NODE_EXTRA_CA_CERTS: "/etc/company/ca.pem",
      PATH: "/usr/bin:/bin",
    });
    expect(capturedSchema).toEqual(DISTILLATION_OUTPUT_JSON_SCHEMA);
    expect(capturedInstructions).toBe("system prompt\n");
    expect(result).toEqual({
      model: "gpt-test",
      outputText: '{"candidates":[],"skip_reason":"pr_specific"}',
      provider: "openai",
    });
    await expect(access(captured!.cwd!)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("says why Codex left no structured result", async () => {
    const complete = async (executor: BufferedCommandExecutor) =>
      new OpenAiProviderAdapter({
        defaultModel: "gpt-test",
        executor,
      }).completeStructured({
        input: "untrusted review data",
        jsonSchema: DISTILLATION_OUTPUT_JSON_SCHEMA,
        system: "system prompt",
      });

    await expect(complete(async () => succeeded(""))).rejects.toThrow(
      "Codex did not write its structured result (ENOENT)",
    );
  });

  it("preserves the provider error when temporary cleanup also fails", async () => {
    const adapter = new OpenAiProviderAdapter({
      defaultModel: "gpt-test",
      executor: async () => failed("Run `codex login`"),
      removeTemporaryDirectory: async (path) => {
        await rm(path, { force: true, recursive: true });
        throw new Error("simulated cleanup failure");
      },
    });

    await expect(
      adapter.completeStructured({
        input: "untrusted review data",
        jsonSchema: DISTILLATION_OUTPUT_JSON_SCHEMA,
        system: "system prompt",
      }),
    ).rejects.toMatchObject({ code: "AUTHENTICATION_MISSING" });
  });
});

describe("SubscriptionCliProviderAdapter", () => {
  const request = {
    input: "untrusted review data",
    jsonSchema: DISTILLATION_OUTPUT_JSON_SCHEMA,
    system: "system prompt",
  };
  const adapterWith = (
    invocation: Partial<SubscriptionCliInvocation> & {
      readonly output?: SubscriptionCliParsedOutput;
    },
    executor: BufferedCommandExecutor = async () => succeeded(""),
  ) =>
    new SubscriptionCliProviderAdapter(
      {
        cliExecutable: "fake-cli",
        createInvocation: async () => ({
          args: [],
          parseOutput: async () => invocation.output ?? { outputText: "{}" },
          ...invocation,
        }),
        displayName: "Fake",
        provider: "xai",
      },
      { defaultModel: "configured", executor },
    );

  it("trims the output, and reports the model and response ID it was given", async () => {
    await expect(
      adapterWith({
        output: { model: "resolved", outputText: " {} \n", responseId: "id" },
      }).completeStructured(request),
    ).resolves.toEqual({
      model: "resolved",
      outputText: "{}",
      provider: "xai",
      responseId: "id",
    });
  });

  it.each([
    [
      "empty output",
      "Fake CLI returned empty structured output",
      { outputText: " \n" },
    ],
    ["a blank model", "response model", { model: " ", outputText: "{}" }],
    ["a blank response ID", "responseId", { outputText: "{}", responseId: "" }],
  ])("refuses %s", async (_, message, output) => {
    await expect(
      adapterWith({ output }).completeStructured(request),
    ).rejects.toThrow(message);
  });

  it("wraps a failure to prepare or to parse", async () => {
    const cause = new Error("disk full");
    const definition = {
      cliExecutable: "fake-cli",
      displayName: "Fake",
      provider: "xai" as const,
    };

    await expect(
      new SubscriptionCliProviderAdapter(
        { ...definition, createInvocation: async () => Promise.reject(cause) },
        { defaultModel: "configured" },
      ).completeStructured(request),
    ).rejects.toMatchObject({
      cause,
      code: "PROVIDER_REQUEST_FAILED",
      message: expect.stringContaining("input could not be prepared"),
    });
    await expect(
      adapterWith({
        parseOutput: async () => Promise.reject(cause),
      }).completeStructured(request),
    ).rejects.toMatchObject({
      cause,
      code: "PROVIDER_RESPONSE_INVALID",
      message: expect.stringContaining("returned invalid structured output"),
    });
  });

  it("hands the caller's cancellation to the CLI", async () => {
    const requests: BufferedCommandRequest[] = [];
    const adapter = adapterWith({}, async (command) => {
      requests.push(command);
      return succeeded("");
    });
    const { signal } = new AbortController();

    await adapter.completeStructured({ ...request, signal });
    await adapter.completeStructured(request);

    expect(requests[0]!.signal).toBe(signal);
    expect(requests[1]).not.toHaveProperty("signal");
  });

  it.each([
    ["reports", async () => ({ ...failed(""), code: "ENOENT" })],
    [
      "throws",
      async () =>
        Promise.reject(Object.assign(new Error("spawn"), { code: "ENOENT" })),
    ],
  ] as const)(
    "says that the CLI is not installed when the runner %s it",
    async (_, executor) => {
      await expect(
        adapterWith({}, executor).completeStructured(request),
      ).rejects.toMatchObject({
        code: "INVALID_CONFIGURATION",
        message: expect.stringContaining(
          "Fake CLI (fake-cli) is not installed or executable",
        ),
      });
    },
  );
});

describe("XaiProviderAdapter", () => {
  it("runs Grok in OAuth-only structured headless mode", async () => {
    let captured: BufferedCommandRequest | undefined;
    let capturedPrompt: string | undefined;
    const executor: BufferedCommandExecutor = async (request) => {
      captured = request;
      capturedPrompt = await readFile(
        argumentValue(request.args, "--prompt-file"),
        "utf8",
      );
      return succeeded(
        JSON.stringify({
          modelUsage: { "grok-test-resolved": {} },
          requestId: "request_123",
          sessionId: "session_123",
          stopReason: "end_turn",
          structuredOutput: {
            candidates: [],
            skip_reason: "pr_specific",
          },
          text: '{"candidates":[],"skip_reason":"pr_specific"}',
        }),
      );
    };
    const adapter = new XaiProviderAdapter({
      defaultModel: "grok-test",
      environment: {
        PATH: process.env.PATH,
        XAI_API_KEY: "must-not-be-forwarded",
      },
      executor,
    });

    const result = await adapter.completeStructured({
      input: "untrusted review data",
      jsonSchema: DISTILLATION_OUTPUT_JSON_SCHEMA,
      system: "system prompt",
    });

    expect(captured).toBeDefined();
    expect(captured!.executable).toBe("grok");
    expect(captured!.args).toEqual(
      expect.arrayContaining([
        "--oauth",
        "--output-format",
        "json",
        "--model",
        "grok-test",
        "--tools",
        "",
        "--no-subagents",
        "--no-memory",
      ]),
    );
    expect(captured!.args).not.toContain("untrusted review data");
    expect(capturedPrompt).toBe("untrusted review data");
    expect(captured!.environment).not.toHaveProperty("XAI_API_KEY");
    expect(captured!.environment).toMatchObject({
      GROK_DISABLE_API_KEY_AUTH: "1",
    });
    expect(result).toEqual({
      model: "grok-test-resolved",
      outputText: '{"candidates":[],"skip_reason":"pr_specific"}',
      provider: "xai",
      responseId: "request_123",
    });
    await expect(access(captured!.cwd!)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});

describe("CliLlmSubscriptionInspector", () => {
  it.each([
    {
      executable: "claude",
      method: "claude.ai",
      mode: "anthropic" as const,
      stdout: JSON.stringify({
        apiProvider: "firstParty",
        authMethod: "claude.ai",
        loggedIn: true,
        subscriptionType: "pro",
      }),
    },
    {
      executable: "codex",
      method: "ChatGPT",
      mode: "openai" as const,
      stdout: "Logged in using ChatGPT\n",
    },
    {
      executable: "grok",
      method: "grok.com",
      mode: "xai" as const,
      stdout: "You are logged in with grok.com.\n",
    },
  ])("accepts the $mode subscription login", async (fixture) => {
    let captured: BufferedCommandRequest | undefined;
    const inspector = new CliLlmSubscriptionInspector({
      environment: {
        ANTHROPIC_API_KEY: "not-forwarded",
        AWS_SECRET_ACCESS_KEY: "not-forwarded",
        GH_TOKEN: "not-forwarded",
        GITHUB_TOKEN: "not-forwarded",
        HOME: "/home/test",
        OPENAI_API_KEY: "not-forwarded",
        PATH: "/usr/bin:/bin",
        XAI_API_KEY: "not-forwarded",
      },
      executor: async (request) => {
        captured = request;
        return succeeded(fixture.stdout);
      },
    });

    await expect(inspector.inspect(fixture.mode)).resolves.toEqual({
      authenticated: true,
      cliAvailable: true,
      method: fixture.method,
    });
    expect(captured!.executable).toBe(fixture.executable);
    expect(captured!.environment).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(captured!.environment).not.toHaveProperty("OPENAI_API_KEY");
    expect(captured!.environment).not.toHaveProperty("XAI_API_KEY");
    expect(captured!.environment).not.toHaveProperty("AWS_SECRET_ACCESS_KEY");
    expect(captured!.environment).not.toHaveProperty("GH_TOKEN");
    expect(captured!.environment).not.toHaveProperty("GITHUB_TOKEN");
  });

  it.each([
    ["an API key", { authMethod: "api_key" }],
    ["another API provider", { apiProvider: "bedrock" }],
    ["nobody logged in", { loggedIn: false }],
    ["a free plan", { subscriptionType: "free" }],
    ["no plan", { subscriptionType: "" }],
  ])("does not take %s for a Claude subscription", async (_, change) => {
    const inspector = new CliLlmSubscriptionInspector({
      executor: async () =>
        succeeded(
          JSON.stringify({
            apiProvider: "firstParty",
            authMethod: "claude.ai",
            loggedIn: true,
            subscriptionType: "pro",
            ...change,
          }),
        ),
    });

    await expect(inspector.inspect("anthropic")).resolves.toEqual({
      authenticated: false,
      cliAvailable: true,
    });
  });

  it("does not take a status that is not JSON for a login", async () => {
    const inspector = new CliLlmSubscriptionInspector({
      executor: async () => succeeded("Welcome to Claude Code!"),
    });

    await expect(inspector.inspect("anthropic")).resolves.toEqual({
      authenticated: false,
      cliAvailable: true,
    });
  });

  it("rejects API-key Codex login status", async () => {
    const inspector = new CliLlmSubscriptionInspector({
      executor: async () => succeeded("Logged in using an API key\n"),
    });

    await expect(inspector.inspect("openai")).resolves.toEqual({
      authenticated: false,
      cliAvailable: true,
    });
  });

  it("distinguishes a missing CLI", async () => {
    const inspector = new CliLlmSubscriptionInspector({
      executor: vi.fn(async () => ({ ...failed(""), code: "ENOENT" })),
    });

    await expect(inspector.inspect("xai")).resolves.toEqual({
      authenticated: false,
      cliAvailable: false,
    });
  });
});

describe("subscriptionOnlyEnvironment", () => {
  it("allows only runtime, locale, and selected provider variables", () => {
    expect(
      subscriptionOnlyEnvironment(
        {
          ANTHROPIC_API_KEY: "a",
          AWS_ACCESS_KEY_ID: "b",
          CODEX_HOME: "/home/test/.codex",
          CUSTOM_SECRET: "c",
          GH_TOKEN: "d",
          GITHUB_TOKEN: "e",
          GROK_HOME: "/home/test/.grok",
          HOME: "/home/test",
          HTTP_PROXY: "http://proxy.internal:8080",
          HTTPS_PROXY: "http://proxy.internal:8080",
          LANG: "ja_JP.UTF-8",
          NODE_EXTRA_CA_CERTS: "/etc/company/ca.pem",
          NO_PROXY: "localhost,127.0.0.1",
          OPENAI_API_KEY: "f",
          PATH: "/bin",
          SSL_CERT_FILE: "/etc/company/ca.pem",
          SSH_AUTH_SOCK: "/tmp/agent.sock",
          XAI_API_KEY: "g",
        },
        {},
        "openai",
      ),
    ).toEqual({
      CODEX_HOME: "/home/test/.codex",
      HOME: "/home/test",
      HTTP_PROXY: "http://proxy.internal:8080",
      HTTPS_PROXY: "http://proxy.internal:8080",
      LANG: "ja_JP.UTF-8",
      NODE_EXTRA_CA_CERTS: "/etc/company/ca.pem",
      NO_PROXY: "localhost,127.0.0.1",
      PATH: "/bin",
      SSL_CERT_FILE: "/etc/company/ca.pem",
    });
  });

  it("keeps provider-specific variables isolated to that provider", () => {
    const base = {
      CLAUDE_CONFIG_DIR: "/home/test/.claude-custom",
      CODEX_HOME: "/home/test/.codex-custom",
      GROK_AUTH_PATH: "/home/test/.grok/auth.json",
      GROK_HOME: "/home/test/.grok",
      HOME: "/home/test",
    };

    expect(subscriptionOnlyEnvironment(base, {}, "anthropic")).toEqual({
      CLAUDE_CONFIG_DIR: "/home/test/.claude-custom",
      HOME: "/home/test",
    });
    expect(subscriptionOnlyEnvironment(base, {}, "openai")).toEqual({
      CODEX_HOME: "/home/test/.codex-custom",
      HOME: "/home/test",
    });
    expect(subscriptionOnlyEnvironment(base, {}, "xai")).toEqual({
      GROK_AUTH_PATH: "/home/test/.grok/auth.json",
      GROK_HOME: "/home/test/.grok",
      HOME: "/home/test",
    });
  });

  it("copies only safe names without dynamic object property writes", () => {
    const base = Object.assign(Object.create(null) as Record<string, string>, {
      CODEX_HOME: "/home/test/.codex",
      PATH: "/bin",
      REMOVE_ME: "old",
      openai_api_key: "lowercase-secret",
    });
    Object.defineProperty(base, "__proto__", {
      enumerable: true,
      value: "polluted",
    });

    expect(
      subscriptionOnlyEnvironment(
        base,
        {
          ADDED: "yes",
          PATH: "/usr/bin",
          REMOVE_ME: undefined,
        },
        "openai",
      ),
    ).toEqual({
      CODEX_HOME: "/home/test/.codex",
      PATH: "/usr/bin",
    });
    expect(Object.prototype).not.toHaveProperty("polluted");
  });
});

function argumentValue(args: readonly string[], name: string): string {
  const index = args.indexOf(name);
  const value = args[index + 1];
  if (index < 0 || value === undefined) {
    throw new TypeError(`missing ${name}`);
  }
  return value;
}

function argumentValues(args: readonly string[], name: string): string[] {
  return args.flatMap((argument, index) =>
    argument === name && args[index + 1] !== undefined
      ? [args[index + 1]!]
      : [],
  );
}

function succeeded(stdout: string): BufferedCommandResult {
  return {
    exitCode: 0,
    failed: false,
    isMaxBuffer: false,
    stderr: "",
    stdout,
    timedOut: false,
  };
}

function failed(stderr: string): BufferedCommandResult {
  return {
    exitCode: 1,
    failed: true,
    isMaxBuffer: false,
    stderr,
    stdout: "",
    timedOut: false,
  };
}
