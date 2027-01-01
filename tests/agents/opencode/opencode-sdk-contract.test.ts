import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { InputValidationError } from "@google/adk";
import * as agents from "../../../src/agents/index.js";
import {
  fromOpenCodeSdkHost,
  OpenCodeSdkDriver,
  parseOpenCodeModel,
} from "../../../src/agents/driver/opencode-sdk.js";
import type { ExternalAgentEvent } from "../../../src/agents/events.js";
import {
  OPENCODE_AGENT_DEFINITION,
  OpenCodeAgent,
} from "../../../src/agents/opencode-agent.js";
import {
  OPENCODE_ENV_ALLOWLIST,
  OPENCODE_PROVIDER,
} from "../../../src/agents/provider/opencode.js";
import { createDefaultExternalAgentProviderRegistry } from "../../../src/agents/provider/registry.js";
import { withDeadline } from "../helpers.js";
import {
  collect,
  contextWith,
  createFakeOpenCodeClient,
  ev,
} from "./fixtures.js";

const ROOT = resolve(import.meta.dir, "../../..");
const S = "ses_fixture_1";
const MODEL = "gateway/minimax/minimax-m3.1-flash";

function run(
  driver: OpenCodeSdkDriver,
  extra: Record<string, unknown> = {},
): Promise<ExternalAgentEvent[]> {
  return withDeadline(
    collect(
      driver.run({
        provider: OPENCODE_PROVIDER,
        context: contextWith("Say OK"),
        ...extra,
      } as never),
    ),
    15_000,
    "opencode run",
  );
}

const types = (events: ExternalAgentEvent[]) => events.map((e) => e.type);
const errorOf = (events: ExternalAgentEvent[]) =>
  events.find((e) => e.type === "error") as
    | Extract<ExternalAgentEvent, { type: "error" }>
    | undefined;
const completedOf = (events: ExternalAgentEvent[]) =>
  events.at(-1) as Extract<ExternalAgentEvent, { type: "completed" }>;

describe("OpenCode provider: public surface", () => {
  test("provider definition reads no credential", () => {
    expect(OPENCODE_PROVIDER).toEqual({
      id: "opencode",
      name: "OpenCode",
      command: "opencode",
      envAllowlist: OPENCODE_ENV_ALLOWLIST,
    });
    expect(OPENCODE_ENV_ALLOWLIST).toEqual([]);
  });

  test("the default registry lists opencode after the existing three", () => {
    const ids = createDefaultExternalAgentProviderRegistry()
      .list()
      .map((p) => p.id);
    expect(ids).toEqual(["codex", "claude", "fx", "opencode"]);
  });

  test("./agents exports the same shape as Codex", () => {
    for (const name of [
      "OpenCodeAgent",
      "OPENCODE_AGENT_DEFINITION",
      "OpenCodeSdkDriver",
      "fromOpenCodeSdkHost",
      "parseOpenCodeModel",
      "OPENCODE_PROVIDER",
      "OPENCODE_ENV_ALLOWLIST",
      "OPENCODE_CLIENT_REQUIRED",
      "OPENCODE_MODEL_REQUIRED",
      "OPENCODE_MODEL_NOT_ADMITTED",
      "OPENCODE_SESSION_NOT_FOUND",
      "OPENCODE_EXECUTION_FAILED",
      "OPENCODE_INTERRUPTED",
      "OPENCODE_PERMISSION_UNANSWERED",
      "OPENCODE_EVENT_LIMIT",
      "OPENCODE_IDLE_TIMEOUT",
      "OPENCODE_STREAM_ENDED",
      "OPENCODE_TRANSPORT_ERROR",
    ]) {
      expect(name in agents).toBe(true);
    }
    for (const code of [
      "OPENCODE_CLIENT_REQUIRED",
      "OPENCODE_MODEL_REQUIRED",
      "OPENCODE_MODEL_NOT_ADMITTED",
      "OPENCODE_SESSION_NOT_FOUND",
      "OPENCODE_EXECUTION_FAILED",
      "OPENCODE_INTERRUPTED",
      "OPENCODE_PERMISSION_UNANSWERED",
      "OPENCODE_EVENT_LIMIT",
      "OPENCODE_IDLE_TIMEOUT",
      "OPENCODE_STREAM_ENDED",
      "OPENCODE_TRANSPORT_ERROR",
    ]) {
      expect((agents as Record<string, unknown>)[code]).toBe(code);
    }
  });

  test("the root entry does not export the OpenCode agent", async () => {
    const root = await import("../../../src/index.js");
    expect("OpenCodeAgent" in root).toBe(false);
    expect("OpenCodeSdkDriver" in root).toBe(false);
  });

  test("OpenCodeAgent builds the SDK driver and refuses driver with driverOptions", () => {
    const agent = new OpenCodeAgent({ name: "oc", driverOptions: { model: MODEL } });
    expect(agent.driver).toBeInstanceOf(OpenCodeSdkDriver);
    expect(agent.provider).toEqual(OPENCODE_PROVIDER);
    expect(OpenCodeAgent.definition).toBe(OPENCODE_AGENT_DEFINITION);
    expect(OPENCODE_AGENT_DEFINITION.runtime).toBe("sdk");
    expect(
      () =>
        new OpenCodeAgent({
          name: "oc",
          driver: new OpenCodeSdkDriver({}),
          driverOptions: { model: MODEL },
        }),
    ).toThrow(InputValidationError);
  });

  test("no module under src imports an @opencode package", () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (path.endsWith(".ts")) {
          const text = readFileSync(path, "utf8");
          if (/from\s+["']@opencode\/|import\(\s*["']@opencode\//.test(text)) {
            offenders.push(path);
          }
        }
      }
    };
    walk(join(ROOT, "src"));
    expect(offenders).toEqual([]);
  });

  test("the OpenCode packages stay optional peers", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    for (const name of ["@opencode/client", "@opencode/sdk"]) {
      expect(pkg.dependencies?.[name]).toBeUndefined();
      expect(pkg.peerDependencies?.[name]).toBe("2.7.0");
      expect(pkg.peerDependenciesMeta?.[name]).toEqual({ optional: true });
      expect(pkg.devDependencies?.[name]).toBe("2.7.0");
    }
  });
});

