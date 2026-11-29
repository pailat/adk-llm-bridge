import type { BaseAgent, Event, InvocationContext } from "@google/adk";
import { isDelegatedSession } from "../../runtime/agent-invocation-gateway.js";
import { isWorkflowAgent } from "./workflow-agent-brand.js";

const ROUTED: unique symbol = Symbol.for("adk-llm-bridge.workflow-step-routed");

type RunMethod = (
  parentContext: InvocationContext,
) => AsyncGenerator<Event, void, void>;

/**
 * Sends a turn the ADK Runner hands straight to an agent below `workflow` to
 * the workflow instead.
 *
 * @remarks
 * The Runner routes a user's functionResponse to the agent that made the call
 * (`determineAgentForResumption`, which looks the event's author up anywhere
 * in the agent tree): in a resumable app from `@google/adk` 2.5.0, and in
 * every app from the release after it. For a call made inside a workflow step,
 * that agent is the step agent or one of its descendants, which has no run of
 * its own to resume; the run waiting for the answer is the workflow's. A
 * workflow runs its steps through a gateway, on a child session, so a call on
 * the Runner's own session with such an agent as the context's agent can only
 * come from that routing. Such a call runs the outermost workflow above the
 * agent, across any non-workflow agents between them.
 *
 * @internal
 */
export function routeStepResumesToWorkflow(workflow: BaseAgent): void {
  const pending = [...workflow.subAgents];
  for (let agent = pending.pop(); agent; agent = pending.pop()) {
    pending.push(...agent.subAgents);
    const marked = agent as unknown as Record<symbol, unknown>;
    if (marked[ROUTED]) continue;
    marked[ROUTED] = true;
    agent.runAsync = routed(agent, agent.runAsync, "runAsync");
    agent.runLive = routed(agent, agent.runLive, "runLive");
  }
}

function routed(
  agent: BaseAgent,
  original: RunMethod,
  method: "runAsync" | "runLive",
): RunMethod {
  return (parentContext) => {
    const owner = routedOwner(agent, parentContext);
    return owner
      ? owner[method](parentContext)
      : original.call(agent, parentContext);
  };
}

function routedOwner(
  agent: BaseAgent,
  context: InvocationContext,
): BaseAgent | undefined {
  if (context.agent !== agent || isDelegatedSession(context.session)) {
    return undefined;
  }
  let owner: BaseAgent | undefined;
  for (let parent = agent.parentAgent; parent; parent = parent.parentAgent) {
    if (isWorkflowAgent(parent)) owner = parent;
  }
  return owner;
}
