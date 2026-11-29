import { describe, expect, test } from "bun:test";
import {
  AgentTool,
  BaseAgent,
  type BaseAgentConfig,
  createEvent,
  type Event,
  InMemorySessionService,
  InvocationContext,
  REQUEST_INPUT_FUNCTION_CALL_NAME,
  Runner,
  SequentialAgent,
  type ToolContext,
} from "@google/adk";
import type { Content } from "@google/genai";
import {
  AgentInvocationGateway,
  type AgentInvocationRequest,
  type AgentInvocationResult,
} from "../../src/runtime/agent-invocation-gateway.js";
import type { WorkflowCheckpointV1 } from "../../src/workflows/checkpoint/schema.js";
import type {
  LoadWorkflowCheckpointInput,
  SaveWorkflowCheckpointInput,
  WorkflowCheckpointStore,
} from "../../src/workflows/checkpoint/store.js";
import {
  defineScriptWorkflow,
  defineWorkflow,
} from "../../src/workflows/definition.js";
import type { WorkflowEvent } from "../../src/workflows/events.js";
import { QuickJSSyncGeneratorRuntime } from "../../src/workflows/sandbox/quickjs-generator-runtime.js";
import { ScriptWorkflowAgent } from "../../src/workflows/script-workflow-agent.js";
import { WorkflowAgent } from "../../src/workflows/workflow-agent.js";

/**
 * ADK routes a user's functionResponse to the agent that made the call: from
 * 2.5.0 when the app is resumable, and on @google/adk main for every app. The
 * agent that made a step's call is the step agent, but the run that waits for
 * the answer is the workflow's, so the turn must reach the workflow.
 */

/** Asks for input (`adk_request_input`) unless the turn answers it. */
class AskAgent extends BaseAgent {
  calls = 0;
  callId = "ask-1";

  constructor(config: Partial<BaseAgentConfig> = {}) {
    super({ name: "ask", ...config });
  }

  protected async *runAsyncImpl(context: InvocationContext) {
    this.calls += 1;
    const response = context.userContent?.parts?.find(
      (part) => part.functionResponse,
    )?.functionResponse;
    if (response) {
      yield createEvent({
        invocationId: context.invocationId,
        author: this.name,
        content: {
          role: "model",
          parts: [{ text: `got ${JSON.stringify(response.response)}` }],
        },
      });
      return;
    }
    yield createEvent({
      invocationId: context.invocationId,
      author: this.name,
      content: {
        role: "model",
        parts: [
          {
            functionCall: {
              id: this.callId,
              name: REQUEST_INPUT_FUNCTION_CALL_NAME,
              args: { message: "Name?" },
            },
          },
        ],
      },
      longRunningToolIds: [this.callId],
    });
  }

  protected async *runLiveImpl() {}
}

/** Replies with the text it was given. */
class EchoAgent extends BaseAgent {
  calls = 0;

  constructor() {
    super({ name: "echo" });
  }

  protected async *runAsyncImpl(context: InvocationContext) {
    this.calls += 1;
    yield createEvent({
      invocationId: context.invocationId,
      author: this.name,
      content: {
        role: "model",
        parts: [{ text: `echo ${context.userContent?.parts?.[0]?.text}` }],
      },
    });
  }

  protected async *runLiveImpl() {}
}

/** Runs `messages` as turns of `agent` on one session of a resumable Runner. */
async function turnsOf(agent: BaseAgent, messages: readonly Content[]) {
  const sessions = new InMemorySessionService();
  const runner = new Runner({
    appName: "acme",
    agent,
    sessionService: sessions,
    resumabilityConfig: { isResumable: true },
  });
  const session = await sessions.createSession({
    appName: "acme",
    userId: "user",
  });
  const events: Event[] = [];
  for (const message of messages) {
    for await (const event of runner.runAsync({
      userId: "user",
      sessionId: session.id,
      newMessage: message,
    })) {
      events.push(event);
    }
  }
  return events;
}

const workflowEventOf = (event: Event) =>
  event.customMetadata?.workflowEvent as WorkflowEvent | undefined;
