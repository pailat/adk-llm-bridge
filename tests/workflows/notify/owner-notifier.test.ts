import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BaseAgent,
  createEvent,
  InvocationContext,
  PluginManager,
  REQUEST_INPUT_FUNCTION_CALL_NAME,
} from "@google/adk";
import { defineWorkflow } from "../../../src/workflows/definition.js";
import type { WorkflowEvent } from "../../../src/workflows/events.js";
import * as workflows from "../../../src/workflows/index.js";
import {
  createOwnerNotifier,
  type OwnerNotice,
  OwnerNotificationHook,
  type OwnerNotifier,
  OwnerNotifierError,
} from "../../../src/workflows/notify/owner-notifier.js";
import { WorkflowAgent } from "../../../src/workflows/workflow-agent.js";

const base = {
  workflowId: "acme-flow",
  workflowVersion: "1",
  executionId: "acme-exec-1",
};

function recorder(): OwnerNotifier & { notices: OwnerNotice[] } {
  const notices: OwnerNotice[] = [];
  return {
    notices,
    async notify(notice) {
      notices.push(notice);
    },
  };
}

const waiting = (
  timestamp: number,
  stepId = "review",
): Extract<WorkflowEvent, { type: "step_waiting" }> => ({
  ...base,
  type: "step_waiting",
  timestamp,
  stepId,
  agentName: "reviewer",
  attempt: 1,
  kind: "confirmation",
  functionCallIds: ["call-1"],
});

const completed = (
  timestamp: number,
  status: "completed" | "failed" | "cancelled" = "completed",
): WorkflowEvent => ({
  ...base,
  type: "workflow_completed",
  timestamp,
  summary: {
    ...base,
    status,
    steps: 2,
    replayedSteps: 0,
    startedAt: 0,
    completedAt: timestamp,
  },
});

const started = (
  timestamp: number,
  executionId = base.executionId,
): WorkflowEvent => ({
  ...base,
  executionId,
  type: "workflow_started",
  timestamp,
});

