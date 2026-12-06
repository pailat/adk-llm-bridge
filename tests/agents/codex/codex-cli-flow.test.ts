import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InvocationContext } from "@google/adk";
import { CodexCliDriver } from "../../../src/agents/driver/codex-cli.js";
import type { ExternalAgentEvent } from "../../../src/agents/events.js";
import { CODEX_PROVIDER } from "../../../src/agents/provider/codex.js";

async function runScript(stubborn = false, maxToolEvents?: number) {
  const root = mkdtempSync(join(tmpdir(), "bridge-codex-flow-"));
  const binary = join(root, "codex");
  writeFileSync(join(root, "auth.json"), '{"login":"scripted-chatgpt"}');
  writeFileSync(
    binary,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (!args.includes("features.plugins=false") || !args.includes("features.apps=false")) throw Error("plugin transport still active");
if (args.includes("mcp_servers.codex_app.enabled=false")) throw Error("invalid transport / in mcp_servers.codex_app");
if (args.includes("mcp")) {
  console.log(JSON.stringify([{name:"configured",enabled:${stubborn} || !args.includes("mcp_servers.configured.enabled=false")}]));
} else {
  if (process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY) throw Error("unexpected API key");
  if (!fs.existsSync(process.env.CODEX_HOME + "/auth.json")) throw Error("login unavailable");
  for (const [id, error, exit] of [["host","gRPC code-mode host timed out waiting for session opening response",1],["cmd","command failed",2]]) {
    console.log(JSON.stringify({type:"item.started",item:{id,type:"command_execution",command:"test command"}}));
    console.log(JSON.stringify({type:"item.completed",item:{id,type:"command_execution",command:"test command",status:"failed",exit_code:exit,aggregated_output:error}}));
  }
  console.log(JSON.stringify({type:"item.completed",item:{id:"patch",type:"file_change",status:"completed",changes:[]}}));
  console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"logged in"}}));
  console.log(JSON.stringify({type:"turn.completed"}));
}
`,
  );
  chmodSync(binary, 0o700);
  try {
    const driver = new CodexCliDriver({
      command: binary,
      env: { PATH: process.env.PATH, HOME: root, CODEX_HOME: root },
      maxToolEvents,
    });
    const events: ExternalAgentEvent[] = [];
    for await (const event of driver.run({
      provider: CODEX_PROVIDER,
      context: { input: "test" } as unknown as InvocationContext,
      instruction: "test",
      workingDirectory: root,
    }))
      events.push(event);
    return events;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("scripted Codex uses machine login without an API key and excludes plugin transports", async () => {
  const events = await runScript();
  expect(events).toContainEqual(
    expect.objectContaining({ type: "output", content: "logged in" }),
  );
  const results = events.filter((event) => event.type === "tool_result");
  expect(results).toHaveLength(3);
  expect(events.filter((event) => event.type === "tool_call")).toHaveLength(3);
  expect(results[2]?.metadata?.durationMs).toBeUndefined();
  expect(results[0]).toMatchObject({
    error: "gRPC code-mode host timed out waiting for session opening response",
    metadata: {
      failureKind: "infrastructure",
      exitCode: 1,
      durationMs: expect.any(Number),
    },
  });
  expect(results[1]).toMatchObject({
    metadata: { failureKind: "command", exitCode: 2 },
  });
});

test("scripted Codex refuses a server still enabled after overrides", async () => {
  const events = await runScript(true);
  expect(events).toContainEqual(
    expect.objectContaining({
      type: "error",
      code: "EXTERNAL_AGENT_NETWORK_UNENFORCEABLE",
      message: expect.stringContaining('"configured" remains enabled'),
    }),
  );
  expect(events.at(-1)).toMatchObject({ type: "completed", exitCode: 1 });
});

test("tool event cap retains matching results and leaves final output intact", async () => {
  const events = await runScript(false, 1);
  expect(events.filter((event) => event.type === "tool_call")).toHaveLength(1);
  expect(events.filter((event) => event.type === "tool_result")).toHaveLength(
    1,
  );
  expect(events).toContainEqual(
    expect.objectContaining({ type: "output", content: "logged in" }),
  );
});

test("tool cap validates count and can suppress every tool event", async () => {
  expect(() => new CodexCliDriver({ maxToolEvents: -1 })).toThrow(
    "maxToolEvents",
  );
  const events = await runScript(false, 0);
  expect(
    events.filter(
      (event) => event.type === "tool_call" || event.type === "tool_result",
    ),
  ).toEqual([]);
  expect(events.at(-1)).toMatchObject({ type: "completed", exitCode: 0 });
});

test("standalone tool-host failures have a distinct code", () => {
  expect(
    new CodexCliDriver().parseEvent(
      JSON.stringify({
        type: "error",
        message:
          "gRPC code-mode host timed out waiting for session opening response",
      }),
    ),
  ).toMatchObject({ type: "error", code: "CODEX_TOOL_HOST_FAILURE" });
});

const HOST_FAILURES = [
  "gRPC code-mode host timed out waiting for session opening response",
  "failed to spawn code-mode host /opt/acme/codex-code-mode-host: host executable was not found",
];
for (const [stream, message] of (["stdout", "stderr"] as const).flatMap(
  (stream) => HOST_FAILURES.map((message) => [stream, message] as const),
)) {
  test(`a Codex tool-host failure on ${stream} stops a running child: ${message.slice(0, 24)}`, async () => {
    const signal = AbortSignal.timeout(1000);
    const exited = Promise.withResolvers<number>();
    const kills: string[] = [];
    async function* stdout() {
      yield '{"type":"thread.started","thread_id":"acme-thread"}\n';
      if (stream === "stdout") {
        yield `${JSON.stringify({ type: "error", message })}\n`;
      }
      yield '{"type":"turn.completed","usage":{"input_tokens":20,"output_tokens":6}}\n';
      await exited.promise;
    }
    const driver = new CodexCliDriver({
      spawn: (_command, args) =>
        args.includes("mcp")
          ? { stdout: ["[]\n"], exited: Promise.resolve(0) }
          : {
              stdout: stdout(),
              stderr: stream === "stderr" ? [`${message}\n`] : [],
              exited: exited.promise,
              kill: (killSignal) => {
                kills.push(killSignal ?? "");
                exited.resolve(143);
              },
            },
    });
    const events = await Array.fromAsync(
      driver.run({
        provider: CODEX_PROVIDER,
        context: { input: "Acme fixture" } as unknown as InvocationContext,
        instruction: "Acme fixture",
        abortSignal: signal,
      }),
    );
    expect(signal.aborted).toBe(false);
    expect(kills).toEqual(["SIGTERM"]);
    expect(events.slice(-2)).toMatchObject([
      {
        type: "error",
        code: "CODEX_TOOL_HOST_FAILURE",
        message,
        recoverable: false,
      },
      {
        type: "completed",
        exitCode: 1,
        usage: { inputTokens: 20, outputTokens: 6 },
      },
    ]);
  });
}

test("a silent Codex process hits its startup deadline", async () => {
  const exited = Promise.withResolvers<number>();
  const abortSignal = AbortSignal.timeout(1500);
  const kills: string[] = [];
  const driver = new CodexCliDriver({
    startupTimeoutMs: 20,
    spawn: (_command, args) =>
      args.includes("mcp")
        ? { stdout: ["[]\n"], exited: Promise.resolve(0) }
        : {
            stdout: (async function* () {
              await exited.promise;
              // A blank line is skipped; it only ends the quiet stream.
              yield "\n";
            })(),
            exited: exited.promise,
            kill: (signal) => {
              kills.push(signal ?? "");
              exited.resolve(143);
            },
          },
  });
  const events = await Array.fromAsync(
    driver.run({
      provider: CODEX_PROVIDER,
      context: { input: "Acme fixture" } as unknown as InvocationContext,
      instruction: "Acme fixture",
      abortSignal,
    }),
  );
  expect(abortSignal.aborted).toBe(false);
  expect(kills).toEqual(["SIGTERM"]);
  expect(events.slice(-2)).toMatchObject([
    {
      type: "error",
      code: "CODEX_CLI_STARTUP_TIMEOUT",
      message: expect.stringContaining("20 ms"),
      recoverable: false,
    },
    { type: "completed", exitCode: 1 },
  ]);
});

test("a Codex turn outlives the startup deadline after its first event", async () => {
  const driver = new CodexCliDriver({
    startupTimeoutMs: 20,
    spawn: (_command, args) =>
      args.includes("mcp")
        ? { stdout: ["[]\n"], exited: Promise.resolve(0) }
        : {
            stdout: (async function* () {
              yield '{"type":"thread.started","thread_id":"acme-thread"}\n';
              await Bun.sleep(80);
              yield '{"type":"item.completed","item":{"id":"msg","type":"agent_message","text":"Acme done"}}\n';
              yield '{"type":"turn.completed","usage":{"input_tokens":3,"output_tokens":2}}\n';
            })(),
            exited: Promise.resolve(0),
          },
  });
  const events = await Array.fromAsync(
    driver.run({
      provider: CODEX_PROVIDER,
      context: { input: "Acme fixture" } as unknown as InvocationContext,
      instruction: "Acme fixture",
      abortSignal: AbortSignal.timeout(1500),
    }),
  );
  expect(events.some((event) => event.type === "error")).toBe(false);
  expect(events.at(-1)).toMatchObject({
    type: "completed",
    exitCode: 0,
    usage: { inputTokens: 3, outputTokens: 2 },
  });
});

test("a silent Codex process without stdout hits its startup deadline", async () => {
  const exited = Promise.withResolvers<number>();
  const kills: string[] = [];
  const driver = new CodexCliDriver({
    startupTimeoutMs: 20,
    spawn: (_command, args) =>
      args.includes("mcp")
        ? { stdout: ["[]\n"], exited: Promise.resolve(0) }
        : {
            stdout: null,
            exited: exited.promise,
            kill: (signal) => {
              kills.push(signal ?? "");
              exited.resolve(143);
            },
          },
  });
  const events = await Array.fromAsync(
    driver.run({
      provider: CODEX_PROVIDER,
      context: { input: "Acme fixture" } as unknown as InvocationContext,
      instruction: "Acme fixture",
      abortSignal: AbortSignal.timeout(1500),
    }),
  );
  expect(kills).toEqual(["SIGTERM"]);
  expect(events.slice(-2)).toMatchObject([
    { type: "error", code: "CODEX_CLI_STARTUP_TIMEOUT", recoverable: false },
    { type: "completed", exitCode: 1 },
  ]);
});

test("startupTimeoutMs is validated", () => {
  for (const startupTimeoutMs of [0, 1.5, 2_147_483_648, Number.NaN]) {
    expect(() => new CodexCliDriver({ startupTimeoutMs })).toThrow(
      "startupTimeoutMs",
    );
  }
});

function silentRun(
  child: Record<string, unknown>,
  config: { killGraceMs?: number } = {},
) {
  const driver = new CodexCliDriver({
    startupTimeoutMs: 20,
    ...config,
    spawn: (_command, args) =>
      (args.includes("mcp")
        ? { stdout: ["[]\n"], exited: Promise.resolve(0) }
        : child) as never,
  });
  return Array.fromAsync(
    driver.run({
      provider: CODEX_PROVIDER,
      context: { input: "Acme fixture" } as unknown as InvocationContext,
      instruction: "Acme fixture",
      abortSignal: AbortSignal.timeout(4000),
    }),
  );
}

test("a startup deadline escalates to SIGKILL when SIGTERM is ignored", async () => {
  const exited = Promise.withResolvers<number>();
  const kills: string[] = [];
  const events = await silentRun(
    {
      stdout: (async function* () {
        await exited.promise;
        yield "\n";
      })(),
      exited: exited.promise,
      kill: (signal?: string) => {
        kills.push(signal ?? "");
        if (signal === "SIGKILL") {
          exited.resolve(137);
        }
      },
    },
    { killGraceMs: 10 },
  );
  expect(kills).toEqual(["SIGTERM", "SIGKILL"]);
  expect(events.at(-2)).toMatchObject({ code: "CODEX_CLI_STARTUP_TIMEOUT" });
});

test("a startup deadline ends the run when stdout never closes", async () => {
  const started = Date.now();
  const events = await silentRun(
    {
      stdout: (async function* () {
        await new Promise(() => {});
        yield "\n";
      })(),
      exited: new Promise(() => {}),
    },
    { killGraceMs: 0 },
  );
  expect(Date.now() - started).toBeLessThan(3000);
  expect(events.slice(-2)).toMatchObject([
    { type: "error", code: "CODEX_CLI_STARTUP_TIMEOUT" },
    { type: "completed", exitCode: 1 },
  ]);
});

test("unrecognized JSONL does not satisfy the startup deadline", async () => {
  const exited = Promise.withResolvers<number>();
  const events = await silentRun({
    stdout: (async function* () {
      yield '{"type":"acme.unknown"}\n';
      await exited.promise;
    })(),
    exited: exited.promise,
    kill: () => exited.resolve(143),
  });
  expect(events.at(-2)).toMatchObject({ code: "CODEX_CLI_STARTUP_TIMEOUT" });
});
