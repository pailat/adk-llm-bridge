import { describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CodexAgent } from "../../../src/agents/codex-agent.js";
import { CodexCliDriver } from "../../../src/agents/driver/codex-cli.js";
import {
  CodexSdkDriver,
  mapPolicyToCodexSdkThreadOptions,
} from "../../../src/agents/driver/codex-sdk.js";
import { CODEX_PROVIDER } from "../../../src/agents/provider/schema.js";
import { withHermeticCodexEnv } from "../../helpers/env.js";
import { resolveBridgeToSource } from "../../helpers/example-modules/index.js";
import { withDeadline } from "../helpers.js";

// The driver cannot turn off the host MCP servers of an injected sdk client,
// and network is off unless allowNetwork is true, so these runs opt in.
const INJECTED_SDK_RUN = { mode: "read-only", allowNetwork: true } as const;

async function* sdkEvents(events: readonly Record<string, unknown>[]) {
  for (const event of events) {
    yield event;
  }
}

describe("CodexSdkDriver", () => {
  test("CodexAgent uses the SDK driver by default", () => {
    const agent = new CodexAgent({ name: "codex" });

    expect(agent.driver).toBeInstanceOf(CodexSdkDriver);
  });

  test("CodexAgent respects an explicit CLI fallback driver", () => {
    const driver = new CodexCliDriver({ command: "codex" });
    const agent = new CodexAgent({ name: "codex", driver });

    expect(agent.driver).toBe(driver);
  });

  test("builds client options with native auth env and allowlisted credentials", () => {
    const driver = new CodexSdkDriver({
      env: {
        PATH: "/bin",
        HOME: "/Users/example",
        USER: "example",
        SHELL: "/bin/zsh",
        XDG_CONFIG_HOME: "/Users/example/.config",
        OPENAI_API_KEY: "blocked",
        SECRET_NOT_ALLOWED: "blocked",
      },
      codexPathOverride: "/example/bin/codex",
      baseUrl: "https://example.test/v1",
      config: { show_raw_agent_reasoning: true },
    });

    const options = driver.buildClientOptions({
      provider: CODEX_PROVIDER,
      context: {} as never,
      credential: {
        kind: "env",
        env: {
          CODEX_API_KEY: "codex-key",
          CODEX_HOME: "/tmp/codex-home",
          CODEX_EXECUTABLE: "/tmp/codex-bin",
          CODEX_CLI_PATH: "/tmp/codex-cli",
          CODEX_CA_CERTIFICATE: "/tmp/ca.pem",
          SSL_CERT_FILE: "/tmp/ssl.pem",
          OPENAI_API_KEY: "blocked",
        },
      },
    });

    expect(options).toEqual({
      codexPathOverride: "/example/bin/codex",
      baseUrl: "https://example.test/v1",
      apiKey: "codex-key",
      config: { show_raw_agent_reasoning: true },
      configOverrides: ['approvals_reviewer="user"'],
      env: {
        PATH: "/bin",
        HOME: "/Users/example",
        USER: "example",
        SHELL: "/bin/zsh",
        XDG_CONFIG_HOME: "/Users/example/.config",
        CODEX_API_KEY: "codex-key",
        CODEX_HOME: "/tmp/codex-home",
        CODEX_EXECUTABLE: "/tmp/codex-bin",
        CODEX_CLI_PATH: "/tmp/codex-cli",
        CODEX_CA_CERTIFICATE: "/tmp/ca.pem",
        SSL_CERT_FILE: "/tmp/ssl.pem",
      },
    });
  });

  test("detects Codex binary from explicit environment overrides", () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-sdk-driver-"));
    const executable = join(
      dir,
      process.platform === "win32" ? "codex.exe" : "codex",
    );
    writeFileSync(executable, "#!/bin/sh\nexit 0\n");
    chmodSync(executable, 0o755);
    const driver = new CodexSdkDriver({
      env: { CODEX_EXECUTABLE: executable },
    });

    const resolution = driver.resolveCodexBinary({
      provider: CODEX_PROVIDER,
      context: {} as never,
    });
    const options = driver.buildClientOptions({
      provider: CODEX_PROVIDER,
      context: {} as never,
    });

    expect(resolution.path).toBe(executable);
    expect(options.codexPathOverride).toBe(executable);
  });

  test("never picks a Codex binary from the run's working directory", () => {
    // The agent can write its working directory, so a binary planted there
    // in one run would otherwise start, unsandboxed, the next run.
    const workspace = mkdtempSync(join(tmpdir(), "codex-sdk-workspace-"));
    const executable = process.platform === "win32" ? "codex.exe" : "codex";
    const planted = join(workspace, "node_modules", ".bin", executable);
    mkdirSync(dirname(planted), { recursive: true });
    writeFileSync(planted, "#!/bin/sh\nexit 0\n");
    chmodSync(planted, 0o755);
    const driver = new CodexSdkDriver({ env: { PATH: "", HOME: workspace } });

    const resolution = driver.resolveCodexBinary({
      provider: CODEX_PROVIDER,
      context: {} as never,
      workingDirectory: workspace,
    });

    expect(resolution.path).not.toBe(planted);
    expect(
      resolution.checked.some((path) =>
        path.startsWith(join(workspace, "node_modules")),
      ),
    ).toBe(false);
  });

  for (const [label, workingDirectory] of [
    ["unset", () => undefined],
    ["the process directory", () => process.cwd()],
  ] as const) {
    test(`skips a binary planted in the process directory when workingDirectory is ${label}`, () => {
      // The host runs from a directory the agent can write (the default
      // setup): neither its node_modules nor a PATH entry inside it may
      // supply the next run's binary.
      const workspace = realpathSync(
        mkdtempSync(join(tmpdir(), "codex-sdk-cwd-")),
      );
      const executable = process.platform === "win32" ? "codex.exe" : "codex";
      const bin = join(workspace, "node_modules", ".bin");
      const planted = join(bin, executable);
      mkdirSync(bin, { recursive: true });
      writeFileSync(planted, "#!/bin/sh\nexit 0\n");
      chmodSync(planted, 0o755);
      const previous = process.cwd();
      process.chdir(workspace);
      try {
        const driver = new CodexSdkDriver({
          env: { PATH: bin, HOME: join(workspace, "home") },
        });
        const resolution = driver.resolveCodexBinary({
          provider: CODEX_PROVIDER,
          context: {} as never,
          workingDirectory: workingDirectory(),
        });

        expect(resolution.path).toBeUndefined();
        expect(
          resolution.checked.filter((path) => path.startsWith(workspace)),
        ).toEqual([]);
      } finally {
        process.chdir(previous);
        rmSync(workspace, { recursive: true, force: true });
      }
    });
  }

  test("an explicit binary inside the working directory is still used", () => {
    const workspace = realpathSync(
      mkdtempSync(join(tmpdir(), "codex-sdk-explicit-")),
    );
    const executable = join(workspace, "codex");
    try {
      const driver = new CodexSdkDriver({
        env: { PATH: "", CODEX_EXECUTABLE: executable },
      });
      expect(
        driver.resolveCodexBinary({
          provider: CODEX_PROVIDER,
          context: {} as never,
          workingDirectory: workspace,
        }).path,
      ).toBe(executable);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  test("emits actionable Codex binary lookup errors", async () => {
    const driver = new CodexSdkDriver({
      env: { CODEX_EXECUTABLE: "/missing/codex" },
      // No host MCP servers to list, so the error comes from startThread.
      listMcpServers: async () => [],
      Codex: class {
        startThread(): never {
          throw new Error(
            "Unable to locate Codex CLI binaries. Ensure @openai/codex is installed with optional dependencies.",
          );
        }
        resumeThread(): never {
          throw new Error("not used");
        }
      },
    });

    const events = [];
    for await (const event of driver.run({
      provider: CODEX_PROVIDER,
      context: {} as never,
    })) {
      events.push(event);
    }

    expect(events).toEqual([
      { type: "started", providerId: "codex", timestamp: expect.any(Number) },
      {
        type: "error",
        message: expect.stringContaining(
          "Set CODEX_EXECUTABLE=/absolute/path/to/codex",
        ),
        // A missing-binary condition is non-recoverable: retrying without
        // installing the binary is futile.
        code: "MISSING_BINARY",
        recoverable: false,
        timestamp: expect.any(Number),
      },
      { type: "completed", exitCode: 1, timestamp: expect.any(Number) },
    ]);
  });

  test("maps bridge permissions to Codex SDK thread options", () => {
    // Network access is off unless allowNetwork is true.
    expect(mapPolicyToCodexSdkThreadOptions()).toEqual({
      sandboxMode: "read-only",
      approvalPolicy: "never",
      networkAccessEnabled: false,
    });
    expect(mapPolicyToCodexSdkThreadOptions({ mode: "ask" })).toEqual({
      sandboxMode: "workspace-write",
      approvalPolicy: "on-request",
      networkAccessEnabled: false,
    });
    expect(
      mapPolicyToCodexSdkThreadOptions({ mode: "workspace-write" }),
    ).toEqual({
      sandboxMode: "workspace-write",
      approvalPolicy: "never",
      networkAccessEnabled: false,
    });
    expect(mapPolicyToCodexSdkThreadOptions({ mode: "full-access" })).toEqual({
      sandboxMode: "danger-full-access",
      approvalPolicy: "never",
      networkAccessEnabled: false,
    });
    expect(
      mapPolicyToCodexSdkThreadOptions({
        mode: "read-only",
        allowNetwork: true,
        allowedPaths: ["/repo"],
      }),
    ).toEqual({
      sandboxMode: "read-only",
      approvalPolicy: "never",
      networkAccessEnabled: true,
      additionalDirectories: ["/repo"],
    });
  });

  test("run uses injected SDK and normalizes streamed events", async () => {
    let startThreadOptions: unknown;
    let runInput: unknown;
    const driver = new CodexSdkDriver({
      sdk: {
        startThread: (options) => {
          startThreadOptions = options;
          return {
            runStreamed: async (input: unknown) => {
              runInput = input;
              return {
                events: sdkEvents([
                  { type: "thread.started", thread_id: "thread-1" },
                  {
                    type: "item.completed",
                    item: { id: "item-1", type: "agent_message", text: "Done" },
                  },
                  {
                    type: "item.completed",
                    item: {
                      id: "item-2",
                      type: "command_execution",
                      command: "pwd",
                      status: "completed",
                      exit_code: 0,
                    },
                  },
                  { type: "turn.completed", usage: { input_tokens: 1 } },
                ]),
              };
            },
          };
        },
        resumeThread: () => {
          throw new Error("not used");
        },
      },
    });

    const events = [];
    for await (const event of driver.run({
      provider: CODEX_PROVIDER,
      context: { userContent: { parts: [{ text: "Review this" }] } } as never,
      instruction: "Be concise.",
      workingDirectory: "/repo",
      permissions: INJECTED_SDK_RUN,
    })) {
      events.push(event);
    }

    expect(startThreadOptions).toMatchObject({
      workingDirectory: "/repo",
      sandboxMode: "read-only",
      approvalPolicy: "never",
    });
    expect(runInput).toBe("Be concise.\n\nReview this");
    expect(events).toEqual([
      { type: "started", providerId: "codex", timestamp: expect.any(Number) },
      {
        type: "output",
        content: "Done",
        stream: "stdout",
        timestamp: expect.any(Number),
      },
      {
        type: "tool_call",
        name: "command_execution",
        input: { command: "pwd", status: "completed", exitCode: 0 },
        callId: "item-2",
        metadata: {
          itemType: "command_execution",
          builtin: true,
          status: "completed",
          command: "pwd",
          title: "Codex: command_execution call",
        },
        timestamp: expect.any(Number),
      },
      {
        type: "tool_result",
        name: "command_execution",
        result: { command: "pwd", status: "completed", exitCode: 0 },
        callId: "item-2",
        metadata: {
          itemType: "command_execution",
          builtin: true,
          status: "completed",
          command: "pwd",
          exitCode: 0,
          title: "Codex: command_execution completed",
        },
        timestamp: expect.any(Number),
      },
      {
        type: "completed",
        exitCode: 0,
        usage: { inputTokens: 1 },
        timestamp: expect.any(Number),
      },
    ]);
  });

  test("returns the SDK event iterator after turn.completed without waiting for EOF", async () => {
    let returned = false;
    let read = false;
    const never = new Promise<IteratorResult<Record<string, unknown>>>(
      () => {},
    );
    const sdkStream: AsyncIterable<Record<string, unknown>> = {
      [Symbol.asyncIterator]() {
        return {
          next: async () => {
            if (!read) {
              read = true;
              return { value: { type: "turn.completed" }, done: false };
            }
            return never;
          },
          return: async () => {
            returned = true;
            return { value: undefined, done: true };
          },
        };
      },
    };
    const driver = new CodexSdkDriver({
      sdk: {
        startThread: () => ({
          // The driver only iterates `events`, so a bare iterable stands in for the SDK generator.
          runStreamed: async () => ({
            events: sdkStream as AsyncGenerator<Record<string, unknown>>,
          }),
        }),
        resumeThread: () => {
          throw new Error("not used");
        },
      },
    });

    const events = await withDeadline(
      (async () => {
        const collected = [];
        for await (const event of driver.run({
          provider: CODEX_PROVIDER,
          context: { userContent: { parts: [{ text: "finish" }] } } as never,
          permissions: INJECTED_SDK_RUN,
        })) {
          collected.push(event);
        }
        return collected;
      })(),
      2000,
      "Codex driver waited for SDK EOF after turn.completed",
    );

    expect(events.map((event) => event.type)).toEqual(["started", "completed"]);
    expect(returned).toBe(true);
  });

  test("buildPrompt includes prior session history alongside userContent", async () => {
    let capturedInput = "";
    const driver = new CodexSdkDriver({
      sdk: {
        startThread: () => ({
          runStreamed: async (input: unknown) => {
            capturedInput = String(input);
            return {
              events: sdkEvents([{ type: "turn.completed" }]),
            };
          },
        }),
        resumeThread: () => {
          throw new Error("not used");
        },
      },
    });

    for await (const _event of driver.run({
      provider: CODEX_PROVIDER,
      context: {
        agent: { name: "codex" },
        branch: "root",
        session: {
          events: [
            {
              author: "user",
              content: { role: "user", parts: [{ text: "first question" }] },
            },
            {
              author: "codex",
              content: { role: "model", parts: [{ text: "earlier reply" }] },
            },
          ],
        },
        userContent: { role: "user", parts: [{ text: "follow-up question" }] },
      } as never,
      permissions: INJECTED_SDK_RUN,
    })) {
      void _event;
    }

    expect(capturedInput).toContain("first question");
    expect(capturedInput).toContain("earlier reply");
    expect(capturedInput).toContain("follow-up question");
  });

  test("normalizes mcp_tool_call progress without duplicate function calls", () => {
    const driver = new CodexSdkDriver();

    expect(
      driver.normalizeEvent({
        type: "item.updated",
        item: {
          id: "mcp-1",
          type: "mcp_tool_call",
          tool: "search_docs",
          status: "in_progress",
          server: "docs",
          arguments: { query: "ADK" },
        },
      }),
    ).toEqual([
      {
        type: "output",
        content: "Codex MCP tool in_progress: search_docs",
        partial: true,
        turnComplete: false,
        metadata: {
          itemType: "mcp_tool_call",
          itemId: "mcp-1",
          toolName: "search_docs",
          status: "in_progress",
          title: "Codex: search_docs in_progress",
        },
        timestamp: expect.any(Number),
      },
    ]);

    expect(
      driver.normalizeEvent({
        type: "item.completed",
        item: {
          id: "mcp-1",
          type: "mcp_tool_call",
          tool: "search_docs",
          status: "completed",
          server: "docs",
          arguments: { query: "ADK" },
          result: { hits: 2 },
        },
      }),
    ).toEqual([
      {
        type: "tool_call",
        name: "search_docs",
        input: {
          server: "docs",
          arguments: { query: "ADK" },
          status: "completed",
        },
        callId: "mcp-1",
        metadata: {
          itemType: "mcp_tool_call",
          builtin: true,
          mcp: { server: "docs", tool: "search_docs" },
          status: "completed",
          title: "Codex: search_docs call",
        },
        timestamp: expect.any(Number),
      },
      {
        type: "tool_result",
        name: "search_docs",
        result: {
          server: "docs",
          status: "completed",
          result: { hits: 2 },
          error: undefined,
        },
        callId: "mcp-1",
        error: undefined,
        metadata: {
          itemType: "mcp_tool_call",
          builtin: true,
          mcp: { server: "docs", tool: "search_docs" },
          status: "completed",
          title: "Codex: search_docs completed",
        },
        timestamp: expect.any(Number),
      },
    ]);
  });

  test("first invocation emits state_delta carrying the new thread id", async () => {
    let startCalls = 0;
    let resumeCalls = 0;
    let runInput: unknown;
    const driver = new CodexSdkDriver({
      sdk: {
        startThread: () => {
          startCalls++;
          return {
            id: "thread-test-123",
            runStreamed: async (input: unknown) => {
              runInput = input;
              return {
                events: sdkEvents([
                  { type: "thread.started", thread_id: "thread-test-123" },
                  {
                    type: "item.completed",
                    item: { id: "item-1", type: "agent_message", text: "Hi" },
                  },
                  { type: "turn.completed", usage: { input_tokens: 1 } },
                ]),
              };
            },
          } as never;
        },
        resumeThread: () => {
          resumeCalls++;
          throw new Error("should not resume");
        },
      },
    });

    const session = { state: {} as Record<string, unknown>, events: [] };
    const events = [];
    for await (const event of driver.run({
      provider: CODEX_PROVIDER,
      agent: { name: "codex" } as never,
      context: {
        agent: { name: "codex" },
        session,
        userContent: { role: "user", parts: [{ text: "hello" }] },
      } as never,
      permissions: INJECTED_SDK_RUN,
    })) {
      events.push(event);
    }

    expect(startCalls).toBe(1);
    expect(resumeCalls).toBe(0);
    expect(runInput).toBe("hello");
    const stateDeltaEvent = events.find((e) => e.type === "state_delta");
    expect(stateDeltaEvent).toEqual({
      type: "state_delta",
      stateDelta: { "codex_thread:codex": "thread-test-123" },
      timestamp: expect.any(Number),
    });

    // Drive the state_delta through ExternalAgent and confirm the resulting
    // ADK Event carries actions.stateDelta so ADK's session machinery would
    // apply the delta.
    const { ExternalAgent } = await import(
      "../../../src/agents/external-agent.js"
    );
    const adkEvent = new (class extends ExternalAgent {
      expose(ev: unknown, ctx: unknown) {
        return (
          this as unknown as {
            toAdkEvent: (e: unknown, c: unknown) => unknown;
          }
        ).toAdkEvent(ev, ctx);
      }
    })({ name: "codex", provider: CODEX_PROVIDER }).expose(stateDeltaEvent, {
      invocationId: "inv-1",
      branch: "root",
    });
    expect(
      (adkEvent as { actions?: { stateDelta?: unknown } }).actions?.stateDelta,
    ).toEqual({ "codex_thread:codex": "thread-test-123" });
  });

  test("second invocation resumes the saved thread and sends only the current turn", async () => {
    let startCalls = 0;
    let resumeId: string | undefined;
    let runInput: unknown;
    const driver = new CodexSdkDriver({
      sdk: {
        startThread: () => {
          startCalls++;
          throw new Error("should not start a new thread");
        },
        resumeThread: (id) => {
          resumeId = id;
          return {
            id,
            runStreamed: async (input: unknown) => {
              runInput = input;
              return {
                events: sdkEvents([
                  {
                    type: "item.completed",
                    item: { id: "item-2", type: "agent_message", text: "ok" },
                  },
                  { type: "turn.completed", usage: { input_tokens: 1 } },
                ]),
              };
            },
          } as never;
        },
      },
    });

    const events = [];
    for await (const event of driver.run({
      provider: CODEX_PROVIDER,
      agent: { name: "codex" } as never,
      context: {
        agent: { name: "codex" },
        session: {
          state: { "codex_thread:codex": "saved-thread-9" },
          events: [
            {
              author: "user",
              content: { role: "user", parts: [{ text: "first question" }] },
            },
            {
              author: "codex",
              content: { role: "model", parts: [{ text: "earlier reply" }] },
            },
          ],
        },
        userContent: { role: "user", parts: [{ text: "follow-up" }] },
      } as never,
      permissions: INJECTED_SDK_RUN,
    })) {
      events.push(event);
    }

    expect(startCalls).toBe(0);
    expect(resumeId).toBe("saved-thread-9");
    expect(runInput).toBe("follow-up");
    expect(String(runInput)).not.toContain("first question");
    expect(String(runInput)).not.toContain("earlier reply");
    expect(events.some((e) => e.type === "state_delta")).toBe(false);
  });

  test("cold start with history prepends transcript before the current turn", async () => {
    let capturedInput: unknown;
    const driver = new CodexSdkDriver({
      sdk: {
        startThread: () =>
          ({
            id: "thread-cold-1",
            runStreamed: async (input: unknown) => {
              capturedInput = input;
              return {
                events: sdkEvents([{ type: "turn.completed" }]),
              };
            },
          }) as never,
        resumeThread: () => {
          throw new Error("not used");
        },
      },
    });

    for await (const _event of driver.run({
      provider: CODEX_PROVIDER,
      agent: { name: "codex" } as never,
      context: {
        agent: { name: "codex" },
        branch: "root",
        session: {
          state: {},
          events: [
            {
              author: "user",
              content: { role: "user", parts: [{ text: "first question" }] },
            },
            {
              author: "codex",
              content: { role: "model", parts: [{ text: "earlier reply" }] },
            },
          ],
        },
        userContent: { role: "user", parts: [{ text: "follow-up question" }] },
      } as never,
      permissions: INJECTED_SDK_RUN,
    })) {
      void _event;
    }

    expect(typeof capturedInput).toBe("string");
    const text = String(capturedInput);
    expect(text).toContain("first question");
    expect(text).toContain("earlier reply");
    expect(text).toContain("follow-up question");
    // Transcript prefix must precede the current turn text.
    expect(text.indexOf("first question")).toBeLessThan(
      text.indexOf("follow-up question"),
    );
  });

  test("normalizes failures and item errors", () => {
    const driver = new CodexSdkDriver();

    expect(
      driver.normalizeEvent({
        type: "item.completed",
        item: { id: "item-1", type: "error", message: "bad item" },
      }),
    ).toEqual([
      {
        type: "error",
        message: "bad item",
        code: "CODEX_ITEM_ERROR",
        recoverable: true,
        timestamp: expect.any(Number),
      },
    ]);

    expect(
      driver.normalizeEvent({
        type: "turn.failed",
        error: { message: "failed" },
      }),
    ).toEqual([
      {
        type: "error",
        message: "failed",
        code: "CODEX_TURN_FAILED",
        recoverable: true,
        timestamp: expect.any(Number),
      },
      { type: "completed", exitCode: 1, timestamp: expect.any(Number) },
    ]);
  });

  // ===========================================================================
  // Env passthrough (proxy/cert/CODEX_HOME) + CODEX_ACCESS_TOKEN
  // ===========================================================================

  test("CODEX_ENV_ALLOWLIST includes CODEX_ACCESS_TOKEN", () => {
    expect(CODEX_PROVIDER.envAllowlist).toContain("CODEX_ACCESS_TOKEN");
  });

  test("buildEnv forwards ambient proxy/cert/CODEX_HOME vars and CODEX_ACCESS_TOKEN", () => {
    const driver = new CodexSdkDriver({
      env: {
        PATH: "/bin",
        HOME: "/home/example",
        HTTPS_PROXY: "http://proxy.internal:3128",
        https_proxy: "http://proxy.internal:3128",
        HTTP_PROXY: "http://proxy.internal:3128",
        http_proxy: "http://proxy.internal:3128",
        NO_PROXY: "localhost,127.0.0.1",
        no_proxy: "localhost,127.0.0.1",
        SSL_CERT_FILE: "/etc/ssl/cert.pem",
        SSL_CERT_DIR: "/etc/ssl/certs",
        CODEX_HOME: "/home/example/.codex",
        IRRELEVANT: "dropped",
      },
    });

    const env = driver.buildEnv({
      provider: CODEX_PROVIDER,
      context: {} as never,
      credential: {
        kind: "env",
        env: { CODEX_ACCESS_TOKEN: "tok-123" },
      },
    });

    expect(env).toMatchObject({
      PATH: "/bin",
      HOME: "/home/example",
      HTTPS_PROXY: "http://proxy.internal:3128",
      https_proxy: "http://proxy.internal:3128",
      HTTP_PROXY: "http://proxy.internal:3128",
      http_proxy: "http://proxy.internal:3128",
      NO_PROXY: "localhost,127.0.0.1",
      no_proxy: "localhost,127.0.0.1",
      SSL_CERT_FILE: "/etc/ssl/cert.pem",
      SSL_CERT_DIR: "/etc/ssl/certs",
      CODEX_HOME: "/home/example/.codex",
      CODEX_ACCESS_TOKEN: "tok-123",
    });
    expect(env.IRRELEVANT).toBeUndefined();
  });

  test("credential CODEX_HOME overrides the ambient CODEX_HOME", () => {
    const driver = new CodexSdkDriver({
      env: { CODEX_HOME: "/ambient/.codex" },
    });

    const env = driver.buildEnv({
      provider: CODEX_PROVIDER,
      context: {} as never,
      credential: { kind: "env", env: { CODEX_HOME: "/credential/.codex" } },
    });

    expect(env.CODEX_HOME).toBe("/credential/.codex");
  });

  // ===========================================================================
  // thread.started captures the id immediately (resumability survives
  // a mid-turn throw).
  // ===========================================================================

  test("emits state_delta from thread.started even when the stream throws mid-turn", async () => {
    const driver = new CodexSdkDriver({
      sdk: {
        startThread: () =>
          ({
            // `id` is null until a turn completes; resumability must come from
            // the thread.started event, not this accessor.
            id: null,
            runStreamed: async () => ({
              // eslint-disable-next-line require-yield
              events: (async function* () {
                yield { type: "thread.started", thread_id: "thread-mid-fail" };
                throw new Error("boom mid-turn");
              })(),
            }),
          }) as never,
        resumeThread: () => {
          throw new Error("not used");
        },
      },
    });

    const events = [];
    for await (const event of driver.run({
      provider: CODEX_PROVIDER,
      agent: { name: "codex" } as never,
      context: {
        agent: { name: "codex" },
        session: { state: {} },
        userContent: { role: "user", parts: [{ text: "hi" }] },
      } as never,
      permissions: INJECTED_SDK_RUN,
    })) {
      events.push(event);
    }

    const stateDelta = events.find((e) => e.type === "state_delta");
    expect(stateDelta).toEqual({
      type: "state_delta",
      stateDelta: { "codex_thread:codex": "thread-mid-fail" },
      timestamp: expect.any(Number),
    });
    // The mid-turn throw is still surfaced as an error + completed(1).
    expect(events.some((e) => e.type === "error")).toBe(true);
    // Exactly one state_delta (no duplicate from the post-loop accessor).
    expect(events.filter((e) => e.type === "state_delta")).toHaveLength(1);
  });

  // ===========================================================================
  // Error classification — auth/missing-binary non-recoverable;
  // transport recoverable.
  // ===========================================================================

  test.each([
    ["401 Unauthorized: invalid api key", false, "AUTH_ERROR"],
    ["Request failed: 403 Forbidden", false, "AUTH_ERROR"],
    [
      "Unable to locate Codex CLI binaries. Ensure @openai/codex is installed.",
      false,
      "MISSING_BINARY",
    ],
    ["billing_error: insufficient credit", false, "BILLING_ERROR"],
    ["rate limit exceeded, please retry", true, "RATE_LIMIT"],
    ["connection timed out", true, "TRANSPORT_ERROR"],
  ])(
    "run() classifies thrown error %p as recoverable=%p (%s)",
    async (message, recoverable, code) => {
      const driver = new CodexSdkDriver({
        // No real `codex mcp list` and no host binary: the path is given and
        // the lister is a fake, so the run never depends on the host PATH.
        codexPathOverride: "/opt/codex",
        listMcpServers: async () => [],
        Codex: class {
          startThread(): never {
            throw new Error(message as string);
          }
          resumeThread(): never {
            throw new Error("not used");
          }
        },
      });

      const events = [];
      for await (const event of driver.run({
        provider: CODEX_PROVIDER,
        context: {} as never,
      })) {
        events.push(event);
      }

      const error = events.find((e) => e.type === "error") as
        | { recoverable: boolean; code: string }
        | undefined;
      expect(error).toBeDefined();
      expect(error?.recoverable).toBe(recoverable as boolean);
      expect(error?.code).toBe(code as string);
    },
  );

  test("turn.failed with a 401 message is non-recoverable", () => {
    const driver = new CodexSdkDriver();
    const [error] = driver.normalizeEvent({
      type: "turn.failed",
      error: { message: "401 unauthorized — invalid credentials" },
    });
    expect(error).toMatchObject({
      type: "error",
      recoverable: false,
      code: "AUTH_ERROR",
    });
  });

  // ===========================================================================
  // Web search forwarded only when network access is enabled.
  // ===========================================================================

  test("turns web search off when allowNetwork is false", () => {
    const driver = new CodexSdkDriver({
      webSearchMode: "live",
      webSearchEnabled: true,
    });

    const options = driver.buildThreadOptions({
      provider: CODEX_PROVIDER,
      context: {} as never,
      permissions: { mode: "read-only", allowNetwork: false },
    });

    // Explicitly disabled, so a host config.toml cannot turn it on.
    expect(options.webSearchMode).toBe("disabled");
    expect(options.webSearchEnabled).toBeUndefined();
  });

  test("forwards webSearch options when allowNetwork is true", () => {
    const driver = new CodexSdkDriver({
      webSearchMode: "live",
      webSearchEnabled: true,
    });

    const options = driver.buildThreadOptions({
      provider: CODEX_PROVIDER,
      context: {} as never,
      permissions: { mode: "read-only", allowNetwork: true },
    });

    expect(options.networkAccessEnabled).toBe(true);
    expect(options.webSearchMode).toBe("live");
    expect(options.webSearchEnabled).toBe(true);
  });
});

// ===========================================================================
// The example credential guard keys on real Codex signals (not "codex on
// PATH"); driver adds no OPENAI_API_KEY fallback to credential resolution.
// ===========================================================================

// A path in a variable keeps tsc from type-checking the example, a standalone
// project; its `adk-llm-bridge/agents` import loads `src/`.
resolveBridgeToSource();
const CODEX_EXAMPLE = "../../../examples/basic-agent-codex/agent.ts";
const CODEX_WORKFLOW_EXAMPLE = "../../../examples/codex-workflow/agent.ts";

async function importCodexExample(): Promise<{
  codexCredentialsAvailable(): boolean;
}> {
  return await import(CODEX_EXAMPLE);
}

// Each guard test runs on a temp HOME/CODEX_HOME, an empty PATH and no Codex
// variables, so a signed-in developer machine sees what CI sees. The driver
// tests pass their own env and never read the machine's.
describe("basic-agent-codex and codex-workflow credential guards", () => {
  test("returns true for a readable auth.json with no PATH binary, false for none", async () => {
    const { codexCredentialsAvailable } = await importCodexExample();

    await withHermeticCodexEnv(({ codexHome }) => {
      expect(codexCredentialsAvailable()).toBe(false);

      // A readable auth.json under $CODEX_HOME → true, even with no PATH binary.
      writeFileSync(join(codexHome, "auth.json"), '{"OPENAI_API_KEY":"x"}');
      expect(codexCredentialsAvailable()).toBe(true);
    });
  });

  test("returns true when CODEX_API_KEY is set", async () => {
    const { codexCredentialsAvailable } = await importCodexExample();
    await withHermeticCodexEnv(() => {
      process.env.CODEX_API_KEY = "key-abc";
      expect(codexCredentialsAvailable()).toBe(true);
    });
  });

  // Codex and the driver's run env take the home from $HOME; os.homedir()
  // under Bun keeps the home the process started with. On Windows the guards
  // read the user profile instead, which the "on Windows" tests below cover.
  for (const example of [CODEX_EXAMPLE, CODEX_WORKFLOW_EXAMPLE]) {
    test.skipIf(process.platform === "win32")(
      `${example.split("/").at(-2)} without CODEX_HOME reads $HOME/.codex/auth.json`,
      async () => {
        const { codexCredentialsAvailable } = (await import(example)) as {
          codexCredentialsAvailable(): boolean;
        };
        await withHermeticCodexEnv(({ home }) => {
          delete process.env.CODEX_HOME;
          expect(codexCredentialsAvailable()).toBe(false);

          mkdirSync(join(home, ".codex"));
          writeFileSync(join(home, ".codex", "auth.json"), "{}");
          expect(codexCredentialsAvailable()).toBe(true);
        });
      },
    );
  }

  for (const example of [CODEX_EXAMPLE, CODEX_WORKFLOW_EXAMPLE]) {
    test(`${example.split("/").at(-2)} accepts CODEX_ACCESS_TOKEN`, async () => {
      const { codexCredentialsAvailable } = (await import(example)) as {
        codexCredentialsAvailable(): boolean;
      };
      await withHermeticCodexEnv(() => {
        process.env.CODEX_ACCESS_TOKEN = "acme-access-token";
        expect(codexCredentialsAvailable()).toBe(true);
      });
    });

    // On Windows os.homedir() and Codex use the user profile, not $HOME
    // (which Git Bash or MSYS may point elsewhere).
    test(`${example.split("/").at(-2)} on Windows ignores $HOME for auth.json`, async () => {
      const { codexCredentialsAvailable } = (await import(example)) as {
        codexCredentialsAvailable(): boolean;
      };
      const platform = Object.getOwnPropertyDescriptor(process, "platform");
      if (!platform) throw new Error("process.platform has no descriptor");
      await withHermeticCodexEnv(({ home, codexHome }) => {
        delete process.env.CODEX_HOME;
        mkdirSync(join(home, ".codex"));
        writeFileSync(join(home, ".codex", "auth.json"), "{}");
        // The empty CODEX_HOME dir stands in for the Windows user profile.
        const profile = spyOn(os, "homedir").mockReturnValue(codexHome);
        Object.defineProperty(process, "platform", { value: "win32" });
        try {
          expect(codexCredentialsAvailable()).toBe(false);

          mkdirSync(join(codexHome, ".codex"));
          writeFileSync(join(codexHome, ".codex", "auth.json"), "{}");
          expect(codexCredentialsAvailable()).toBe(true);
        } finally {
          Object.defineProperty(process, "platform", platform);
          profile.mockRestore();
        }
      });
    });

    test(`${example.split("/").at(-2)} no-credential hint names CODEX_ACCESS_TOKEN`, async () => {
      const { main } = (await import(example)) as {
        main(): Promise<void>;
      };
      const log = spyOn(console, "log").mockImplementation(() => undefined);
      const exit = spyOn(process, "exit").mockImplementation(() => {
        throw new Error("exit");
      });
      // On Windows the guards read os.homedir(), so point it at the temp home
      // too, or a signed-in profile would let main() run Codex.
      const profile = spyOn(os, "homedir");
      try {
        await withHermeticCodexEnv(async ({ home }) => {
          profile.mockReturnValue(home);
          await main().catch((error: unknown) => {
            if (!(error instanceof Error && error.message === "exit")) {
              throw error;
            }
          });
        });
        expect(log.mock.calls.flat().join("\n")).toContain(
          "CODEX_ACCESS_TOKEN",
        );
      } finally {
        profile.mockRestore();
        log.mockRestore();
        exit.mockRestore();
      }
    });
  }

  test("driver credential resolution has no OPENAI_API_KEY fallback", () => {
    // Only OPENAI_API_KEY present in env — the driver must NOT pick it up as the
    // Codex apiKey (OPENAI_API_KEY is not a Codex CLI var).
    const driver = new CodexSdkDriver({
      env: { OPENAI_API_KEY: "openai-only" },
    });
    const options = driver.buildClientOptions({
      provider: CODEX_PROVIDER,
      context: {} as never,
    });
    expect(options.apiKey).toBeUndefined();
  });

  describe("one error event per failure", () => {
    async function runWith(events: readonly Record<string, unknown>[]) {
      const driver = new CodexSdkDriver({
        sdk: {
          startThread: () => ({
            runStreamed: async () => ({ events: sdkEvents(events) }),
          }),
          resumeThread: () => {
            throw new Error("not used");
          },
        },
      });
      const collected = [];
      for await (const event of driver.run({
        provider: CODEX_PROVIDER,
        context: { userContent: { parts: [{ text: "go" }] } } as never,
        permissions: INJECTED_SDK_RUN,
      })) {
        collected.push(event);
      }
      return collected;
    }

    test("a stream error followed by turn.failed yields a single error", async () => {
      const message = "You've hit your usage limit. Try again later.";
      const events = await runWith([
        { type: "thread.started", thread_id: "t1" },
        { type: "turn.started" },
        { type: "error", message },
        { type: "turn.failed", error: { message } },
      ]);

      const errors = events.filter((event) => event.type === "error");
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ message });
      expect(events.at(-1)).toMatchObject({ type: "completed", exitCode: 1 });
    });

    test("turn.failed without a message keeps the stream error message", async () => {
      const events = await runWith([
        { type: "error", message: "stream broke" },
        { type: "turn.failed", error: {} },
      ]);

      const errors = events.filter((event) => event.type === "error");
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ message: "stream broke" });
    });

    test("a stream error not followed by turn.failed is still emitted", async () => {
      const events = await runWith([
        { type: "error", message: "transient" },
        {
          type: "item.completed",
          item: { id: "m1", type: "agent_message", text: "recovered" },
        },
        { type: "turn.completed" },
      ]);

      expect(events.map((event) => event.type)).toEqual([
        "started",
        "error",
        "output",
        "completed",
      ]);
    });

    test("a trailing stream error at end of stream is emitted", async () => {
      const events = await runWith([{ type: "error", message: "last words" }]);

      expect(events.filter((event) => event.type === "error")).toMatchObject([
        { message: "last words" },
      ]);
    });
  });
});