describe("OwnerNotificationHook", () => {
  test("is off by default: nothing is sent", async () => {
    const hook = new OwnerNotificationHook({ owner: "acme-owner" });
    const result = await hook.observe(waiting(1));
    expect(result).toEqual({
      status: "skipped",
      reason: "disabled",
      kind: "need",
      executionId: "acme-exec-1",
    });
  });

  test("sends nothing when no owner is configured", async () => {
    const notifier = recorder();
    const hook = new OwnerNotificationHook({ notifier });
    expect((await hook.observe(waiting(1)))?.reason).toBe("no-owner");
    expect((await hook.observe(completed(2)))?.reason).toBe("no-owner");
    expect(notifier.notices).toHaveLength(0);
    const blank = new OwnerNotificationHook({ notifier, owner: "  " });
    expect((await blank.observe(waiting(1)))?.reason).toBe("no-owner");
  });

  test("a waiting step is a need notice, sent once", async () => {
    const notifier = recorder();
    const hook = new OwnerNotificationHook({ notifier, owner: "acme-owner" });
    expect((await hook.observe(waiting(10)))?.status).toBe("sent");
    // The same need replayed after a restart is not sent again.
    expect((await hook.observe(waiting(11)))?.reason).toBe("duplicate");
    expect(notifier.notices).toEqual([
      {
        kind: "need",
        owner: "acme-owner",
        ...base,
        stepId: "review",
        agentName: "reviewer",
        attempt: 1,
        waitingFor: "confirmation",
        functionCallIds: ["call-1"],
        at: 10,
      },
    ]);
  });

  test("a nested workflow's end after a resume does not settle the run", async () => {
    const notifier = recorder();
    const hook = new OwnerNotificationHook({ notifier, owner: "acme-owner" });
    const nested = { workflowId: "acme-nested" };
    await hook.observe(started(1));
    await hook.observe({
      ...base,
      type: "workflow_waiting",
      timestamp: 2,
      stepIds: ["review"],
      summary: {
        ...base,
        status: "waiting",
        steps: 1,
        replayedSteps: 0,
        startedAt: 1,
        completedAt: 2,
      },
    });
    // The resumed turn's first event comes from the nested workflow.
    await hook.observe({ ...started(3), ...nested });
    const nestedEnd = await hook.observe({ ...completed(4), ...nested });
    expect(nestedEnd).toBeUndefined();
    expect(notifier.notices).toHaveLength(0);
    expect((await hook.observe(completed(5)))?.status).toBe("sent");
    expect(notifier.notices.map((n) => n.workflowId)).toEqual(["acme-flow"]);
  });

  test("the same question forwarded by a parent step is one need notice", async () => {
    const notifier = recorder();
    const hook = new OwnerNotificationHook({ notifier, owner: "acme-owner" });
    const inner = { ...waiting(10), workflowId: "acme-inner", attempt: 1 };
    // The parent's delegating step reports the same call ids, in another
    // order and on its own attempt.
    const outer = {
      ...waiting(11, "delegate"),
      attempt: 3,
      functionCallIds: ["call-2", "call-1"],
    };
    const both = { ...inner, functionCallIds: ["call-1", "call-2"] };
    expect((await hook.observe(both))?.status).toBe("sent");
    expect((await hook.observe(outer))?.reason).toBe("duplicate");
    // A new attempt of the step that asked asks again.
    expect((await hook.observe({ ...both, attempt: 2 }))?.status).toBe("sent");
    // The parent forwarding that new attempt still sends nothing.
    expect(
      (await hook.observe({ ...outer, attempt: 4, timestamp: 12 }))?.reason,
    ).toBe("duplicate");
    expect(notifier.notices.map((n) => [n.workflowId, n.kind])).toEqual([
      ["acme-inner", "need"],
      ["acme-inner", "need"],
    ]);
  });

  test("a completed run is a settled notice", async () => {
    const notifier = recorder();
    const hook = new OwnerNotificationHook({ notifier, owner: "acme-owner" });
    await hook.observe(completed(20));
    expect(notifier.notices).toEqual([
      {
        kind: "settled",
        owner: "acme-owner",
        ...base,
        status: "completed",
        at: 20,
      },
    ]);
  });

  test("other events send nothing", async () => {
    const notifier = recorder();
    const hook = new OwnerNotificationHook({ notifier, owner: "acme-owner" });
    expect(await hook.observe(started(1))).toBeUndefined();
    expect(notifier.notices).toHaveLength(0);
  });

  test("a quiet run gets at most one stall notice per window", async () => {
    let now = 0;
    const notifier = recorder();
    const hook = new OwnerNotificationHook({
      notifier,
      owner: "acme-owner",
      stallAfterMs: 100,
      stallWindowMs: 1000,
      now: () => now,
    });
    await hook.observe(started(0));
    await hook.observe(started(0, "acme-exec-2"));
    await hook.observe(completed(10));

    now = 50;
    expect(await hook.checkStalled()).toEqual([]);
    now = 150;
    const first = await hook.checkStalled();
    expect(first.map((r) => [r.executionId, r.status])).toEqual([
      ["acme-exec-2", "sent"],
    ]);
    expect(notifier.notices[0]?.kind).toBe("settled");
    expect(notifier.notices[1]).toMatchObject({
      kind: "stalled",
      executionId: "acme-exec-2",
      idleMs: 150,
      at: 150,
    });
    // Activity and a new quiet period inside the window: still one notice.
    await hook.observe(started(200, "acme-exec-2"));
    now = 400;
    expect(await hook.checkStalled()).toEqual([]);
    now = 1200;
    expect((await hook.checkStalled()).map((r) => r.status)).toEqual(["sent"]);
    expect(notifier.notices.map((n) => n.kind)).toEqual([
      "settled",
      "stalled",
      "stalled",
    ]);
  });

  test("a waiting run is not stalled", async () => {
    let now = 0;
    const notifier = recorder();
    const hook = new OwnerNotificationHook({
      notifier,
      owner: "acme-owner",
      stallAfterMs: 10,
      now: () => now,
    });
    await hook.observe(started(0));
    await hook.observe({
      ...base,
      type: "workflow_waiting",
      timestamp: 1,
      stepIds: ["review"],
      summary: {
        ...base,
        status: "waiting",
        steps: 1,
        replayedSteps: 0,
        startedAt: 0,
        completedAt: 1,
      },
    });
    now = 1000;
    expect(await hook.checkStalled()).toEqual([]);
  });

  test("a failing notifier is reported, never thrown", async () => {
    const errors: unknown[] = [];
    const hook = new OwnerNotificationHook({
      owner: "acme-owner",
      notifier: {
        notify: async () => {
          throw new Error("down");
        },
      },
      onError: (error) => errors.push(error),
    });
    const result = await hook.observe(waiting(1));
    expect(result?.status).toBe("failed");
    expect(result?.reason).toBe("down");
    expect(errors).toHaveLength(1);
  });

  test("refuses invalid stall timings", () => {
    for (const stallAfterMs of [0, -1, Number.NaN]) {
      expect(
        () => new OwnerNotificationHook({ owner: "acme-owner", stallAfterMs }),
      ).toThrow(OwnerNotifierError);
    }
  });
});

