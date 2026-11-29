### Added

- **`WorkflowStepUsage.reasoningOutputTokens`** and
  **`AgentInvocationUsage.reasoningOutputTokens`** sum the reasoning
  (thinking) tokens the providers report (`thoughtsTokenCount`: OpenAI-compatible
  `completion_tokens_details.reasoning_tokens`, Anthropic
  `output_tokens_details.thinking_tokens`, Gemini `thoughtsTokenCount`).
  `completionTokens` leaves them out on OpenAI-compatible providers and
  Gemini (and on Anthropic when the response reports `thinking_tokens`; see
  "Changed"), so a reasoning step looked cheaper than it was billed: an AI Gateway step that reported
  4,339 completion tokens was billed 12,000 output tokens, 7,661 of them
  reasoning. The billed output is now
  `completionTokens + (reasoningOutputTokens ?? 0)`. The field is absent when
  no call reported reasoning (an Anthropic response without `thinking_tokens`
  keeps its thinking inside `completionTokens`) and in results saved before
  it existed. Existing fields
  keep their meaning, and their TSDoc now says exactly what each counts.
- **`WorkflowStepResult.outputSettings`** and
  **`AgentInvocationResult.outputSettings`** record, for each `LlmAgent` that
  sent a model response (even one without usage), its configured
  `maxOutputTokens` and reasoning (`thinkingConfig`, or `"provider-default"`
  for either when unset), on successful steps too. With no agent cap and an
  Anthropic model instance (the agent's own, or the one a sub-agent without a
  `model` inherits from its parent), `maxOutputTokens` is the `max_tokens` that
  instance sends (its `maxTokens`, the global `maxTokens`, or 4,096); an
  Anthropic model name string still records `"provider-default"`. They are the configured
  values, not always the sent ones: Anthropic raises `max_tokens` above the
  thinking budget and sends a budget of at least 1,024, and a `thinkingConfig`
  without a budget sends effort `"medium"` on AI Gateway, OpenRouter and
  OpenAI or xAI reasoning models. `WORKFLOW_STEP_INCOMPLETE` details and
  `AgentInvocationIncomplete` gain the same `reasoning` key next to
  `maxOutputTokens`. New types `AgentInvocationOutputSettings`,
  `AgentInvocationReasoningSetting` and `AgentInvocationThinkingSettings`.
- **`AgentRunTokens.reasoning`** (`runExternalAgentOnce` usage): the
  reasoning tokens of the run's model calls, when any reported them apart.
- **`ExternalAgent`** spans set `gen_ai.provider.name` to the runtime's
  provider id. They keep `gen_ai.system`, which the OpenTelemetry GenAI
  conventions deprecate.

### Changed

- **Anthropic `usageMetadata`**: when the response reports
  `usage.output_tokens_details.thinking_tokens` (streaming and not), it is
  now `thoughtsTokenCount`, and `candidatesTokenCount` is
  `output_tokens - thinking_tokens` (at least 0), the visible output, as on
  the other providers. `totalTokenCount` stays prompt + `output_tokens`, and
  candidates plus thoughts is still `output_tokens`. Responses without
  `thinking_tokens` are unchanged (`candidatesTokenCount` is `output_tokens`).
  The README, TSDoc and telemetry doc said Anthropic reports no split; they
  now describe the field.
- **`totalTokens`** of step and invocation usage: for a response that reports
  no `totalTokenCount`, it was prompt + completion and is now prompt +
  completion + reasoning, matching what providers that report a total count.
  Responses with a `totalTokenCount` are unchanged.

### Fixed

- **`AgentRunTokens.output`** of `runExternalAgentOnce` now includes the
  reasoning tokens (`completionTokens + reasoningOutputTokens`), as its
  "tokens the model generated" says, so `total` is again `input + output`.
  It used to leave out the reasoning of OpenAI-compatible and Gemini calls,
  and with the Anthropic split above it would have dropped Anthropic
  thinking too.
- **`candidatesTokenCount`** on OpenAI-compatible responses whose
  `total_tokens` is prompt + completion + reasoning (xAI reports reasoning
  outside `completion_tokens`): the bridge subtracted the reasoning from
  `completion_tokens` anyway, so 9 completion and 240 reasoning tokens became
  0 candidates, and the billed output came out as 240 instead of 249. It now
  keeps `completion_tokens` whole for that shape. Usage where the total is
  prompt + completion (OpenAI) is unchanged.

### Docs

- The README section "Usage and cache tokens" said `candidatesTokenCount`
  includes the reasoning tokens on OpenAI-compatible providers. It does not
  (since 0.7.0 it is `completion_tokens - reasoning_tokens`): add
  `thoughtsTokenCount` to it for the billed output. A new section "Output cap
  and reasoning" explains that AI Gateway reasoning models reason by default,
  that `maxOutputTokens` caps reasoning plus visible output, and how to set
  both per step.