describe("OpenCode driver: fields and model", () => {
  test("parseOpenCodeModel splits at the first slash", () => {
    expect(parseOpenCodeModel(MODEL)).toEqual({
      providerID: "gateway",
      modelID: "minimax/minimax-m3.1-flash",
    });
    expect(parseOpenCodeModel({ providerID: "a", modelID: "b" })).toEqual({
      providerID: "a",
      modelID: "b",
    });
    for (const bad of ["", "nomodel", "/x", "x/", " / ", { providerID: "", modelID: "b" }]) {
      expect(parseOpenCodeModel(bad as never)).toBeUndefined();
    }
  });

  test("driver fields", () => {
    const driver = new OpenCodeSdkDriver({ model: MODEL });
    expect(driver.providerId).toBe("opencode");
    expect(driver.model).toBe(MODEL);
    expect(driver.requireExplicitModel).toBe(true);
    expect(driver.reportsResolvedModel).toBe(true);
    const caps = driver.capabilities();
    expect(caps).toMatchObject({
      streaming: true,
      sessions: true,
      permissions: true,
      approvals: true,
    });
    for (const [key, value] of Object.entries(caps)) {
      if (!["streaming", "sessions", "permissions", "approvals"].includes(key)) {
        expect(value).not.toBe(true);
      }
    }
  });
});

describe("OpenCode driver: refusals before any client call", () => {
  test("no client: one error, no import, never a spawn", async () => {
    const events = await run(new OpenCodeSdkDriver({ model: MODEL }));
    expect(types(events)).toEqual(["started", "error", "completed"]);
    expect(errorOf(events)).toMatchObject({
      code: "OPENCODE_CLIENT_REQUIRED",
      recoverable: false,
    });
    expect(completedOf(events).exitCode).toBe(1);
  });

  test("no model", async () => {
    const fake = createFakeOpenCodeClient();
    const events = await run(new OpenCodeSdkDriver({ client: fake.client }));
    expect(errorOf(events)).toMatchObject({
      code: "OPENCODE_MODEL_REQUIRED",
      recoverable: false,
    });
    expect(fake.calls).toEqual([]);
  });

  test("a model outside the admission list", async () => {
    const fake = createFakeOpenCodeClient();
    const events = await run(
      new OpenCodeSdkDriver({
        client: fake.client,
        model: "gateway/other/model",
        allowedModels: [MODEL],
      }),
    );
    expect(errorOf(events)).toMatchObject({
      code: "OPENCODE_MODEL_NOT_ADMITTED",
      recoverable: false,
    });
    expect(fake.calls).toEqual([]);
    expect(completedOf(events).exitCode).toBe(1);
  });

  test("an aborted signal", async () => {
    const fake = createFakeOpenCodeClient();
    const controller = new AbortController();
    controller.abort();
    const events = await run(
      new OpenCodeSdkDriver({ client: fake.client, model: MODEL }),
      { abortSignal: controller.signal },
    );
    expect(errorOf(events)?.code).toBe("OPENCODE_INTERRUPTED");
    expect(fake.calls).toEqual([]);
  });
});