describe("createOwnerNotifier", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });
  const notice: OwnerNotice = {
    kind: "settled",
    owner: "acme-owner",
    ...base,
    status: "completed",
    at: 5,
  };

  test("none sends nothing", async () => {
    const notifier = createOwnerNotifier();
    await notifier.notify(notice);
    expect(createOwnerNotifier({ kind: "none" }).enabled).toBe(false);
    expect(notifier.enabled).toBe(false);
  });

  test("command gets the notice as JSON on stdin, with no inherited env", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acme-notify-"));
    dirs.push(dir);
    const out = join(dir, "notice.json");
    const notifier = createOwnerNotifier({
      kind: "command",
      command: "node",
      args: [
        "-e",
        "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>require('fs').writeFileSync(process.argv[1],JSON.stringify({s,env:Object.keys(process.env)})))",
        out,
      ],
      env: { PATH: process.env.PATH ?? "" },
    });
    expect(notifier.enabled).toBe(true);
    await notifier.notify(notice);
    const written = JSON.parse(readFileSync(out, "utf8"));
    expect(JSON.parse(written.s)).toEqual(notice);
    expect(written.env).not.toContain("HOME");
  });

  test("a command that writes a lot of output still succeeds", async () => {
    const notifier = createOwnerNotifier({
      kind: "command",
      command: "node",
      args: [
        "-e",
        "process.stdin.resume();process.stdin.on('end',()=>{process.stdout.write('x'.repeat(1<<20));process.stderr.write('y'.repeat(1<<20));})",
      ],
      env: { PATH: process.env.PATH ?? "" },
    });
    await notifier.notify(notice);
  });

  test("a command that exits non-zero fails", async () => {
    const notifier = createOwnerNotifier({
      kind: "command",
      command: "node",
      args: ["-e", "process.exit(3)"],
      env: { PATH: process.env.PATH ?? "" },
    });
    await expect(notifier.notify(notice)).rejects.toThrow(/exited with 3/);
  });

  test("a command that hangs is killed after its timeout", async () => {
    const notifier = createOwnerNotifier({
      kind: "command",
      command: "node",
      args: ["-e", "setTimeout(()=>{},60000)"],
      env: { PATH: process.env.PATH ?? "" },
      timeoutMs: 200,
    });
    await expect(notifier.notify(notice)).rejects.toThrow(/timed out/);
  });

  test("webhook posts the notice as JSON without following redirects", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const notifier = createOwnerNotifier({
      kind: "webhook",
      url: "https://hooks.acme.example/owner",
      headers: {
        authorization: "Bearer acme-test",
        "Content-Type": "text/plain",
      },
      fetch: async (url, init) => {
        calls.push({ url: String(url), init: init ?? {} });
        return new Response(null, { status: 204 });
      },
    });
    await notifier.notify(notice);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://hooks.acme.example/owner");
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.redirect).toBe("error");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual(notice);
    const headers = new Headers(calls[0]?.init.headers);
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("authorization")).toBe("Bearer acme-test");
  });

  test("a webhook error status fails", async () => {
    const notifier = createOwnerNotifier({
      kind: "webhook",
      url: "http://127.0.0.1:9/owner",
      fetch: async () => new Response("no", { status: 500 }),
    });
    await expect(notifier.notify(notice)).rejects.toThrow(/500/);
  });

  test("a webhook must be https, or http on loopback, without credentials", () => {
    for (const url of [
      "http://hooks.acme.example/owner",
      "ftp://hooks.acme.example/owner",
      "https://user:secret@hooks.acme.example/owner",
      "not a url",
    ]) {
      expect(() => createOwnerNotifier({ kind: "webhook", url })).toThrow(
        OwnerNotifierError,
      );
    }
    for (const url of [
      "http://localhost:8080/owner",
      "http://127.0.0.1/owner",
      "http://[::1]:3000/owner",
    ]) {
      expect(createOwnerNotifier({ kind: "webhook", url }).enabled).toBe(true);
    }
  });

  test("a command needs a command", () => {
    expect(() => createOwnerNotifier({ kind: "command", command: "" })).toThrow(
      OwnerNotifierError,
    );
  });
});

