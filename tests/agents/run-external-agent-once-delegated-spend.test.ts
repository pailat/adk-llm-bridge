/**
 * `runExternalAgentOnce` reports what delegated sub-agents cost, each in its
 * own scope, so a spend ledger never counts a run's spend too low.
 */
import { describe, expect, test } from "bun:test";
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

function parent(completed: Completed, subAgent: ExternalAgent): ExternalAgent {
  return new ExternalAgent({
    name: "acme_lead",
    provider: CLAUDE_PROVIDER,
    permissions: { mode: "read-only", allowNetwork: false },
    subAgents: [subAgent],
    delegation: { finalAnswer: "coordinator" },
    driver: {
      providerId: CLAUDE_PROVIDER.id,
      async *run(request: ExternalAgentRunRequest) {
        await request.toolGateway?.runSubAgent({
          agentName: subAgent.name,
          task: "write it",
        });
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

  test("a run with no delegation has neither field", async () => {
    const outcome = await runExternalAgentOnce(child(paidChild), {
      prompt: "write",
    });
    expect(outcome.usage.delegated).toBeUndefined();
    expect(outcome.usage.costUnknown).toBeUndefined();
  });
});