describe("OpenCode driver: a clean run", () => {
  test("creates an isolated session, streams ordered deltas and one final output", async () => {
    const other = "ses_other";
    const dup = ev.textDelta(S, "msg_a", 0, "He", "evt_dup");
    const fake = createFakeOpenCodeClient({
      events: [
        ev.modelSelected(S, "gateway", "minimax/minimax-m3.1-flash"),
        dup,
        ev.textDelta(other, "msg_x", 0, "LEAK"),
        dup,
        ev.textDelta(S, "msg_a", 0, "llo"),
        ev.textEnded(S, "msg_a", 0, "Hello"),
        ev.textDelta(S, "msg_a", 0, "late"),
        ev.usage(S, 0.0012, 10, 5),
        ev.succeeded(other),
        ev.succeeded(S),
      ],
    });
    const driver = new OpenCodeSdkDriver({ client: fake.client, model: MODEL });
    const events = await run(driver, {
      instruction: "Be brief.",
      workingDirectory: "/work/acme",
      permissions: { mode: "read-only" },
    });

    expect(events[0]).toMatchObject({
      type: "started",
      providerId: "opencode",
      model: MODEL,
    });
    const create = fake.calls.find((c) => c.method === "session.create");
    expect(create?.input).toMatchObject({
      model: { id: "minimax/minimax-m3.1-flash", providerID: "gateway" },
      location: { directory: "/work/acme" },
    });
    const rules = (create?.input as { permissions: { action: string; resource: string; effect: string }[] }).permissions;
    expect(rules[0]).toEqual({ action: "*", resource: "*", effect: "deny" });
    expect(rules.some((r) => r.action === "*" && r.effect === "allow")).toBe(false);

    // Subscribe before prompt.
    const order = fake.calls.map((c) => c.method);
    expect(order.indexOf("event.subscribe")).toBeLessThan(order.indexOf("session.prompt"));
    expect(fake.calls.find((c) => c.method === "session.prompt")?.input).toEqual({
      sessionID: S,
      text: "Be brief.\n\nSay OK",
    });

    const outputs = events.filter((e) => e.type === "output") as Extract<ExternalAgentEvent, { type: "output" }>[];
    expect(outputs.map((o) => [o.content, o.partial === true])).toEqual([
      ["He", true],
      ["llo", true],
      ["Hello", false],
    ]);
    expect(outputs.at(-1)?.turnComplete).toBe(true);
    expect(JSON.stringify(events)).not.toContain("LEAK");

    const state = events.filter((e) => e.type === "state_delta");
    expect(state).toEqual([
      { type: "state_delta", stateDelta: { "opencode_session:oc": S }, timestamp: expect.any(Number) },
    ]);
    expect(completedOf(events)).toMatchObject({
      type: "completed",
      exitCode: 0,
      model: MODEL,
      sessionId: S,
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        cacheReadInputTokens: 3,
        cacheCreationInputTokens: 4,
        totalCostUsd: 0.0012,
        scope: "run",
      },
    });
    expect(fake.subscriptionAborted()).toBe(true);
    expect(fake.count("session.remove")).toBe(0);
  });

  test("the final text is the last message's ended texts in ordinal order", async () => {
    const fake = createFakeOpenCodeClient({
      events: [
        ev.textEnded(S, "msg_a", 0, "first message"),
        ev.textEnded(S, "msg_b", 1, " world"),
        ev.textEnded(S, "msg_b", 0, "hello"),
        ev.idle(S),
      ],
    });
    const events = await run(new OpenCodeSdkDriver({ client: fake.client, model: MODEL }));
    const finals = events.filter((e) => e.type === "output" && !e.partial);
    expect(finals).toHaveLength(1);
    expect((finals[0] as { content: string }).content).toBe("hello world");
    expect(completedOf(events).exitCode).toBe(0);
  });

  test("tool calls and results keep their names and ids", async () => {
    const fake = createFakeOpenCodeClient({
      events: [
        ev.toolInputStarted(S, "call_1", "read"),
        ev.toolCalled(S, "call_1", { path: "README.md" }),
        ev.toolCalled(S, "call_1", { path: "README.md" }),
        ev.toolSuccess(S, "call_1", ["line one", "line two"]),
        ev.toolInputStarted(S, "call_2", "pai_task_get"),
        ev.toolCalled(S, "call_2", { id: "acme" }),
        ev.toolFailed(S, "call_2", "denied"),
        ev.toolCalled(S, "call_3", {}),
        ev.succeeded(S),
      ],
    });
    const events = await run(new OpenCodeSdkDriver({ client: fake.client, model: MODEL }));
    const tools = events.filter((e) => e.type === "tool_call" || e.type === "tool_result");
    expect(tools).toEqual([
      { type: "tool_call", name: "read", input: { path: "README.md" }, callId: "call_1", timestamp: expect.any(Number) },
      { type: "tool_result", name: "read", callId: "call_1", result: "line one\nline two", timestamp: expect.any(Number) },
      { type: "tool_call", name: "pai_task_get", input: { id: "acme" }, callId: "call_2", timestamp: expect.any(Number) },
      { type: "tool_result", name: "pai_task_get", callId: "call_2", result: null, error: "denied", timestamp: expect.any(Number) },
      { type: "tool_call", name: "unknown", input: {}, callId: "call_3", timestamp: expect.any(Number) },
    ]);
  });

  test("persistSession false removes only the owned session and emits no state", async () => {
    const fake = createFakeOpenCodeClient({ events: [ev.succeeded(S)] });
    const events = await run(
      new OpenCodeSdkDriver({ client: fake.client, model: MODEL, persistSession: false }),
    );
    expect(fake.calls.filter((c) => c.method === "session.remove").map((c) => c.input)).toEqual([
      { sessionID: S },
    ]);
    expect(events.some((e) => e.type === "state_delta")).toBe(false);
    expect(completedOf(events).sessionId).toBeUndefined();
  });

  test("a failing remove is swallowed", async () => {
    const fake = createFakeOpenCodeClient({
      events: [ev.succeeded(S)],
      reject: { "session.remove": new Error("gone") },
    });
    const events = await run(
      new OpenCodeSdkDriver({ client: fake.client, model: MODEL, persistSession: false }),
    );
    expect(completedOf(events)).toMatchObject({ type: "completed", exitCode: 0 });
  });
});

