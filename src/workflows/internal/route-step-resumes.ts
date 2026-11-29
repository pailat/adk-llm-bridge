import type { BaseAgent, Event, InvocationContext } from "@google/adk";
import { isDelegatedSession } from "../../runtime/agent-invocation-gateway.js";
import { isWorkflowAgent } from "./workflow-agent-brand.js";

const ROUTED: unique symbol = Symbol.for("adk-llm-bridge.workflow-step-routed");

type RunMethod = (
  parentContext: InvocationContext,
) => AsyncGenerator<Event, void, void>;

/**
 * Sends a turn the ADK Runner hands straight to a step agent of `workflow` to
 * the workflow instead.
 *
 * @remarks
 * The Runner routes a user's functionResponse to the agent that made the call
 * (`determineAgentForResumption`): in a resumable app from `@google/adk` 2.5.0,
 * and in every app from the release after it. For a call a workflow step made,
 * that agent is the step agent, which has no run of its own to resume; the run
 * waiting for the answer is the workflow's. A workflow runs its steps through a
 * gateway, on a child session, so a call on the Runner's own session with the
 * step as the context's agent can only come from that routing. Such a call
 * runs the outermost workflow of the chain of workflows that owns the step.
 *
 * @internal
 */
export function routeStepResumesToWorkflow(workflow: BaseAgent): void {
  for (const step of workflow.subAgents) {
    const marked = step as unknown as Record<symbol, unknown>;
    if (marked[ROUTED]) continue;
    marked[ROUTED] = true;
    step.runAsync = routed(step, step.runAsync, "runAsync");
    step.runLive = routed(step, step.runLive, "runLive");
  }
}

function routed(
  step: BaseAgent,
  original: RunMethod,
  method: "runAsync" | "runLive",
): RunMethod {
  return (parentContext) => {
    const owner = routedOwner(step, parentContext);
    return owner
      ? owner[method](parentContext)
      : original.call(step, parentContext);
  };
}

function routedOwner(
  step: BaseAgent,
  context: InvocationContext,
): BaseAgent | undefined {
  if (context.agent !== step || isDelegatedSession(context.session)) {
    return undefined;
  }
  let owner: BaseAgent | undefined;
  for (
    let parent = step.parentAgent;
    isWorkflowAgent(parent);
    parent = parent?.parentAgent
  ) {
    owner = parent;
  }
  return owner;
}
