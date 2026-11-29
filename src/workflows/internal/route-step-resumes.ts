import type { BaseAgent, Event, InvocationContext } from "@google/adk";
import { isDelegatedSession } from "../../runtime/agent-invocation-gateway.js";
import { isWorkflowAgent } from "./workflow-agent-brand.js";

const ROUTED: unique symbol = Symbol.for("adk-llm-bridge.workflow-step-routed");

type RunMethod = (
  parentContext: InvocationContext,
) => AsyncGenerator<Event, void, void>;

/**
 * Invocations in which a rerouted workflow is running. A step's run within
 * one of them comes from that workflow, even through a custom gateway that
 * runs the step on the Runner's own session, and is never rerouted again.
 */
const reroutedInvocations = new Set<string>();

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
 * its own to resume; the run waiting for the answer is the workflow's.
 *
 * Only a turn that answers a call the agent made, on the Runner's own session,
 * is rerouted, and only to a workflow above the agent that has events in the
 * invocation that made the call: the workflow that ran the step. Of those, the
 * outermost one runs, across any non-workflow agents between nested
 * workflows. Any other run of the agent runs the agent itself: its workflow
 * running it (on a gateway child session, or within the rerouted invocation),
 * a text turn on a Runner or an `AgentTool` rooted at it, or an answer to a
 * call it made on such a Runner. Live runs (`runLive`) are not rerouted: their
 * answers arrive through the live request queue, not the turn's user content.
 *
 * Call it once the workflow is fully constructed: it patches the sub-agents'
 * `runAsync` in place.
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
    agent.runAsync = routed(agent, agent.runAsync);
  }
}

function routed(agent: BaseAgent, original: RunMethod): RunMethod {
  return (parentContext) => {
    const owner = routedOwner(agent, parentContext);
    return owner
      ? runRerouted(owner, parentContext)
      : original.call(agent, parentContext);
  };
}

async function* runRerouted(
  owner: BaseAgent,
  context: InvocationContext,
): AsyncGenerator<Event, void, void> {
  const { invocationId } = context;
  reroutedInvocations.add(invocationId);
  try {
    yield* owner.runAsync(context);
  } finally {
    reroutedInvocations.delete(invocationId);
  }
}

function routedOwner(
  agent: BaseAgent,
  context: InvocationContext,
): BaseAgent | undefined {
  if (
    context.agent !== agent ||
    isDelegatedSession(context.session) ||
    reroutedInvocations.has(context.invocationId)
  ) {
    return undefined;
  }
  const callInvocations = invocationsOfAnsweredCalls(agent, context);
  if (callInvocations.size === 0) return undefined;
  const events = context.session.events;
  let owner: BaseAgent | undefined;
  for (let parent = agent.parentAgent; parent; parent = parent.parentAgent) {
    const candidate = parent;
    if (
      isWorkflowAgent(candidate) &&
      events.some(
        (event) =>
          event.author === candidate.name &&
          callInvocations.has(event.invocationId),
      )
    ) {
      owner = candidate;
    }
  }
  return owner;
}

/**
 * Invocations in which `agent` made a call the turn answers: the only turn the
 * Runner routes to an agent below its root.
 */
function invocationsOfAnsweredCalls(
  agent: BaseAgent,
  context: InvocationContext,
): Set<string> {
  const answered = new Set<string>();
  for (const part of context.userContent?.parts ?? []) {
    const id = part.functionResponse?.id;
    if (id) answered.add(id);
  }
  const invocations = new Set<string>();
  if (answered.size === 0) return invocations;
  for (const event of context.session.events) {
    if (
      event.author === agent.name &&
      event.content?.parts?.some((part) => {
        const id = part.functionCall?.id;
        return id !== undefined && answered.has(id);
      })
    ) {
      invocations.add(event.invocationId);
    }
  }
  return invocations;
}