describe("OpenCode driver: resume", () => {
  test("resumes the saved session, never removes it and reports session usage", async () => {
    const fake = createFakeOpenCodeClient({
      sessionId: "ses_new_should_not_exist",
      existingSessions: ["ses_saved"],
      events: [ev.usage("ses_saved", 0.5, 100, 50), ev.textEnded("ses_saved", "m", 0, "again"), ev.succeeded("ses_saved")],
    });
    const driver = new OpenCodeSdkDriver({ client: fake.client, model: MODEL, persistSession: false });
    const events = await withDeadline(
      collect(
        driver.run({
          provider: OPENCODE_PROVIDER,
          context: contextWith("Go on", { "opencode_session:oc": "ses_saved" }),
        } as never),
      ),
      15_000,
      "resume",
    );
    expect(fake.count("session.create")).toBe(0);
    expect(fake.calls.find((c) => c.method === "session.get")?.input).toEqual({ sessionID: "ses_saved" });
    expect(fake.count("session.remove")).toBe(0);
    expect(events.some((e) => e.type === "state_delta")).toBe(false);
    expect(completedOf(events)).toMatchObject({ exitCode: 0, usage: { scope: "session", totalCostUsd: 0.5 } });
  });

  test("runtimeSession.id wins over state", async () => {
    const fake = createFakeOpenCodeClient({ existingSessions: ["ses_rt"], events: [ev.succeeded("ses_rt")] });
    const driver = new OpenCodeSdkDriver({ client: fake.client, model: MODEL });
    await run(driver, { runtimeSession: { id: "ses_rt" } });
    expect(fake.calls.find((c) => c.method === "session.get")?.input).toEqual({ sessionID: "ses_rt" });
  });

  test("a missing saved session is an error, not a new session", async () => {
    const fake = createFakeOpenCodeClient({ existingSessions: [] });
    const events = await run(new OpenCodeSdkDriver({ client: fake.client, model: MODEL }), {
      runtimeSession: { id: "ses_gone" },
    });
    expect(errorOf(events)).toMatchObject({ code: "OPENCODE_SESSION_NOT_FOUND", recoverable: false });
    expect(fake.count("session.create")).toBe(0);
    expect(fake.count("session.prompt")).toBe(0);
    expect(completedOf(events).exitCode).toBe(1);
  });
});

