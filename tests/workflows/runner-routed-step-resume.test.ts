import { describe, expect, test } from "bun:test";
import {
  BaseAgent,
  type BaseAgentConfig,
  createEvent,
  type Event,
  InMemorySessionService,
  type InvocationContext,
  REQUEST_INPUT_FUNCTION_CALL_NAME,
  Runner,
  SequentialAgent,
} from "@google/adk";
import type { Content } from "@google/genai";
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
              id: "ask-1",
              name: REQUEST_INPUT_FUNCTION_CALL_NAME,
              args: { message: "Name?" },
            },
          },
        ],
      },
      longRunningToolIds: ["ask-1"],
    });
  }

  protected async *runLiveImpl() {}
}

const workflowEventOf = (event: Event) =>
  event.customMetadata?.workflowEvent as WorkflowEvent | undefined;
const typesOf = (events: readonly Event[], workflow: string) =>
  events
    .filter((event) => event.author === workflow)
    .map((event) => workflowEventOf(event)?.type)
    .filter(Boolean);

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
  return { first: await turn(START), second: await turn(ANSWER) };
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
});