/** A step agent that waits until its run is aborted. */
class HangingAgent extends BaseAgent {
  readonly started = Promise.withResolvers<void>();

  constructor(name: string) {
    super({ name });
  }

  protected async *runAsyncImpl(context: InvocationContext) {
    this.started.resolve();
    await new Promise((_, reject) => {
      const signal = context.abortSignal;
      if (signal?.aborted) reject(signal.reason);
      signal?.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
    });
    yield createEvent({
      invocationId: context.invocationId,
      author: this.name,
      content: { role: "model", parts: [{ text: "never" }] },
    });
  }

  protected async *runLiveImpl() {}
}

/** A step agent that asks the user for input. */
class AskingAgent extends BaseAgent {
  constructor(name: string) {
    super({ name });
  }

  protected async *runAsyncImpl(context: InvocationContext) {
    yield createEvent({
      invocationId: context.invocationId,
      author: this.name,
      content: {
        role: "model",
        parts: [
          {
            functionCall: {
              id: "acme-ask-1",
              name: REQUEST_INPUT_FUNCTION_CALL_NAME,
              args: { message: "approve?" },
            },
          },
        ],
      },
      longRunningToolIds: ["acme-ask-1"],
    });
  }

  protected async *runLiveImpl() {}
}

/** The workflow events of one real run; a failed run's error is swallowed. */
async function runEvents(
  agent: BaseAgent,
  signal?: AbortSignal,
): Promise<WorkflowEvent[]> {
  const context = new InvocationContext({
    pluginManager: new PluginManager(),
    invocationId: "inv-acme",
    branch: "root",
    agent,
    userContent: { role: "user", parts: [{ text: "task" }] },
    session: {
      id: "s-acme",
      appName: "acme",
      userId: "user",
      state: {},
      events: [],
      lastUpdateTime: 1,
    },
    ...(signal ? { abortSignal: signal } : {}),
  });
  const events: WorkflowEvent[] = [];
  try {
    for await (const event of agent.runAsync(context)) {
      const workflowEvent = event.customMetadata?.workflowEvent;
      if (workflowEvent) events.push(workflowEvent as WorkflowEvent);
    }
  } catch {
    // The run failed; its error event was already yielded.
  }
  return events;
}

async function observeAll(
  hook: OwnerNotificationHook,
  events: readonly WorkflowEvent[],
): Promise<void> {
  for (const event of events) await hook.observe(event);
}