describe("OpenCode driver: errors, limits and cancellation", () => {
  test("execution failure: no body leaks, rate limit is recoverable, no fallback", async () => {
    const fake = createFakeOpenCodeClient({
      events: [ev.failed(S, 429, "rate limited", "SECRET-BODY-acme-key")],
    });
    const events = await run(new OpenCodeSdkDriver({ client: fake.client, model: MODEL }));
    expect(errorOf(events)).toMatchObject({
      code: "OPENCODE_EXECUTION_FAILED",
      message: "ProviderError: rate limited",
      recoverable: true,
    });
    expect(JSON.stringify(events)).not.toContain("SECRET-BODY");
    expect(completedOf(events)).toMatchObject({ exitCode: 1, model: MODEL });
    expect(fake.count("session.create")).toBe(1);
    expect(fake.count("session.prompt")).toBe(1);
  });

  test("a 400 failure is not recoverable", async () => {
    const fake = createFakeOpenCodeClient({ events: [ev.failed(S, 400, "bad")] });
    const events = await run(new OpenCodeSdkDriver({ client: fake.client, model: MODEL }));
    expect(errorOf(events)?.recoverable).toBe(false);
  });

  test("an interruption from the server ends as failed", async () => {
    const fake = createFakeOpenCodeClient({ events: [ev.interrupted(S, "shutdown")] });
    const events = await run(new OpenCodeSdkDriver({ client: fake.client, model: MODEL }));
    expect(errorOf(events)).toMatchObject({ code: "OPENCODE_INTERRUPTED", recoverable: false });
    expect(completedOf(events).exitCode).toBe(1);
  });

  test("a stream that ends without a terminal event is never clean", async () => {
    const fake = createFakeOpenCodeClient({ events: [ev.textDelta(S, "m", 0, "half")] });
    const events = await run(new OpenCodeSdkDriver({ client: fake.client, model: MODEL }));
    expect(errorOf(events)?.code).toBe("OPENCODE_STREAM_ENDED");
    expect(completedOf(events).exitCode).toBe(1);
    expect(events.some((e) => e.type === "output" && !e.partial)).toBe(false);
  });

  test("a rejected prompt is a transport error", async () => {
    const fake = createFakeOpenCodeClient({ reject: { "session.prompt": new Error("connection refused") } });
    const events = await run(new OpenCodeSdkDriver({ client: fake.client, model: MODEL }));
    expect(errorOf(events)).toMatchObject({ code: "OPENCODE_TRANSPORT_ERROR", recoverable: true });
    expect(completedOf(events).exitCode).toBe(1);
    expect(fake.subscriptionAborted()).toBe(true);
  });

  test("maxEvents is checked before handling the next event", async () => {
    const fake = createFakeOpenCodeClient({
      events: [ev.textDelta(S, "m", 0, "a"), ev.textDelta(S, "m", 0, "b"), ev.textDelta(S, "m", 0, "c"), ev.succeeded(S)],
    });
    const events = await run(new OpenCodeSdkDriver({ client: fake.client, model: MODEL, maxEvents: 2 }));
    const partials = events.filter((e) => e.type === "output" && e.partial);
    expect(partials).toHaveLength(2);
    expect(errorOf(events)?.code).toBe("OPENCODE_EVENT_LIMIT");
    expect(fake.count("session.interrupt")).toBe(1);
    expect(completedOf(events).exitCode).toBe(1);
  });

  test("idle timeout interrupts and fails", async () => {
    const fake = createFakeOpenCodeClient({ events: [], hold: true });
    const events = await run(new OpenCodeSdkDriver({ client: fake.client, model: MODEL, idleTimeoutMs: 50 }));
    expect(errorOf(events)).toMatchObject({ code: "OPENCODE_IDLE_TIMEOUT", recoverable: true });
    expect(fake.count("session.interrupt")).toBe(1);
    expect(fake.subscriptionAborted()).toBe(true);
  });

  test("abort during a run interrupts once and ends", async () => {
    const fake = createFakeOpenCodeClient({ events: [ev.textDelta(S, "m", 0, "work")], hold: true });
    const controller = new AbortController();
    const driver = new OpenCodeSdkDriver({ client: fake.client, model: MODEL });
    const events: ExternalAgentEvent[] = [];
    await withDeadline(
      (async () => {
        for await (const event of driver.run({
          provider: OPENCODE_PROVIDER,
          context: contextWith("Say OK"),
          abortSignal: controller.signal,
        } as never)) {
          events.push(event);
          if (event.type === "output") controller.abort();
        }
      })(),
      15_000,
      "abort",
    );
    expect(fake.count("session.interrupt")).toBe(1);
    expect(errorOf(events)?.code).toBe("OPENCODE_INTERRUPTED");
    expect(completedOf(events).exitCode).toBe(1);
    expect(fake.subscriptionAborted()).toBe(true);
  });
});

