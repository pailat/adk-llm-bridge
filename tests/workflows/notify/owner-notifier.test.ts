import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkflowEvent } from "../../../src/workflows/events.js";
import * as workflows from "../../../src/workflows/index.js";
import {
  createOwnerNotifier,
  type OwnerNotice,
  OwnerNotificationHook,
  type OwnerNotifier,
  OwnerNotifierError,
} from "../../../src/workflows/notify/owner-notifier.js";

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

const waiting = (timestamp: number, stepId = "review"): WorkflowEvent => ({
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

  test("a settled run is a settled notice", async () => {
    const notifier = recorder();
    const hook = new OwnerNotificationHook({ notifier, owner: "acme-owner" });
    await hook.observe(completed(20, "failed"));
    expect(notifier.notices).toEqual([
      {
        kind: "settled",
        owner: "acme-owner",
        ...base,
        status: "failed",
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

test("./workflows exports the owner notification hook", () => {
  expect(workflows.OwnerNotificationHook).toBe(OwnerNotificationHook);
  expect(workflows.createOwnerNotifier).toBe(createOwnerNotifier);
  expect(workflows.OwnerNotifierError).toBe(OwnerNotifierError);
});