describe("OwnerNotificationHook with real runs", () => {
  test("a failed run is settled as failed, without its message", async () => {
    const events = await runEvents(
      new WorkflowAgent({
        name: "acme_flow",
        definition: defineWorkflow({
          id: "acme-failing",
          version: "1",
          handler: async () => {
            throw new Error("secret token sk-acme in the message");
          },
        }),
      }),
    );
    expect(events.map((event) => event.type)).toContain("error");
    let now = 0;
    const notifier = recorder();
    const hook = new OwnerNotificationHook({
      notifier,
      owner: "acme-owner",
      stallAfterMs: 10,
      now: () => now,
    });
    await observeAll(hook, events);
    expect(notifier.notices).toHaveLength(1);
    expect(notifier.notices[0]).toMatchObject({
      kind: "settled",
      status: "failed",
      workflowId: "acme-failing",
    });
    expect(JSON.stringify(notifier.notices)).not.toContain("sk-acme");
    // Settled, so never stalled.
    now = Number.MAX_SAFE_INTEGER;
    expect(await hook.checkStalled()).toEqual([]);
  });

  test("an aborted run is settled as cancelled", async () => {
    const hanging = new HangingAgent("acme_hanging");
    const controller = new AbortController();
    const run = runEvents(
      new WorkflowAgent({
        name: "acme_flow",
        definition: defineWorkflow({
          id: "acme-aborted",
          version: "1",
          handler: async (ctx) =>
            (
              await ctx.run({
                id: "hang",
                agentName: "acme_hanging",
                input: "x",
              })
            ).output,
        }),
        subAgents: [hanging],
      }),
      controller.signal,
    );
    await hanging.started.promise;
    controller.abort("stopped by the owner");
    const events = await run;
    const notifier = recorder();
    const hook = new OwnerNotificationHook({ notifier, owner: "acme-owner" });
    await observeAll(hook, events);
    expect(
      notifier.notices.map((n) => [n.kind, "status" in n && n.status]),
    ).toEqual([["settled", "cancelled"]]);
  });

  test("a nested workflow's end does not settle its parent", async () => {
    const nested = new WorkflowAgent({
      name: "acme_nested",
      definition: defineWorkflow({
        id: "acme-nested",
        version: "1",
        handler: async () => "inner done",
      }),
    });
    const hanging = new HangingAgent("acme_hanging");
    const controller = new AbortController();
    let now = 0;
    const notifier = recorder();
    const hook = new OwnerNotificationHook({
      notifier,
      owner: "acme-owner",
      stallAfterMs: 10,
      now: () => now,
    });
    const run = runEvents(
      new WorkflowAgent({
        name: "acme_flow",
        definition: defineWorkflow({
          id: "acme-parent",
          version: "1",
          handler: async (ctx) => {
            await ctx.run({
              id: "inner",
              agentName: "acme_nested",
              input: "x",
            });
            return (
              await ctx.run({
                id: "hang",
                agentName: "acme_hanging",
                input: "x",
              })
            ).output;
          },
        }),
        subAgents: [nested, hanging],
      }),
      controller.signal,
    );
    await hanging.started.promise;
    controller.abort("stopped by the owner");
    const events = await run;
    const nestedEnd = events.findIndex(
      (event) =>
        event.type === "workflow_completed" &&
        event.workflowId === "acme-nested",
    );
    expect(nestedEnd).toBeGreaterThan(0);
    // Up to the nested workflow's end, the parent is still running.
    await observeAll(hook, events.slice(0, nestedEnd + 1));
    expect(notifier.notices).toEqual([]);
    now = Number.MAX_SAFE_INTEGER;
    expect(
      (await hook.checkStalled()).map((r) => [r.kind, r.executionId]),
    ).toEqual([["stalled", events[0]?.executionId]]);
    expect(notifier.notices[0]?.workflowId).toBe("acme-parent");
    await observeAll(hook, events.slice(nestedEnd + 1));
    expect(notifier.notices.at(-1)).toMatchObject({
      kind: "settled",
      status: "cancelled",
      workflowId: "acme-parent",
    });
  });

  test("a question inside two nested workflows is one need notice", async () => {
    const asker = new AskingAgent("acme_asker");
    const innermost = new WorkflowAgent({
      name: "acme_innermost",
      subAgents: [asker],
      definition: defineWorkflow({
        id: "acme-innermost",
        version: "1",
        handler: async (ctx) =>
          (await ctx.run({ id: "ask", agentName: "acme_asker", input: "x" }))
            .output,
      }),
    });
    const middle = new WorkflowAgent({
      name: "acme_middle",
      subAgents: [innermost],
      definition: defineWorkflow({
        id: "acme-middle",
        version: "1",
        handler: async (ctx) =>
          (
            await ctx.run({
              id: "innermost",
              agentName: "acme_innermost",
              input: "x",
            })
          ).output,
      }),
    });
    const events = await runEvents(
      new WorkflowAgent({
        name: "acme_flow",
        subAgents: [middle],
        definition: defineWorkflow({
          id: "acme-parent",
          version: "1",
          handler: async (ctx) =>
            (
              await ctx.run({
                id: "middle",
                agentName: "acme_middle",
                input: "x",
              })
            ).output,
        }),
      }),
    );
    // Each nesting level reports the wait.
    expect(
      events.filter((event) => event.type === "step_waiting").length,
    ).toBeGreaterThanOrEqual(3);
    const notifier = recorder();
    const hook = new OwnerNotificationHook({ notifier, owner: "acme-owner" });
    await observeAll(hook, events);
    expect(notifier.notices.map((n) => [n.kind, n.workflowId])).toEqual([
      ["need", "acme-innermost"],
    ]);
  });

  test("a failed nested workflow settles only its parent's execution", async () => {
    const nested = new WorkflowAgent({
      name: "acme_nested",
      definition: defineWorkflow({
        id: "acme-nested",
        version: "1",
        handler: async () => {
          throw new Error("nested failure");
        },
      }),
    });
    const events = await runEvents(
      new WorkflowAgent({
        name: "acme_flow",
        definition: defineWorkflow({
          id: "acme-parent",
          version: "1",
          handler: async (ctx) =>
            (
              await ctx.run({
                id: "inner",
                agentName: "acme_nested",
                input: "x",
              })
            ).output,
        }),
        subAgents: [nested],
      }),
    );
    const notifier = recorder();
    const hook = new OwnerNotificationHook({ notifier, owner: "acme-owner" });
    await observeAll(hook, events);
    const settled = notifier.notices.map((notice) => [
      notice.workflowId,
      "status" in notice ? notice.status : undefined,
    ]);
    // The nested run shares the parent's execution id: one notice, the
    // parent's.
    expect(settled).toEqual([["acme-parent", "failed"]]);
  });
});