describe("OpenCode driver: permissions", () => {
  test("read-only rejects without asking the host", async () => {
    let asked = 0;
    const fake = createFakeOpenCodeClient({
      events: [ev.permissionAsked(S, "perm_1", "bash", ["rm -rf /"]), ev.succeeded(S)],
    });
    await run(new OpenCodeSdkDriver({ client: fake.client, model: MODEL }), {
      permissions: { mode: "read-only" },
      requestPermission: async () => {
        asked += 1;
        return { behavior: "allow" };
      },
    });
    expect(asked).toBe(0);
    expect(fake.calls.filter((c) => c.method === "permission.reply").map((c) => c.input)).toEqual([
      { sessionID: S, requestID: "perm_1", decision: "reject" },
    ]);
  });

  test("the host decides once; never always", async () => {
    const seen: unknown[] = [];
    const fake = createFakeOpenCodeClient({
      events: [
        ev.permissionAsked(S, "perm_1", "edit", ["src/a.ts"]),
        ev.permissionAsked(S, "perm_2", "bash", ["ls"]),
        ev.permissionAsked("ses_other", "perm_x", "bash", ["ls"]),
        ev.succeeded(S),
      ],
    });
    await run(new OpenCodeSdkDriver({ client: fake.client, model: MODEL }), {
      permissions: { mode: "ask" },
      requestPermission: async (request: { requestId: string; toolName: string; input: unknown }) => {
        seen.push(request);
        return request.requestId === "perm_1"
          ? { behavior: "allow" }
          : { behavior: "deny", message: "no" };
      },
    });
    expect(seen).toEqual([
      expect.objectContaining({ requestId: "perm_1", toolName: "edit", input: { resources: ["src/a.ts"] } }),
      expect.objectContaining({ requestId: "perm_2", toolName: "bash", input: { resources: ["ls"] } }),
    ]);
    expect(fake.calls.filter((c) => c.method === "permission.reply").map((c) => c.input)).toEqual([
      { sessionID: S, requestID: "perm_1", decision: "once" },
      { sessionID: S, requestID: "perm_2", decision: "reject" },
    ]);
  });

  test("without a host approver the request is rejected", async () => {
    const fake = createFakeOpenCodeClient({
      events: [ev.permissionAsked(S, "perm_1", "edit", ["a"]), ev.succeeded(S)],
    });
    await run(new OpenCodeSdkDriver({ client: fake.client, model: MODEL }), { permissions: { mode: "ask" } });
    expect(fake.calls.find((c) => c.method === "permission.reply")?.input).toMatchObject({ decision: "reject" });
  });

  test("no permission API interrupts and fails", async () => {
    const fake = createFakeOpenCodeClient({
      noPermissionApi: true,
      events: [ev.permissionAsked(S, "perm_1", "edit", ["a"]), ev.succeeded(S)],
    });
    const events = await run(new OpenCodeSdkDriver({ client: fake.client, model: MODEL }));
    expect(fake.count("session.interrupt")).toBe(1);
    expect(errorOf(events)).toMatchObject({ code: "OPENCODE_PERMISSION_UNANSWERED", recoverable: false });
    expect(completedOf(events).exitCode).toBe(1);
  });
});

describe("fromOpenCodeSdkHost", () => {
  test("maps the host's non-deprecated names and never closes it", () => {
    let closed = false;
    const sessions = {} as never;
    const events = {} as never;
    const host = { sessions, events, close: async () => { closed = true; } };
    const client = fromOpenCodeSdkHost(host as never);
    expect(client.session).toBe(sessions);
    expect(client.event).toBe(events);
    expect("permission" in client).toBe(false);
    expect(closed).toBe(false);
  });
});
