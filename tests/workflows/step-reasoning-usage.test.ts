import { describe, expect, test } from "bun:test";
import {
  type BaseAgent,
  BaseLlm,
  type BaseLlmConnection,
  BuiltInPlanner,
  type Event,
  InvocationContext,
  LlmAgent,
  type LlmResponse,
  PluginManager,
  SequentialAgent,
} from "@google/adk";
import type { GenerateContentConfig } from "@google/genai";
import { convertResponse } from "../../src/converters/response.js";
import { AnthropicLlm } from "../../src/providers/anthropic/anthropic-llm.js";
import { convertAnthropicResponse } from "../../src/providers/anthropic/converters/response.js";
import {
  createWorkflowCheckpoint,
  withWorkflowStepCompleted,
  withWorkflowStepRunning,
} from "../../src/workflows/checkpoint/checkpoint.js";
import { isWorkflowCheckpointV1 } from "../../src/workflows/checkpoint/schema.js";
import type {
  WorkflowStep,
  WorkflowStepResult,
} from "../../src/workflows/contracts.js";
import { defineWorkflow } from "../../src/workflows/definition.js";
import type {
  WorkflowEvent,
  WorkflowStepCompletedEvent,
  WorkflowStepFailedEvent,
} from "../../src/workflows/events.js";
import { WorkflowAgent } from "../../src/workflows/workflow-agent.js";

/** A model that yields fixed, already converted responses. */
class RawLlm extends BaseLlm {
  constructor(readonly responses: readonly LlmResponse[]) {
    super({ model: "raw-reasoning" });
  }
  async *generateContentAsync(): AsyncGenerator<LlmResponse, void> {
    yield* this.responses;
  }
  async connect(): Promise<BaseLlmConnection> {
    throw new Error("not implemented");
  }
}

/**
 * An Anthropic model with an instance `maxTokens` that yields one response
 * per call, in order (the last one again once they run out).
 */
class RawAnthropic extends AnthropicLlm {
  private calls = 0;
  readonly responses: readonly LlmResponse[];
  constructor(maxTokens: number, ...responses: LlmResponse[]) {
    super({ model: "claude-acme", apiKey: "acme-test-key", maxTokens });
    this.responses = responses;
  }
  override async *generateContentAsync(): AsyncGenerator<LlmResponse, void> {
    const index = Math.min(this.calls++, this.responses.length - 1);
    const response = this.responses[index];
    if (response) yield response;
  }
}

function turn(agent: BaseAgent): InvocationContext {
  return new InvocationContext({
    pluginManager: new PluginManager(),
    invocationId: "inv-1",
    branch: "root",
    agent,
    userContent: { role: "user", parts: [{ text: "go" }] },
    session: {
      id: "s",
      appName: "a",
      userId: "u",
      state: {},
      events: [],
      lastUpdateTime: 1,
    },
  });
}

async function runStep(worker: BaseAgent, step: Partial<WorkflowStep> = {}) {
  const agent = new WorkflowAgent({
    name: "wf",
    subAgents: [worker],
    definition: defineWorkflow({
      id: "reasoning",
      version: "1",
      handler: async (ctx) =>
        (
          await ctx.run({
            id: "s1",
            agentName: worker.name,
            input: "x",
            ...step,
          })
        ).output,
    }),
  });
  const events: Event[] = [];
  let error: (Error & { details?: Record<string, unknown> }) | undefined;
  try {
    for await (const event of agent.runAsync(turn(agent))) events.push(event);
  } catch (caught) {
    error = caught as typeof error;
  }
  const flow = events
    .map((event) => event.customMetadata?.workflowEvent as WorkflowEvent)
    .filter(Boolean);
  return {
    error,
    completed: flow.filter(
      (e): e is WorkflowStepCompletedEvent => e.type === "step_completed",
    ),
    failed: flow.filter(
      (e): e is WorkflowStepFailedEvent => e.type === "step_failed",
    ),
  };
}

const writer = (
  response: LlmResponse,
  generateContentConfig?: GenerateContentConfig,
  extra: { planner?: BuiltInPlanner } = {},
) =>
  new LlmAgent({
    name: "writer",
    model: new RawLlm([response]),
    ...(generateContentConfig ? { generateContentConfig } : {}),
    ...extra,
  });

/**
 * The pilot's AI Gateway step, numbers only: the gateway billed 12,000 output
 * tokens (the step's `maxOutputTokens`), of which 7,661 were reasoning, and
 * the step reported 4,339 completion tokens.
 */
