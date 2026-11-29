/**
 * `runExternalAgentOnce` reports what delegated sub-agents cost, each in its
 * own scope, so a spend ledger never counts a run's spend too low.
 */
import { describe, expect, test } from "bun:test";
import { type BaseAgent, SequentialAgent } from "@google/adk";
import { CLAUDE_MAX_BUDGET_INVALID } from "../../src/agents/driver/claude-run-caps.js";
import {
  ExternalAgent,
  type ExternalAgentEvent,
  type ExternalAgentRunRequest,
  runExternalAgentOnce,
} from "../../src/agents/index.js";
import { CLAUDE_PROVIDER } from "../../src/agents/provider/schema.js";

type Completed = Extract<ExternalAgentEvent, { type: "completed" }>;

function child(completed: Completed): ExternalAgent {
  return new ExternalAgent({
    name: "acme_writer",
    provider: CLAUDE_PROVIDER,
    permissions: { mode: "workspace-write", allowNetwork: false },
    driver: {
      providerId: CLAUDE_PROVIDER.id,
      async *run() {
        yield { type: "output", content: "written" };
        yield completed;
      },
    },
  });
}

/** A child whose driver runs `run`, which may end without `completed`. */
function dyingChild(
  run: () => AsyncGenerator<ExternalAgentEvent>,
  name = "acme_writer",
): ExternalAgent {
  return new ExternalAgent({
    name,
    provider: CLAUDE_PROVIDER,
    permissions: { mode: "workspace-write", allowNetwork: false },
    driver: { providerId: CLAUDE_PROVIDER.id, run },
  });
}

function parent(
  completed: Completed,
  subAgent: BaseAgent,
  delegations = 1,
): ExternalAgent {
  return new ExternalAgent({
    name: "acme_lead",
    provider: CLAUDE_PROVIDER,
    permissions: { mode: "read-only", allowNetwork: false },
    subAgents: [subAgent],
    delegation: { finalAnswer: "coordinator" },
    driver: {
      providerId: CLAUDE_PROVIDER.id,
      async *run(request: ExternalAgentRunRequest) {
        for (let count = 0; count < delegations; count++) {
          await request.toolGateway?.runSubAgent({
            agentName: subAgent.name,
            task: "write it",
          });
        }
        yield { type: "output", content: "lead done" };
        yield completed;
      },
    },
  });
}

const leadRun: Completed = {
  type: "completed",
  exitCode: 0,
  sessionId: "sdk-acme-lead",
  usage: { inputTokens: 5, outputTokens: 1, totalCostUsd: 0.2, scope: "run" },
};
const leadSession: Completed = {
  ...leadRun,
  usage: { ...leadRun.usage, scope: "session" },
};
/** What `ClaudeAgentSdkDriver` yields when its budget refuses a run. */
const budgetRefusal: ExternalAgentEvent = {
  type: "error",
  message: "ClaudeAgentSdkDriver: budget. The run did not start.",
  code: CLAUDE_MAX_BUDGET_INVALID,
  recoverable: false,
};
const paidChild: Completed = {
  type: "completed",
  exitCode: 0,
  sessionId: "sdk-acme-child",
  usage: { inputTokens: 10, outputTokens: 2, totalCostUsd: 0.1, scope: "run" },
};