const typesOf = (events: readonly Event[], workflow: string) =>
  events
    .filter((event) => event.author === workflow)
    .map((event) => workflowEventOf(event)?.type)
    .filter(Boolean);

/** The answer to the call `callId`. */
const answerTo = (callId: string): Content => ({
  role: "user",
  parts: [
    {
      functionResponse: {
        id: callId,
        name: REQUEST_INPUT_FUNCTION_CALL_NAME,
        response: { name: "Acme" },
      },
    },
  ],
});

const START: Content = { role: "user", parts: [{ text: "start" }] };
const ANSWER: Content = {
  role: "user",
  parts: [
    {
      functionResponse: {
        id: "ask-1",
        name: REQUEST_INPUT_FUNCTION_CALL_NAME,
        response: { name: "Acme" },
      },
    },
  ],
};

/** Two turns of `agent` through a resumable Runner. */
async function resumableTurns(agent: BaseAgent) {
  const turn = await sessionTurns(agent, { resumable: true });
  return { first: await turn(START), second: await turn(ANSWER) };
}

/** A function that runs one turn of `agent` on one session of a Runner. */
async function sessionTurns(
  agent: BaseAgent,
  { resumable }: { resumable: boolean },
) {
  const sessions = new InMemorySessionService();
  const runner = new Runner({
    appName: "acme",
    agent,
    sessionService: sessions,
    ...(resumable ? { resumabilityConfig: { isResumable: true } } : {}),
  });
  const session = await sessions.createSession({
    appName: "acme",
    userId: "user",
  });
  const turn = async (message: Content) => {
    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: "user",
      sessionId: session.id,
      newMessage: message,
    })) {
      events.push(event);
    }
    return events;
  };
  return turn;
}

const askDefinition = defineWorkflow({
  id: "ask-flow",
  version: "1",
  handler: async (ctx) => {
    const result = await ctx.run({
      id: "ask",
      agentName: "ask",
      input: ctx.inputText,
    });
    return `done(${result.output})`;
  },
});

