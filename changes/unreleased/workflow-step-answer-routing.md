### Fixed

- **A workflow step's answer resumes the workflow, whatever agent ADK picks**:
  ADK's Runner sends a user's `functionResponse` to the agent that made the
  call, looked up anywhere in the agent tree. `@google/adk` 2.5.0 does that in
  a resumable app, and the adk-js main branch (the next release) does it in
  every app. For a call made inside a `WorkflowAgent` or `ScriptWorkflowAgent`
  step, that agent is the step's agent or one of its sub-agents (for example
  the asking agent of a `SequentialAgent` step), so the answer ran that agent
  on its own and the waiting workflow never resumed: the turn yielded no
  workflow events. Now, when the Runner hands an agent below a workflow a turn
  that answers a call that agent made in a workflow's run, the outermost
  workflow above it that waited on that call in that run and still stores
  that run's checkpoint (the Runner's root, when it is a nested workflow) runs
  instead and resumes the waiting step with the answer, also for a
  long-running tool that already recorded a pending response. A repeated
  answer goes to that workflow too, which rejects it with
  `WORKFLOW_INPUT_MISMATCH` once its run has moved on; once its checkpoint
  store no longer holds the run, the answer runs the agent as before, so the
  workflow never starts a new run from it. Any other run of such an agent is
  not affected: its workflow running it (also through a custom `gateway` that
  runs it on the Runner's session), a text turn on a `Runner` rooted at it, an
  `AgentTool` that wraps it, or an answer to a call it made on its own
  `Runner`, even in a session a workflow ran in and with a call id that
  workflow waited on (that workflow then gets no answer to the id through the
  agent, so give each call a unique id). Live runs (`runLive`) are not
  covered: their answers arrive through the live request queue.