/** A notifier whose sends finish only when the test says so. */
function deferredNotifier() {
  const pending: Array<{
    notice: OwnerNotice;
    done: ReturnType<typeof Promise.withResolvers<void>>;
  }> = [];
  return {
    pending,
    notifier: {
      notify(notice: OwnerNotice) {
        const done = Promise.withResolvers<void>();
        pending.push({ notice, done });
        return done.promise;
      },
    } satisfies OwnerNotifier,
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

describe("OwnerNotificationHook stall checks under slow sends", () => {
  function stallHook(notifier: OwnerNotifier, now: () => number) {
    return new OwnerNotificationHook({
      notifier,
      owner: "acme-owner",
      stallAfterMs: 100,
      stallWindowMs: 1000,
      now,
    });
  }

  test("an overlapping check sends no second notice in the window", async () => {
    let now = 0;
    const { notifier, pending } = deferredNotifier();
    const hook = stallHook(notifier, () => now);
    await hook.observe(started(0));
    now = 150;
    const first = hook.checkStalled();
    await settle();
    expect(pending).toHaveLength(1);
    now = 160;
    expect(await hook.checkStalled()).toEqual([]);
    pending[0]?.done.resolve();
    expect((await first).map((r) => r.status)).toEqual(["sent"]);
    expect(pending).toHaveLength(1);
  });

  test("a failed send frees the window again", async () => {
    let now = 0;
    const { notifier, pending } = deferredNotifier();
    const hook = stallHook(notifier, () => now);
    await hook.observe(started(0));
    now = 150;
    const first = hook.checkStalled();
    await settle();
    pending[0]?.done.reject(new Error("down"));
    expect((await first).map((r) => r.status)).toEqual(["failed"]);
    now = 160;
    const second = hook.checkStalled();
    await settle();
    expect(pending).toHaveLength(2);
    pending[1]?.done.resolve();
    expect((await second).map((r) => r.status)).toEqual(["sent"]);
  });

  test("an execution that settles or wakes during a send is not reported", async () => {
    let now = 0;
    const { notifier, pending } = deferredNotifier();
    const hook = stallHook(notifier, () => now);
    await hook.observe(started(0, "acme-exec-a"));
    await hook.observe(started(0, "acme-exec-b"));
    await hook.observe(started(0, "acme-exec-c"));
    now = 150;
    const check = hook.checkStalled();
    await settle();
    expect(pending.map((p) => p.notice.executionId)).toEqual(["acme-exec-a"]);
    // While a's notice is in flight, b completes and c has new activity.
    const settledB = hook.observe({
      ...completed(150),
      executionId: "acme-exec-b",
    });
    await settle();
    await hook.observe(started(150, "acme-exec-c"));
    pending[0]?.done.resolve();
    // b's settled notice was queued on the deferred notifier too.
    await settle();
    for (const entry of pending.slice(1)) entry.done.resolve();
    await settledB;
    const results = await check;
    expect(results.map((r) => r.executionId)).toEqual(["acme-exec-a"]);
    expect(
      pending
        .filter((p) => p.notice.kind === "stalled")
        .map((p) => p.notice.executionId),
    ).toEqual(["acme-exec-a"]);
  });

  test("a stall notice for an execution forgotten during the send is not kept", async () => {
    let now = 0;
    const { notifier, pending } = deferredNotifier();
    const hook = stallHook(notifier, () => now);
    await hook.observe(started(0));
    now = 150;
    const check = hook.checkStalled();
    await settle();
    const done = hook.observe(completed(150));
    await settle();
    for (const entry of pending) entry.done.resolve();
    await done;
    await check;
    // A new run under the same id is stalled again at once: no window left
    // over from the forgotten one.
    await hook.observe(started(200));
    now = 400;
    const again = hook.checkStalled();
    await settle();
    for (const entry of pending) entry.done.resolve();
    expect((await again).map((r) => r.status)).toEqual(["sent"]);
  });

  test("a pause and resume keeps the stall window", async () => {
    let now = 0;
    const notifier = recorder();
    const hook = stallHook(notifier, () => now);
    await hook.observe(started(0));
    now = 150;
    expect((await hook.checkStalled()).map((r) => r.status)).toEqual(["sent"]);
    await hook.observe({
      ...base,
      type: "workflow_waiting",
      timestamp: 160,
      stepIds: ["review"],
      summary: {
        ...base,
        status: "waiting",
        steps: 1,
        replayedSteps: 0,
        startedAt: 0,
        completedAt: 160,
      },
    });
    // Resumed at once, then quiet again inside the window.
    await hook.observe(started(170));
    now = 400;
    expect(await hook.checkStalled()).toEqual([]);
    now = 1200;
    expect((await hook.checkStalled()).map((r) => r.status)).toEqual(["sent"]);
  });
});

test("./workflows exports the owner notification hook", () => {
  expect(workflows.OwnerNotificationHook).toBe(OwnerNotificationHook);
  expect(workflows.createOwnerNotifier).toBe(createOwnerNotifier);
  expect(workflows.OwnerNotifierError).toBe(OwnerNotifierError);
});
