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
  that answers a call that agent made, in a session the workflow ran in, the
  outermost workflow above it runs instead, across any non-workflow agents
  between nested workflows, and resumes the waiting step with the answer. Any
  other run of such an agent is not affected: its workflow running it, a text
  turn on a `Runner` rooted at it, an `AgentTool` that wraps it, or an answer
  in a session the workflow never ran in.