describe("delegated spend", () => {
  test("a session-scoped parent reports its paid child's run cost", async () => {
    const outcome = await runExternalAgentOnce(
      parent(leadSession, child(paidChild)),
      { prompt: "lead" },
    );
    expect(outcome.usage.scope).toBe("session");
    expect(outcome.usage.costUsd).toBe(0.2);
    expect(outcome.usage.delegated).toEqual([
      {
        agentName: "acme_writer",
        costUsd: 0.1,
        scope: "run",
        sessionId: "sdk-acme-child",
      },
    ]);
    expect(outcome.usage.costUnknown).toBeUndefined();
  });

  test("a run-scoped parent reports its session-scoped child", async () => {
    const outcome = await runExternalAgentOnce(
      parent(
        leadRun,
        child({
          ...paidChild,
          usage: { ...paidChild.usage, totalCostUsd: 0.4, scope: "session" },
        }),
      ),
      { prompt: "lead" },
    );
    // The gateway sum leaves the session total out.
    expect(outcome.usage.costUsd).toBeCloseTo(0.2, 10);
    expect(outcome.usage.delegated).toEqual([
      {
        agentName: "acme_writer",
        costUsd: 0.4,
        scope: "session",
        sessionId: "sdk-acme-child",
      },
    ]);
    expect(outcome.usage.costUnknown).toBeUndefined();
  });

  test("a child that reports no cost makes the cost unknown", async () => {
    const outcome = await runExternalAgentOnce(
      parent(
        leadRun,
        child({
          type: "completed",
          exitCode: 0,
          sessionId: "sdk-acme-child",
          usage: { inputTokens: 10, outputTokens: 2 },
        }),
      ),
      { prompt: "lead" },
    );
    expect(outcome.usage.costUsd).toBeCloseTo(0.2, 10);
    expect(outcome.usage.costUnknown).toBe(true);
  });

  test("a parent without a cost of its own is unknown even when its child paid", async () => {
    const outcome = await runExternalAgentOnce(
      parent(
        { type: "completed", exitCode: 0, sessionId: "sdk-acme-lead" },
        child(paidChild),
      ),
      { prompt: "lead" },
    );
    // usage.costUsd holds only the child's cost.
    expect(outcome.usage.costUsd).toBeCloseTo(0.1, 10);
    expect(outcome.usage.costUnknown).toBe(true);
  });

  test("a child that throws before completing makes the cost unknown", async () => {
    const outcome = await runExternalAgentOnce(
      parent(
        leadRun,
        dyingChild(async function* () {
          yield { type: "output", content: "half written" };
          throw new Error("acme writer crashed");
        }),
      ),
      { prompt: "lead" },
    );
    expect(outcome.usage.costUsd).toBeCloseTo(0.2, 10);
    expect(outcome.usage.costUnknown).toBe(true);
  });

  test("a child that only yields an error makes the cost unknown", async () => {
    const outcome = await runExternalAgentOnce(
      parent(
        leadRun,
        dyingChild(async function* () {
          yield { type: "error", message: "acme writer failed" };
        }),
      ),
      { prompt: "lead" },
    );
    expect(outcome.usage.costUnknown).toBe(true);
  });

  test("a child that ends silently makes the cost unknown", async () => {
    const outcome = await runExternalAgentOnce(
      parent(
        leadRun,
        dyingChild(async function* () {
          yield* [];
        }),
      ),
      { prompt: "lead" },
    );
    expect(outcome.usage.costUnknown).toBe(true);
  });

  test("a second delegation that dies makes the cost unknown", async () => {
    let calls = 0;
    const outcome = await runExternalAgentOnce(
      parent(
        leadRun,
        dyingChild(async function* () {
          calls++;
          if (calls > 1) throw new Error("acme writer crashed");
          yield { type: "output", content: "written" };
          yield paidChild;
        }),
        2,
      ),
      { prompt: "lead" },
    );
    expect(calls).toBe(2);
    // The dead run is listed without a cost.
    expect(outcome.usage.delegated?.map((entry) => entry.costUsd)).toEqual([
      0.1,
      undefined,
    ]);
    expect(outcome.usage.costUnknown).toBe(true);
  });

  test("two measured delegations keep the cost known", async () => {
    const outcome = await runExternalAgentOnce(
      parent(leadRun, child(paidChild), 2),
      { prompt: "lead" },
    );
    expect(outcome.usage.delegated).toHaveLength(2);
    expect(outcome.usage.costUnknown).toBeUndefined();
  });

  test("a child that ends silently is listed without a cost", async () => {
    const outcome = await runExternalAgentOnce(
      parent(
        leadRun,
        dyingChild(async function* () {
          yield* [];
        }),
      ),
      { prompt: "lead" },
    );
    expect(outcome.usage.delegated).toEqual([{ agentName: "acme_writer" }]);
  });

  test("a child its budget refused before it started costs zero", async () => {
    const outcome = await runExternalAgentOnce(
      parent(
        leadRun,
        dyingChild(async function* () {
          yield budgetRefusal;
        }),
      ),
      { prompt: "lead" },
    );
    expect(outcome.usage.delegated).toEqual([
      { agentName: "acme_writer", costUsd: 0, scope: "run" },
    ]);
    expect(outcome.usage.costUnknown).toBeUndefined();
  });

  test("a refused child that already did work is not free", async () => {
    const outcome = await runExternalAgentOnce(
      parent(
        leadRun,
        dyingChild(async function* () {
          yield { type: "output", content: "half written" };
          yield budgetRefusal;
        }),
      ),
      { prompt: "lead" },
    );
    expect(outcome.usage.costUnknown).toBe(true);
  });

  test("a run with no delegation has neither field", async () => {
    const outcome = await runExternalAgentOnce(child(paidChild), {
      prompt: "write",
    });
    expect(outcome.usage.delegated).toBeUndefined();
    expect(outcome.usage.costUnknown).toBeUndefined();
  });
});

/** A pipeline the lead delegates to; its children start with no delegation event. */
function pipeline(...subAgents: BaseAgent[]): SequentialAgent {
  return new SequentialAgent({ name: "acme_pipeline", subAgents });
}

describe("delegated spend through a composite target", () => {
  test("an external child that dies inside a pipeline makes the cost unknown", async () => {
    const outcome = await runExternalAgentOnce(
      parent(
        leadRun,
        pipeline(
          dyingChild(async function* () {
            yield* [];
            throw new Error("acme writer crashed");
          }),
        ),
      ),
      { prompt: "lead" },
    );
    expect(outcome.usage.costUsd).toBeCloseTo(0.2, 10);
    expect(outcome.usage.costUnknown).toBe(true);
  });

  test("a child that dies after a paid sibling makes the cost unknown", async () => {
    const outcome = await runExternalAgentOnce(
      parent(
        leadRun,
        pipeline(
          dyingChild(async function* () {
            yield { type: "output", content: "drafted" };
            yield paidChild;
          }, "acme_draft"),
          dyingChild(async function* () {
            yield { type: "error", message: "acme writer failed" };
          }),
        ),
      ),
      { prompt: "lead" },
    );
    expect(outcome.usage.delegated).toEqual([
      {
        agentName: "acme_draft",
        costUsd: 0.1,
        scope: "run",
        sessionId: "sdk-acme-child",
      },
      { agentName: "acme_writer" },
    ]);
    expect(outcome.usage.costUnknown).toBe(true);
  });

  test("a pipeline whose external children all report keeps the cost known", async () => {
    const outcome = await runExternalAgentOnce(
      parent(
        leadRun,
        pipeline(
          dyingChild(async function* () {
            yield { type: "output", content: "drafted" };
            yield paidChild;
          }, "acme_draft"),
          child(paidChild),
        ),
      ),
      { prompt: "lead" },
    );
    expect(outcome.usage.delegated).toHaveLength(2);
    expect(outcome.usage.costUnknown).toBeUndefined();
  });
});
