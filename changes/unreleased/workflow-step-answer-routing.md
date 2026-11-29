### Fixed

- **A workflow step's answer resumes the workflow, whatever agent ADK picks**:
  ADK's Runner sends a user's `functionResponse` to the agent that made the
  call. `@google/adk` 2.5.0 does that in a resumable app, and the adk-js main
  branch (the next release) does it in every app. For a call a
  `WorkflowAgent` or `ScriptWorkflowAgent` step made, that agent is the
  step's agent, so the answer ran the step agent on its own and the waiting
  workflow never resumed: the turn yielded no workflow events. Now, when the
  Runner hands a turn straight to a step agent, the outermost workflow that
  owns the step runs instead, and resumes the waiting step with the answer. A
  step that its workflow runs is not affected.