describe("a functionResponse the Runner routes to a step agent", () => {
  test("resumes the WorkflowAgent that owns the step", async () => {
    const ask = new AskAgent();
    const workflow = new WorkflowAgent({
      name: "flow",
      subAgents: [ask],
      definition: askDefinition,
    });

    const { first, second } = await resumableTurns(workflow);

    expect(typesOf(first, "flow").at(-1)).toBe("workflow_waiting");
    expect(typesOf(second, "flow")).toContain("workflow_completed");
    expect(String(second.findLast((e) => e.output !== undefined)?.output)).toBe(
      'done(got {"name":"Acme"})',
    );
    expect(ask.calls).toBe(2);
  });

  test("resumes the ScriptWorkflowAgent that owns the step", async () => {
    const ask = new AskAgent();
    const workflow = new ScriptWorkflowAgent({
      name: "script_flow",
      definition: defineScriptWorkflow({
        id: "ask-script",
        version: "1",
        source:
          'const r = yield ctx.run({ id: "ask", agentName: "ask", input: "go" }); return "done(" + r.output + ")";',
      }),
      subAgents: [ask],
      runtime: new QuickJSSyncGeneratorRuntime(),
    });

    const { first, second } = await resumableTurns(workflow);

    expect(typesOf(first, "script_flow").at(-1)).toBe("workflow_waiting");
    expect(typesOf(second, "script_flow")).toContain("workflow_completed");
    expect(ask.calls).toBe(2);
  });

  test("resumes the outermost workflow when the step is in a nested workflow", async () => {
    const ask = new AskAgent();
    const inner = new WorkflowAgent({
      name: "inner",
      subAgents: [ask],
      definition: askDefinition,
    });
    const outer = new WorkflowAgent({
      name: "outer",
      subAgents: [inner],
      definition: defineWorkflow({
        id: "outer-flow",
        version: "1",
        handler: async (ctx) => {
          const result = await ctx.run({
            id: "inner",
            agentName: "inner",
            input: ctx.inputText,
          });
          return `outer(${result.output})`;
        },
      }),
    });

    const { first, second } = await resumableTurns(outer);

    expect(typesOf(first, "outer").at(-1)).toBe("workflow_waiting");
    expect(typesOf(second, "outer")).toContain("workflow_completed");
    expect(String(second.findLast((e) => e.output !== undefined)?.output)).toBe(
      'outer(done(got {"name":"Acme"}))',
    );
    expect(ask.calls).toBe(2);
  });

  test("resumes the workflow when the call comes from inside a composite step", async () => {
    const ask = new AskAgent();
    const pipeline = new SequentialAgent({
      name: "pipeline",
      subAgents: [ask],
    });
    const workflow = new WorkflowAgent({
      name: "flow",
      subAgents: [pipeline],
      definition: defineWorkflow({
        id: "pipeline-flow",
        version: "1",
        handler: async (ctx) => {
          const result = await ctx.run({
            id: "pipeline",
            agentName: "pipeline",
            input: ctx.inputText,
          });
          return `done(${result.output})`;
        },
      }),
    });

    const { first, second } = await resumableTurns(workflow);

    expect(typesOf(first, "flow").at(-1)).toBe("workflow_waiting");
    expect(typesOf(second, "flow")).toContain("workflow_completed");
    expect(ask.calls).toBe(2);
  });

  test("resumes the outermost workflow across a non-workflow agent between workflows", async () => {
    const ask = new AskAgent();
    const inner = new WorkflowAgent({
      name: "inner",
      subAgents: [ask],
      definition: askDefinition,
    });
    const wrap = new SequentialAgent({ name: "wrap", subAgents: [inner] });
    const outer = new WorkflowAgent({
      name: "outer",
      subAgents: [wrap],
      definition: defineWorkflow({
        id: "outer-wrap-flow",
        version: "1",
        handler: async (ctx) => {
          const result = await ctx.run({
            id: "wrap",
            agentName: "wrap",
            input: ctx.inputText,
          });
          return `outer(${result.output})`;
        },
      }),
    });

    const { first, second } = await resumableTurns(outer);

    expect(typesOf(first, "outer").at(-1)).toBe("workflow_waiting");
    expect(typesOf(second, "outer")).toContain("workflow_completed");
    expect(ask.calls).toBe(2);
  });

  test("a text turn on a step agent's own Runner runs only that agent", async () => {
    const ask = new AskAgent();
    new WorkflowAgent({
      name: "flow",
      subAgents: [ask],
      definition: askDefinition,
    });

    const events = await turnsOf(ask, [START]);

    expect(ask.calls).toBe(1);
    expect(typesOf(events, "flow")).toEqual([]);
    expect(events.at(-1)?.author).toBe("ask");
  });

  test("a step agent answering its own call on its own Runner runs only that agent", async () => {
    const ask = new AskAgent();
    new WorkflowAgent({
      name: "flow",
      subAgents: [ask],
      definition: askDefinition,
    });

    const events = await turnsOf(ask, [START, ANSWER]);

    expect(ask.calls).toBe(2);
    expect(typesOf(events, "flow")).toEqual([]);
    expect(events.at(-1)?.content?.parts?.[0]?.text).toBe(
      'got {"name":"Acme"}',
    );
  });

  test("an AgentTool on a step agent runs only that agent", async () => {
    const echo = new EchoAgent();
    new WorkflowAgent({
      name: "flow",
      subAgents: [echo],
      definition: askDefinition,
    });
    const tool = new AgentTool({ agent: echo });
    const sessions = new InMemorySessionService();
    const state = new Map<string, unknown>();
    const toolContext = {
      invocationContext: {
        sessionService: sessions,
        userId: "user",
        session: { id: "acme-parent" },
      },
      state: {
        toRecord: () => Object.fromEntries(state),
        update: (delta: Record<string, unknown>) => {
          for (const [key, value] of Object.entries(delta)) {
            state.set(key, value);
          }
        },
      },
    } as unknown as ToolContext;

    const result = await tool.runAsync({
      args: { request: "hello" },
      toolContext,
    });

    expect(result).toBe("echo hello");
    expect(echo.calls).toBe(1);
  });

  test("a step agent run by its workflow is not routed again", async () => {
    const ask = new AskAgent();
    const workflow = new WorkflowAgent({
      name: "flow",
      subAgents: [ask],
      definition: askDefinition,
    });
    const sessions = new InMemorySessionService();
    const runner = new Runner({
      appName: "acme",
      agent: workflow,
      sessionService: sessions,
    });
    const session = await sessions.createSession({
      appName: "acme",
      userId: "user",
    });
    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: "user",
      sessionId: session.id,
      newMessage: START,
    })) {
      events.push(event);
    }

    expect(ask.calls).toBe(1);
    expect(
      typesOf(events, "flow").filter((t) => t === "workflow_started"),
    ).toHaveLength(1);
  });

  test("resumes a nested workflow that is the Runner's root", async () => {
    const ask = new AskAgent();
    const inner = new WorkflowAgent({
      name: "inner",
      subAgents: [ask],
      definition: askDefinition,
    });
    new WorkflowAgent({
      name: "outer",
      subAgents: [inner],
      definition: defineWorkflow({
        id: "outer-flow",
        version: "1",
        handler: async (ctx) =>
          (await ctx.run({ id: "inner", agentName: "inner", input: "go" }))
            .output,
      }),
    });

    const { first, second } = await resumableTurns(inner);

    expect(typesOf(first, "inner").at(-1)).toBe("workflow_waiting");
    expect(typesOf(second, "inner")).toContain("workflow_completed");
    expect(typesOf(second, "outer")).toEqual([]);
    expect(ask.calls).toBe(2);
  });

  test.each([
    ["a new call id", "ask-2"],
    ["the call id the workflow waited on", "ask-1"],
  ])(
    "an answer on a step agent's own Runner, in a session its workflow ran in, runs only that agent (%s)",
    async (_, callId) => {
      const ask = new AskAgent();
      const workflow = new WorkflowAgent({
        name: "flow",
        subAgents: [ask],
        definition: askDefinition,
      });
      const sessions = new InMemorySessionService();
      const runnerOf = (agent: BaseAgent) =>
        new Runner({
          appName: "acme",
          agent,
          sessionService: sessions,
          resumabilityConfig: { isResumable: true },
        });
      const session = await sessions.createSession({
        appName: "acme",
        userId: "user",
      });
      const turn = async (runner: Runner, message: Content) => {
        const events: Event[] = [];
        for await (const event of runner.runAsync({
          userId: "user",
          sessionId: session.id,
          newMessage: message,
        })) {
          events.push(event);
        }
        return events;
      };

      await turn(runnerOf(workflow), START);
      ask.callId = callId;
      const direct = runnerOf(ask);
      await turn(direct, START);
      const answered = await turn(direct, answerTo(callId));

      expect(typesOf(answered, "flow")).toEqual([]);
      expect(answered.at(-1)?.content?.parts?.[0]?.text).toBe(
        'got {"name":"Acme"}',
      );
      expect(ask.calls).toBe(3);
    },
  );

  test.each([
    ["resumable", true],
    ["non-resumable", false],
  ])(
    "a custom gateway that runs the step on the Runner's session does not loop (%s)",
    async (_, resumable) => {
      let gatewayRuns = 0;
      const ask = new AskAgent();
      /** Runs each step on the parent session first, as instrumentation might. */
      class SameSessionGateway extends AgentInvocationGateway {
        override async run(
          request: AgentInvocationRequest,
        ): Promise<AgentInvocationResult> {
          gatewayRuns += 1;
          if (gatewayRuns > 5) throw new Error("gateway recursion");
          const context = new InvocationContext({
            ...request.parentContext,
            agent: ask,
            userContent: request.input,
          });
          for await (const event of ask.runAsync(context)) {
            expect(event.author).toBe("ask");
          }
          return super.run(request);
        }
      }
      const workflow = new WorkflowAgent({
        name: "flow",
        subAgents: [ask],
        definition: askDefinition,
        gateway: new SameSessionGateway({
          resolveAgent: (name) => (name === "ask" ? ask : undefined),
        }),
      });

      const turn = await sessionTurns(workflow, { resumable });
      const first = await turn(START);
      const second = await turn(ANSWER);

      expect(typesOf(first, "flow").at(-1)).toBe("workflow_waiting");
      expect(
        typesOf(second, "flow").filter((t) => t === "workflow_completed"),
      ).toHaveLength(1);
      expect(gatewayRuns).toBe(2);
    },
  );

  test("a repeated answer to a call the workflow already resumed with is the workflow's to reject", async () => {
    const ask = new AskAgent();
    const workflow = new WorkflowAgent({
      name: "flow",
      subAgents: [ask],
      definition: askDefinition,
    });
    const turn = await sessionTurns(workflow, { resumable: true });
    await turn(START);
    const second = await turn(ANSWER);

    const retried = turn(ANSWER);

    expect(typesOf(second, "flow")).toContain("workflow_completed");
    // While the workflow keeps the run's checkpoint, the stale answer never
    // reaches the agent.
    await expect(retried).rejects.toMatchObject({
      code: "WORKFLOW_INPUT_MISMATCH",
    });
    expect(ask.calls).toBe(2);
  });

  test("a repeated answer after the workflow's checkpoint is gone runs the agent, not a fresh workflow run", async () => {
    /** Keeps a checkpoint only while its run is unfinished, as a TTL might. */
    class ForgetfulStore implements WorkflowCheckpointStore {
      readonly #saved = new Map<string, WorkflowCheckpointV1>();

      async load(input: LoadWorkflowCheckpointInput) {
        return this.#saved.get(input.executionId);
      }

      async save(input: SaveWorkflowCheckpointInput) {
        const { checkpoint } = input;
        if (checkpoint.status === "running") {
          this.#saved.set(checkpoint.executionId, checkpoint);
        } else {
          this.#saved.delete(checkpoint.executionId);
        }
        return { checkpointKey: checkpoint.executionId, stateDelta: {} };
      }
    }
    const ask = new AskAgent();
    let handlerRuns = 0;
    const workflow = new WorkflowAgent({
      name: "flow",
      subAgents: [ask],
      checkpointStore: new ForgetfulStore(),
      definition: defineWorkflow({
        id: "ask-flow",
        version: "1",
        handler: async (ctx) => {
          handlerRuns += 1;
          const result = await ctx.run({
            id: "ask",
            agentName: "ask",
            input: ctx.inputText,
          });
          return `done(${result.output})`;
        },
      }),
    });
    const turn = await sessionTurns(workflow, { resumable: true });
    await turn(START);
    const second = await turn(ANSWER);
    const runsAfterAnswer = handlerRuns;

    const retried = await turn(ANSWER);

    expect(typesOf(second, "flow")).toContain("workflow_completed");
    expect(typesOf(retried, "flow")).toEqual([]);
    expect(handlerRuns).toBe(runsAfterAnswer);
  });

  test("the routing decision waits for the first iteration", async () => {
    const ask = new AskAgent();
    new WorkflowAgent({
      name: "flow",
      subAgents: [ask],
      definition: askDefinition,
    });
    const context = {
      agent: ask,
      invocationId: "e-acme",
      userContent: ANSWER,
    } as unknown as InvocationContext;

    const run = ask.runAsync(context);

    await expect(run.next()).rejects.toThrow();
  });
});

describe("a workflow constructor that throws", () => {
  test("leaves its sub-agents unrouted", () => {
    const ask = new AskAgent();
    const runAsync = ask.runAsync;

    expect(
      () =>
        new ScriptWorkflowAgent({
          name: "script_flow",
          definition: defineScriptWorkflow({
            id: "ask-script",
            version: "1",
            source: 'return "done";',
          }),
          subAgents: [ask],
          runtime: new QuickJSSyncGeneratorRuntime(),
          createAgentFactory: () => {
            throw new Error("never called");
          },
          gateway: new AgentInvocationGateway({ resolveAgent: () => ask }),
        }),
    ).toThrow("custom gateway");
    expect(ask.runAsync).toBe(runAsync);
  });
});