const pilotGatewayResponse = (finishReason: "stop" | "length") =>
  convertResponse({
    id: "c",
    object: "chat.completion",
    created: 1,
    model: "acme/reasoner-1",
    choices: [
      {
        index: 0,
        message: { role: "assistant", refusal: null, content: "Acme report" },
        finish_reason: finishReason,
        logprobs: null,
      },
    ],
    usage: {
      prompt_tokens: 2_150,
      completion_tokens: 12_000,
      total_tokens: 14_150,
      completion_tokens_details: { reasoning_tokens: 7_661 },
      prompt_tokens_details: { cached_tokens: 1_024 },
    },
  } as never);

describe("reasoning tokens in step usage", () => {
  test("the pilot step: completion plus reasoning rebuilds the 12,000 billed output tokens", async () => {
    const result = await runStep(
      writer(pilotGatewayResponse("stop"), { maxOutputTokens: 12_000 }),
    );
    expect(result.error).toBeUndefined();
    const usage = result.completed[0]?.result.usage;
    expect(usage).toMatchObject({
      promptTokens: 2_150,
      completionTokens: 4_339,
      reasoningOutputTokens: 7_661,
      totalTokens: 14_150,
      cachedTokens: 1_024,
      llmCalls: 1,
    });
    expect(
      (usage?.completionTokens ?? 0) + (usage?.reasoningOutputTokens ?? 0),
    ).toBe(12_000);
    // No double count: prompt + completion + reasoning is the provider total.
    expect(
      (usage?.promptTokens ?? 0) +
        (usage?.completionTokens ?? 0) +
        (usage?.reasoningOutputTokens ?? 0),
    ).toBe(usage?.totalTokens ?? -1);
  });

  test("Anthropic thinking_tokens are split out of output_tokens", async () => {
    const response = convertAnthropicResponse({
      id: "m",
      type: "message",
      role: "assistant",
      model: "claude-acme",
      content: [{ type: "text", text: "done" }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: {
        input_tokens: 100,
        output_tokens: 12_000,
        output_tokens_details: { thinking_tokens: 7_661 },
      },
    } as never);
    const result = await runStep(writer(response));
    expect(result.completed[0]?.result.usage).toMatchObject({
      completionTokens: 4_339,
      reasoningOutputTokens: 7_661,
      totalTokens: 12_100,
    });
  });

  test("Anthropic without output_tokens_details keeps thinking in completionTokens", async () => {
    const response = convertAnthropicResponse({
      id: "m",
      type: "message",
      role: "assistant",
      model: "claude-acme",
      content: [{ type: "text", text: "done" }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 100, output_tokens: 12_000 },
    } as never);
    const result = await runStep(writer(response));
    const usage = result.completed[0]?.result.usage;
    expect(usage?.completionTokens).toBe(12_000);
    expect(usage && "reasoningOutputTokens" in usage).toBe(false);
  });

  test("a missing totalTokenCount falls back to prompt + candidates + thoughts", async () => {
    const result = await runStep(
      writer({
        content: { role: "model", parts: [{ text: "ok" }] },
        finishReason: "STOP" as never,
        usageMetadata: {
          promptTokenCount: 10,
          candidatesTokenCount: 4,
          thoughtsTokenCount: 6,
        },
      }),
    );
    expect(result.completed[0]?.result.usage).toMatchObject({
      completionTokens: 4,
      reasoningOutputTokens: 6,
      totalTokens: 20,
    });
  });

  test("a reported 0 is kept and summed over model calls", async () => {
    const reply = (thoughts: number): LlmResponse => ({
      content: { role: "model", parts: [{ text: "ok" }] },
      finishReason: "STOP" as never,
      usageMetadata: {
        promptTokenCount: 1,
        candidatesTokenCount: 1,
        thoughtsTokenCount: thoughts,
        totalTokenCount: 2 + thoughts,
      },
    });
    const zero = await runStep(writer(reply(0)));
    expect(zero.completed[0]?.result.usage?.reasoningOutputTokens).toBe(0);

    const seq = new SequentialAgent({
      name: "seq",
      subAgents: [
        new LlmAgent({ name: "a", model: new RawLlm([reply(3)]) }),
        new LlmAgent({ name: "b", model: new RawLlm([reply(5)]) }),
      ],
    });
    const summed = await runStep(seq);
    expect(summed.completed[0]?.result.usage?.reasoningOutputTokens).toBe(8);
  });
});

describe("output settings on every step", () => {
  test("a successful step records maxOutputTokens and the provider-default reasoning", async () => {
    const result = await runStep(
      writer(pilotGatewayResponse("stop"), { maxOutputTokens: 12_000 }),
    );
    expect(result.completed[0]?.result.outputSettings).toEqual([
      {
        author: "writer",
        maxOutputTokens: 12_000,
        reasoning: "provider-default",
      },
    ]);
  });

  test("a successful step whose endpoint reports no usage still records its settings", async () => {
    const result = await runStep(
      writer(
        {
          content: { role: "model", parts: [{ text: "Acme report" }] },
          finishReason: "STOP" as never,
        },
        { maxOutputTokens: 8_000, thinkingConfig: { thinkingBudget: 1_024 } },
      ),
    );
    expect(result.completed[0]?.result.outputSettings).toEqual([
      {
        author: "writer",
        maxOutputTokens: 8_000,
        reasoning: { thinkingBudget: 1_024 },
      },
    ]);
  });

  test("an unset cap and a thinkingConfig are recorded as configured", async () => {
    const result = await runStep(
      writer(pilotGatewayResponse("stop"), {
        thinkingConfig: { thinkingBudget: 2_048, includeThoughts: false },
      }),
    );
    expect(result.completed[0]?.result.outputSettings).toEqual([
      {
        author: "writer",
        maxOutputTokens: "provider-default",
        reasoning: { thinkingBudget: 2_048, includeThoughts: false },
      },
    ]);
  });

  test("a BuiltInPlanner thinkingConfig takes precedence, as ADK applies it", async () => {
    const result = await runStep(
      writer(
        pilotGatewayResponse("stop"),
        { maxOutputTokens: 4_000, thinkingConfig: { thinkingBudget: 1 } },
        {
          planner: new BuiltInPlanner({
            thinkingConfig: { thinkingBudget: 0 },
          }),
        },
      ),
    );
    expect(result.completed[0]?.result.outputSettings?.[0]?.reasoning).toEqual({
      thinkingBudget: 0,
    });
  });

  test("each model-calling agent of the step is listed once, in first-seen order", async () => {
    const reply: LlmResponse = {
      content: { role: "model", parts: [{ text: "ok" }] },
      finishReason: "STOP" as never,
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
    };
    const seq = new SequentialAgent({
      name: "seq",
      subAgents: [
        new LlmAgent({
          name: "a",
          model: new RawLlm([reply]),
          generateContentConfig: { maxOutputTokens: 100 },
        }),
        new LlmAgent({ name: "b", model: new RawLlm([reply]) }),
      ],
    });
    const result = await runStep(seq);
    expect(result.completed[0]?.result.outputSettings).toEqual([
      { author: "a", maxOutputTokens: 100, reasoning: "provider-default" },
      {
        author: "b",
        maxOutputTokens: "provider-default",
        reasoning: "provider-default",
      },
    ]);
  });

  test("an Anthropic instance maxTokens is recorded when the agent sets no cap", async () => {
    const reply: LlmResponse = {
      content: { role: "model", parts: [{ text: "Acme report" }] },
      finishReason: "STOP" as never,
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
    };
    const capped = await runStep(
      new LlmAgent({ name: "writer", model: new RawAnthropic(8_192, reply) }),
    );
    expect(capped.completed[0]?.result.outputSettings).toEqual([
      {
        author: "writer",
        maxOutputTokens: 8_192,
        reasoning: "provider-default",
      },
    ]);

    // The agent's own cap is sent instead of the instance default.
    const own = await runStep(
      new LlmAgent({
        name: "writer",
        model: new RawAnthropic(8_192, reply),
        generateContentConfig: { maxOutputTokens: 2_000 },
      }),
    );
    expect(own.completed[0]?.result.outputSettings?.[0]?.maxOutputTokens).toBe(
      2_000,
    );

    const cut = await runStep(
      new LlmAgent({
        name: "writer",
        model: new RawAnthropic(8_192, {
          ...reply,
          finishReason: "MAX_TOKENS" as never,
        }),
      }),
    );
    expect(cut.failed[0]?.failure.error).toMatchObject({
      code: "WORKFLOW_STEP_INCOMPLETE",
      details: { maxOutputTokens: 8_192 },
    });
  });

  test("a sub-agent without a model records the cap of the Anthropic instance it inherits", async () => {
    const reply: LlmResponse = {
      content: { role: "model", parts: [{ text: "Acme report" }] },
      finishReason: "STOP" as never,
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
    };
    // The parent hands the turn to the child, which sends with the parent's
    // instance; the parent sets its own cap, so only the child inherits 8,192.
    const transfer: LlmResponse = {
      content: {
        role: "model",
        parts: [
          {
            functionCall: {
              id: "call-1",
              name: "transfer_to_agent",
              args: { agent_name: "child" },
            },
          },
        ],
      },
      finishReason: "STOP" as never,
    };
    const parent = (childReply: LlmResponse) =>
      new LlmAgent({
        name: "parent",
        model: new RawAnthropic(8_192, transfer, childReply),
        generateContentConfig: { maxOutputTokens: 100 },
        subAgents: [new LlmAgent({ name: "child" })],
      });

    const ok = await runStep(parent(reply));
    expect(ok.completed[0]?.result.outputSettings).toEqual([
      { author: "parent", maxOutputTokens: 100, reasoning: "provider-default" },
      {
        author: "child",
        maxOutputTokens: 8_192,
        reasoning: "provider-default",
      },
    ]);

    const cut = await runStep(
      parent({ ...reply, finishReason: "MAX_TOKENS" as never }),
    );
    expect(cut.failed[0]?.failure.error).toMatchObject({
      code: "WORKFLOW_STEP_INCOMPLETE",
      details: { maxOutputTokens: 8_192 },
    });
  });

  test("the pilot step cut at the cap fails with the same keys in its details", async () => {
    const result = await runStep(
      writer(pilotGatewayResponse("length"), { maxOutputTokens: 12_000 }),
    );
    expect(result.failed[0]?.failure.error).toMatchObject({
      code: "WORKFLOW_STEP_INCOMPLETE",
      details: {
        finishReason: "MAX_TOKENS",
        author: "writer",
        outputTokens: 4_339,
        thoughtsTokens: 7_661,
        maxOutputTokens: 12_000,
        reasoning: "provider-default",
      },
    });
  });
});

describe("stored step results", () => {
  const definition = defineWorkflow({
    id: "reasoning-store",
    version: "1",
    handler: async () => "unused",
  });
  const step: WorkflowStep = { id: "s1", agentName: "writer", input: "x" };
  /** A checkpoint whose stored step result carries `extra` as written. */
  const checkpoint = async (extra: Record<string, unknown>) => {
    const base = await createWorkflowCheckpoint({
      definition,
      executionId: "run-1",
      input: "go",
      now: 1,
    });
    const running = withWorkflowStepRunning(base, step, "sha256:in", 1, 2);
    const result = {
      status: "completed",
      id: step.id,
      agentName: step.agentName,
      output: "ok",
      attempts: 1,
      startedAt: 2,
      completedAt: 3,
    } satisfies WorkflowStepResult;
    const done = withWorkflowStepCompleted(running, result, 3);
    const record = done.steps[step.id] as { result?: object };
    record.result = { ...record.result, ...extra };
    return done;
  };
  const usage = {
    promptTokens: 1,
    completionTokens: 1,
    totalTokens: 2,
    cachedTokens: 0,
    toolCalls: 0,
    llmCalls: 1,
  };

  test("reasoningOutputTokens and outputSettings load; old results without them too", async () => {
    expect(isWorkflowCheckpointV1(await checkpoint({}))).toBe(true);
    for (const result of [
      { usage },
      { usage: { ...usage, reasoningOutputTokens: 7_661 } },
      {
        outputSettings: [
          {
            author: "writer",
            maxOutputTokens: 12_000,
            reasoning: "provider-default",
          },
          {
            author: "b",
            maxOutputTokens: "provider-default",
            reasoning: { thinkingLevel: "HIGH" },
          },
        ],
      },
    ]) {
      expect(isWorkflowCheckpointV1(await checkpoint(result))).toBe(true);
    }
  });

  test("a malformed reasoning count or output setting is rejected as corrupt", async () => {
    for (const result of [
      { usage: { ...usage, reasoningOutputTokens: -1 } },
      { usage: { ...usage, reasoningOutputTokens: "7" } },
      { outputSettings: {} },
      {
        outputSettings: [
          { author: "", maxOutputTokens: 1, reasoning: "provider-default" },
        ],
      },
      {
        outputSettings: [
          { author: "w", maxOutputTokens: -1, reasoning: "provider-default" },
        ],
      },
      {
        outputSettings: [{ author: "w", maxOutputTokens: 1, reasoning: "on" }],
      },
      {
        outputSettings: [
          {
            author: "w",
            maxOutputTokens: 1,
            reasoning: { thinkingBudget: "high" },
          },
        ],
      },
    ]) {
      expect(isWorkflowCheckpointV1(await checkpoint(result))).toBe(false);
    }
  });
});
