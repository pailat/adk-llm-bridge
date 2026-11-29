import type { BaseAgent, Event, InvocationContext } from "@google/adk";
import { isDelegatedSession } from "../../runtime/agent-invocation-gateway.js";
import { isWorkflowCheckpointV1 } from "../checkpoint/schema.js";
import {
  AdkSessionCheckpointStore,
  type WorkflowCheckpointStore,
} from "../checkpoint/store.js";
import { isWorkflowEvent } from "../events.js";
import { isWorkflowAgent } from "./workflow-agent-brand.js";

const ROUTED: unique symbol = Symbol.for("adk-llm-bridge.workflow-step-routed");
const COUNTED: unique symbol = Symbol.for(
  "adk-llm-bridge.workflow-runs-counted",
);
const STORE: unique symbol = Symbol.for(
  "adk-llm-bridge.workflow-checkpoint-store",
);

type RunMethod = (
  parentContext: InvocationContext,
) => AsyncGenerator<Event, void, void>;

/**
 * Number of workflow runs going on in each invocation. A step's run within
 * one of them comes from that workflow, even through a custom gateway that
 * runs the step on the Runner's own session, and is never rerouted.
 */
const runningWorkflows = new Map<string, number>();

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
 * Only a turn that answers a call the agent made, on the Runner's own session
 * and outside any workflow run, is rerouted, and only to a workflow above the
 * agent that emitted a `step_waiting` event for that call in the invocation
 * that made it and still stores that run's checkpoint. Of those, the
 * outermost one runs, across any non-workflow agents between nested
 * workflows. A call already answered is rerouted too: a long-running tool
 * records its own pending response to the call, and a repeated answer is the
 * workflow's to reject (`WORKFLOW_INPUT_MISMATCH`) while it keeps the run's
 * checkpoint. Once the checkpoint is gone (a store that drops finished runs),
 * the workflow would start a new run from the bare answer, so the agent runs
 * instead. Any other run of the agent runs the agent itself: its workflow
 * running it (on a gateway child session, or on the Runner's session while a
 * workflow runs in the invocation), a text turn on a Runner or an `AgentTool`
 * rooted at it, or an answer to a call it made on such a Runner. Live runs
 * (`runLive`) are not rerouted: their answers arrive through the live
 * request queue, not the turn's user content.
 *
 * The route is decided on the run's first iteration, when ADK's own
 * `runAsync` starts its work.
 *
 * Call it once the workflow is fully constructed: it patches the workflow's
 * and its sub-agents' `runAsync` in place.
 *
 * @param workflow - The workflow agent.
 * @param checkpointStore - The store the workflow keeps its checkpoints in;
 * the ADK session store when omitted, as in the workflow runtime.
 *
 * @internal
 */
export function routeStepResumesToWorkflow(
  workflow: BaseAgent,
  checkpointStore: WorkflowCheckpointStore = new AdkSessionCheckpointStore(),
): void {
  (workflow as unknown as Record<symbol, unknown>)[STORE] = checkpointStore;
  countRuns(workflow);
  const pending = [...workflow.subAgents];
  for (let agent = pending.pop(); agent; agent = pending.pop()) {
    pending.push(...agent.subAgents);
    const marked = agent as unknown as Record<symbol, unknown>;
    if (marked[ROUTED]) continue;
    marked[ROUTED] = true;
    agent.runAsync = routed(agent, agent.runAsync);
  }
}

/** Counts every run of `workflow` in {@link runningWorkflows}. */
function countRuns(workflow: BaseAgent): void {
  const marked = workflow as unknown as Record<symbol, unknown>;
  if (marked[COUNTED]) return;
  marked[COUNTED] = true;
  const original: RunMethod = workflow.runAsync;
  workflow.runAsync = async function* (parentContext) {
    const { invocationId } = parentContext;
    runningWorkflows.set(
      invocationId,
      (runningWorkflows.get(invocationId) ?? 0) + 1,
    );
    try {
      yield* original.call(workflow, parentContext);
    } finally {
      const left = (runningWorkflows.get(invocationId) ?? 1) - 1;
      if (left > 0) runningWorkflows.set(invocationId, left);
      else runningWorkflows.delete(invocationId);
    }
  };
}

function routed(agent: BaseAgent, original: RunMethod): RunMethod {
  return async function* (parentContext) {
    const owner = await routedOwner(agent, parentContext);
    yield* owner
      ? owner.runAsync(parentContext)
      : original.call(agent, parentContext);
  };
}

async function routedOwner(
  agent: BaseAgent,
  context: InvocationContext,
): Promise<BaseAgent | undefined> {
  if (
    context.agent !== agent ||
    isDelegatedSession(context.session) ||
    runningWorkflows.has(context.invocationId)
  ) {
    return undefined;
  }
  const calls = callsAnswered(agent, context);
  if (calls.size === 0) return undefined;
  const events = context.session.events;
  let owner: BaseAgent | undefined;
  for (let parent = agent.parentAgent; parent; parent = parent.parentAgent) {
    if (!isWorkflowAgent(parent)) continue;
    for (const event of events) {
      const waiting = event.customMetadata?.workflowEvent;
      if (
        event.author === parent.name &&
        isWorkflowEvent(waiting) &&
        waiting.type === "step_waiting" &&
        waiting.functionCallIds.some(
          (id) => calls.get(id) === event.invocationId,
        ) &&
        (await holdsCheckpoint(
          parent,
          context,
          waiting.workflowId,
          waiting.executionId,
        ))
      ) {
        owner = parent;
        break;
      }
    }
  }
  return owner;
}

/** Whether `workflow`'s checkpoint store still holds the run `executionId`. */
async function holdsCheckpoint(
  workflow: BaseAgent,
  context: InvocationContext,
  workflowId: string,
  executionId: string,
): Promise<boolean> {
  const store = (workflow as unknown as Record<symbol, unknown>)[STORE] as
    | WorkflowCheckpointStore
    | undefined;
  if (!store) return true;
  const saved = await store.load({ context, workflowId, executionId });
  return isWorkflowCheckpointV1(saved) && saved.executionId === executionId;
}

/**
 * Calls `agent` made that the turn answers, by id, each with the latest
 * invocation that made it.
 *
 * An earlier response to the same call does not drop it: a long-running
 * tool's pending response shares the call's id, and a repeated answer must
 * still reach the workflow, which rejects it once its run has moved on. Only
 * the latest call with an id counts, so an id the agent reuses on its own
 * Runner after a workflow waited on it answers the agent's own call. A
 * workflow that still waits on that id is then stranded in that session: no
 * answer to the id reaches it through this agent, so give each call a unique
 * id.
 */
function callsAnswered(
  agent: BaseAgent,
  context: InvocationContext,
): Map<string, string> {
  const answered = new Set<string>();
  for (const part of context.userContent?.parts ?? []) {
    const id = part.functionResponse?.id;
    if (id) answered.add(id);
  }
  const calls = new Map<string, string>();
  if (answered.size === 0) return calls;
  for (const event of context.session.events) {
    if (event.author !== agent.name) continue;
    for (const part of event.content?.parts ?? []) {
      const callId = part.functionCall?.id;
      if (!callId || !answered.has(callId)) continue;
      calls.set(callId, event.invocationId);
    }
  }
  return calls;
}
