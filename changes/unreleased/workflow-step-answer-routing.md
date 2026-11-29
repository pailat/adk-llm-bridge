### Fixed

- **A workflow step's answer resumes the workflow, whatever agent ADK picks**:
  ADK's Runner sends a user's `functionResponse` to the agent that made the
  call, looked up anywhere in the agent tree. `@google/adk` 2.5.0 does that in
  a resumable app, and the adk-js main branch (the next release) does it in
  every app. For a call made inside a `WorkflowAgent` or `ScriptWorkflowAgent`
  step, that agent is the step's agent or one of its sub-agents (for example
  the asking agent of a `SequentialAgent` step), so the answer ran that agent
  on its own and the waiting workflow never resumed: the turn yielded no
  workflow events. Now, when the Runner hands a turn straight to any agent
  below a workflow, the outermost workflow above it runs instead, across any
  non-workflow agents between nested workflows, and resumes the waiting step
  with the answer. An agent that its workflow runs is not affected.
