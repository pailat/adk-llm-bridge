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
  that answers a call that agent made in a workflow's run, and no earlier turn
  answered it, the outermost workflow above it that waited on that call in
  that run (the Runner's root, when it is a nested workflow) runs instead and
  resumes the waiting step with the answer. Any other run of such an agent is
  not affected: its workflow running it (also through a custom `gateway` that
  runs it on the Runner's session), a text turn on a `Runner` rooted at it, an
  `AgentTool` that wraps it, an answer to a call it made on its own `Runner`,
  even in a session a workflow ran in, or a repeated answer. Live runs
  (`runLive`) are not covered: their answers arrive through the live request
  queue.
