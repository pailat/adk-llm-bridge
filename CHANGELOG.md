# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres
to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Build and test with `@google/adk` 2.7.0. The peer range is unchanged (`>=2.5.0 <3`). Release notes: [2.6.0](https://github.com/google/adk-js/releases/tag/adk-v2.6.0) (2026-12-10) and [2.7.0](https://github.com/google/adk-js/releases/tag/adk-v2.7.0) (2026-12-18).
- ADK 2.7.0 moves `@opentelemetry/api` to peers and adds `@opentelemetry/api-logs` (`>=0.200.0 <1.0.0`) as a required peer (ADK #1676). Install it next to `@opentelemetry/api`; the README install line and peers list name it.
- Session changes in ADK that affect the bridge: 2.6.0 reserves the `__adk_internal_*` session state namespace (#1445), `listSessions` returns state (#1353) and artifact requests take an optional `sessionId` (#1539); 2.7.0 throws `AlreadyExistsError` on a duplicate `createSession` and fixes `appendEvent` (#1608), and adds `SqliteSessionService` (#1653).
- Tests: the ADK-session workflow checkpoint store is covered on the in-memory and the SQLite `DatabaseSessionService` when `createSession` throws `AlreadyExistsError` because another writer created the session first, and when it reads a session written by an earlier store.

## [0.7.7] - 2026-12-06

### Added

- Accept `mcpServers` and `requiredMcpServers` on `CodexCliDriver` and `CodexSdkDriver`, with the same server shapes, construction checks and secret rules as `ClaudeAgentSdkDriver` (`selectMcpServers` feeds them too; neutral type aliases `McpServer`, `McpHttpServer` and `McpStdioServer` are exported). Each server becomes Codex config overrides (`mcp_servers.<name>.url`, `.command`, `.args`, `.env`, `.enabled_tools`, `.tool_timeout_sec`, `.required`). A secret never reaches argv or config: it is read when the run starts and set only in the Codex process environment (`bearer_token_env_var` for an `Authorization` secret with prefix `"Bearer "`, `env_http_headers` for other secret headers, `env_vars` for stdio secrets), is excluded from the agent's shell through `shell_environment_policy.exclude`, and is scrubbed from events. Declared servers are not turned off by the network policy; an off-loopback server needs `allowNetwork: true`, and `type: "sse"` is refused because Codex has no SSE transport. With `mcpServers` set, `shell_environment_policy` is a config key the CLI's `args` cannot set and the SDK driver's raw `config` cannot contain. Each declared server gets `default_tools_approval_mode="approve"`, because `codex exec` cancels every MCP call it would have to approve. A host-config server with a declared name is refused whatever the network policy, and a failed listing refuses the run while servers are declared.
- Report MCP tool calls per server in `customMetadata.externalAgentRun.mcpToolCalls` (`calls`, `errors` and calls per tool) for the Claude Agent SDK and Codex drivers. The Codex CLI driver's `maxToolEvents` cap does not reduce the counts. The Codex CLI driver now sets `metadata.mcp` on `mcp_tool_call` events.
- Return images from tool results as `artifact` events (`ExternalAgentArtifactEvent`): PNG, JPEG, WebP and GIF, up to 8 MiB each and 32 per run. The `tool_result` keeps a small `{ type: "image", artifact: <sha256>, ... }` reference instead of the base64, and `externalAgentRun.artifacts` counts them. `ExternalAgent` surfaces each one as an ADK event with `customMetadata.externalAgentArtifact` and no history bytes: with an artifact service the image is saved as `external-agent/<sha256>.<ext>` and the event carries only `actions.artifactDelta`; without one the `inlineData` rides a `partial: true` event, which is neither final nor persisted. The Codex scrubber leaves an artifact's `data` alone, an MCP result with `is_error`/`isError` counts as an error, and a very long `data` string is checked before it is copied.
- Report images left out by the size or count cap in `externalAgentRun.artifacts.omitted`, so a host can mark the evidence incomplete.

### Fixed

- Keep Claude's provider-reported cost per model in `customMetadata.externalAgentRun.costByModelUsd`, including single-model runs. The report's scope applies to both the total and the model breakdown.
- Report `usage.byModel` for every Claude run, single-model runs included, and the matching `by_model` telemetry attribute.
- Let a headless `ClaudeAgentSdkDriver` run (no `requestPermission`) call the tools of its declared MCP servers: they were denied with `CLAUDE_PERMISSION_DENIED`. The driver now adds `mcp__<server>__<tool>` (or `mcp__<server>` without a `tools` list) to `allowedTools`; under `read-only` or `ask` (or no policy), only listed tools of `readOnly` servers. This affects the existing Claude SDK MCP lane: the declaration is the approval in headless runs. Undeclared servers stay denied.
- End a Codex CLI run with `CODEX_TOOL_HOST_FAILURE` as soon as Codex reports a code-mode host session opening failure or a missing code-mode host executable. Stop the subprocess and preserve any usage already reported.
- End a silent Codex startup with `CODEX_CLI_STARTUP_TIMEOUT`. The startup deadline defaults to 30 seconds and can be set through `startupTimeoutMs`. This changes behavior: a launch that used to stay quiet for longer than 30 seconds before its first JSONL event now fails, so raise the option for slow cold starts. After a failure, stdout gets the kill grace plus one second to flush buffered usage, and is then abandoned so a stream held open cannot hang the run.

## [0.7.6] - 2026-12-06

### Fixed

- Retry a blocked Windows checkpoint-lock rename within the configured lock wait budget and keep the filesystem error if that budget expires.

### Security

- Update the locked `cross-spawn` and `minimatch` dependencies to patched
  versions. [cross-spawn advisory](https://github.com/advisories/GHSA-w3gc-668g-rf8f)
  and [minimatch advisory](https://github.com/advisories/GHSA-3924-r96c-gp9w).

## [0.7.5] - 2026-12-03

### Added

- Both Claude drivers accept `includeAmbientBackgroundTasks: true` to fail
  when a turn ends with a runtime-reported Monitor watcher or other ambient
  background task alive.
- Codex CLI tool events include short arguments, reported status and exit code,
  observed duration, and infrastructure versus command failure classification.
  `maxToolEvents` caps reported calls while retaining their matching results.
  Standalone tool-host timeout errors use `CODEX_TOOL_HOST_FAILURE`.
- [Headless flow driver guide](docs/codex-cli-flow.md), including keyless machine
  login and the boundary between runtime tasks and detached shell processes.

### Changed

- Codex runs without `allowNetwork: true` disable plugins and apps on all
  listings and execution, and verify that configured MCP servers are disabled
  before execution. Custom MCP listers must honor `configOverrides` and
  `enabledOnly`. An enabled server after verification refuses execution.
- `CodexCliDriver` forwards ambient `CODEX_HOME`, so a custom machine login
  and configuration directory is honored consistently.
- Claude drivers also track `task_started` and terminal `task_notification`
  events; a turn ending with such work alive fails with
  `EXTERNAL_AGENT_BACKGROUND_TASK_PENDING`.

### Fixed

- Plugin-provided Codex MCP servers no longer receive incomplete transport
  overrides that prevent Codex 0.173 from starting.

## [0.7.4] - 2026-11-29

### Added

- **`scanForLeaks({ secrets, sources, baseline })`** (experimental) in
  `adk-llm-bridge/agents/results` scans a run's outputs, transcripts and
  changed files, after an agent step and before its gate, for the exact
  values of its secrets: as is, JSON-escaped (as `JSON.stringify` writes
  it, or with `\uXXXX` for non-ASCII and `\/` for `/`) and percent-encoded
  (as `encodeURIComponent` or a form body with `+` writes it, upper- or
  lowercase hex). One Aho-Corasick pass over the UTF-8 bytes, so the time
  is linear in the input whatever the secrets; sources may be streamed as
  synchronous chunks, per-source and total byte limits bound it, the
  secrets' search forms are bounded at 4 MiB together, and at most
  `maxFindings` hits are kept per source, so memory is bounded too.
  Findings are typed (`LEAK_SCAN_FINDING_CODES`) and hold paths, secret
  names, lines and counts, never a value: source paths are scanned too, a
  value in one is a `LEAK_SECRET_IN_PATH` finding, and findings report the
  path with each value replaced by `[NAME]`. A new hit, or a source not
  read to its end, fails closed (`ok: false`) unless `failClosed: false`;
  a baseline hit is `LEAK_SECRET_KNOWN` and does not gate. See
  [post-run leak scan](docs/agent-result-schemas.md#post-run-leak-scan).
- **Host-command contracts and run pins** (experimental) in
  `adk-llm-bridge/workflows/node`: `validateHostCommand` checks a contract
  (an argv template with typed `{param}` slots, a symbolic cwd and env
  names only; no shell string, no free string param, no regex),
  `pinHostCommands` records per run each command's id, version, contract
  digest (`hostCommandDigest`) and its required program version and
  digest (`hostProgramDigest`, size-bounded), `checkHostCommandPins`
  refuses a command that changed or was removed (a host may call it at
  claim), and `resolveHostCommand`, the call the host makes before each
  spawn, runs that same check over every pin of the run, then refuses an
  unpinned command and bad params (a leading `-`, a control character,
  outside the enum, range or format; unknown ones are counted, not named)
  and returns the argv, cwd and the exact env to spawn with. A bare
  `argv[0]` needs `programPath`, the absolute path the host resolved it
  to, which becomes `argv[0]`; the file spawned, at `programPath` or an
  absolute `argv[0]`, is hashed against the pinned digest on every call.
  It is hashed before the host spawns it, so keep programs where the agent
  cannot write and spawn right away. The run's directory for the cwd must
  be absolute. Codes are in `HOST_COMMAND_ISSUE_CODES`. See
  [host commands](docs/host-commands.md).
- **`checkStepWrites({ owns, claimed, actual })`** in
  `adk-llm-bridge/agents/results` checks, after an agent step, the files the
  host saw change against the paths the step owns (a lane's `allowedPaths`)
  and against the files its result claims. It fails closed
  (`ok: false`) on an empty diff, a changed or claimed file outside the
  owned paths, and a path with a denied or 8.3 short-name segment, a `:` or
  a symlink that lands outside the owned paths; a changed file the result
  does not list, or a listed file that did not change, is a `medium`
  refusal, a review finding. The codes are in `STEP_WRITE_REFUSAL_CODES`.
  `createStepWriteRealPath(root)` in `adk-llm-bridge/workflows/node`
  resolves the paths through their symlinks. See
  [owned write scopes](docs/agent-result-schemas.md#owned-write-scopes).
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
- **`RunSpendLedger`** (`adk-llm-bridge/agents`) keeps one run's cumulative
  spend against its budget, across resumed sessions and host restarts. Record
  each agent run with `ledger.record(runSpendEntryOf(outcome))`: a
  run-scoped cost is added as is, and a session total (a resumed Claude
  session the driver had no baseline for) adds only what the session cost
  since its last recorded session total, which the store keeps. With no
  earlier session total, or one that went down, the whole total counts: the
  ledger may count too much, never too little. Delegated sub-agents count
  too: `runExternalAgentOnce` now reports `usage.delegated` (each
  sub-agent run's cost, scope and session id) and `usage.costUnknown`
  (the agent or a sub-agent ran without a usable cost, or a delegated
  external sub-agent ended without a run report: it threw, was aborted or
  timed out, or only reported an error; a delegation to a sequential,
  parallel or loop agent expects a report from every external agent it
  starts, so one it skipped also closes the budget), and the ledger adds
  each delegated cost in its own scope or closes the budget; a delegated
  run without a usable cost is listed in `usage.delegated` without
  `costUsd`. A run that
  `ClaudeAgentSdkDriver` refused with `CLAUDE_MAX_BUDGET_INVALID` before it
  started counts as 0, the agent's own or a delegated sub-agent's, so
  raising the limit reopens the budget. Start each agent run with
  `await ledger.begin()`, which saves the run as open: when its record fails
  to save, or the host dies during the run, the ledger opened after the
  restart counts it as a run of unknown cost, so a lost record never
  reopens the budget. Nothing is
  reserved: Claude runs started in parallel each get the whole remaining
  budget. The budget fails closed:
  `RunSpendLedger.open` refuses a budget that is missing, `0`, negative or
  not finite (`SPEND_BUDGET_INVALID`), a store that fails to load
  (`SPEND_STORE_UNAVAILABLE`) and a malformed stored state
  (`SPEND_STATE_INVALID`); `remainingUsd()` throws once the budget is spent
  (`SPEND_BUDGET_EXHAUSTED`), once any agent run reported no usable cost, NaN
  included (`SPEND_COST_UNKNOWN`), and after a failed save. Pass
  `ledger.maxBudgetUsd()` as the `ClaudeAgentSdkDriver` `maxBudgetUsd`, so
  each Claude run gets what is left and one that must not start ends with
  `CLAUDE_MAX_BUDGET_INVALID`. `FileSystemRunSpendStore` keeps one JSON file
  per run (written to a temporary file, synced, renamed, then the directory
  synced);
  `InMemoryRunSpendStore` keeps it in memory.
- **`OwnerNotificationHook`** (`adk-llm-bridge/workflows`) tells a run's
  owner when a step waits for them (`need`, from `step_waiting`, once per
  question: once per call ids of an execution, however many nested
  workflows forward it, and again only on a new attempt of the step that
  asked), when the run settled (`settled`: `completed`
  from `workflow_completed`; `cancelled` from an `error` event with code
  `WORKFLOW_ABORTED`, else `failed`, never with the error message; a nested
  workflow's end, which shares its parent's execution id, does not settle
  the parent, also after a pause and resume) and when it stalled (`stalled`, from `checkStalled()`: no
  event for `stallAfterMs`, at most one notice per `stallWindowMs` even
  across a pause and resume or overlapping checks, never for a run paused
  on `workflow_waiting` or one that ended or woke during the check). It is
  off by default and
  sends nothing without an `owner`. `createOwnerNotifier` builds the
  notifier: `none`, `command` (no shell, the notice as JSON on stdin, an
  environment of `PATH` only unless `env` is given, killed after
  `timeoutMs`) or `webhook` (a JSON `POST` to an `https:` URL, or `http:` on
  loopback, with no credentials in the URL and no redirects followed). A
  notice holds ids, statuses and times only. The built-in notifiers throw
  `OwnerNoticeDeliveryError` (`OWNER_NOTICE_UNDELIVERED`) for a notice not
  delivered. A failed notice is returned
  as `failed` and passed to `onError`, never thrown.

### Changed

- **Agent SDKs at their latest versions**: the optional peer
  `@anthropic-ai/claude-agent-sdk` stays `>=0.3.319 <0.4`, so 0.3.319 and
  later keep installing; the development pin moves to 0.3.332 (Claude Code
  2.1.332), and CI now runs the Claude suite on 0.3.319, the floor of the
  range, and on the latest 0.3.x inside it. The optional peer
  `@openai/codex-sdk` is now exactly `0.167.2 || 0.172.0` (it was
  `0.167.2`), and the development pin is `0.172.0`, which bundles
  `@openai/codex` 0.172.0. 0.172.0 still writes the prompt to codex's stdin
  with no `error` listener, so `CodexSdkDriver` keeps its contained exec; the
  SDK's `dist/` is byte-identical to 0.167.2's, so the copy is unchanged and
  the driver contains both versions. Install `@openai/codex-sdk@0.172.0`;
  0.167.2 keeps working. Any other version is still refused with
  `EXTERNAL_AGENT_DEPENDENCY_MISSING` unless `allowUncontainedCodexSdk` is
  set, and `CODEX_SDK_INPUT_NOT_DELIVERED` stays the error for a prompt
  codex did not read. `@google/genai` stays on 2.x (`>=2.29.1 <3`, development pin 2.32.0),
  because `@google/adk` 2.5.0 and adk-js `main` depend on `^2`.
- **More `args` refused by the CLI drivers**: the flags these releases add
  that would widen a run are refused like the other policy flags (lifted only
  by `allowPolicyOverrideArgs`). `CodexCliDriver` refuses `--remote` and
  `--remote-auth-token-env` (codex-cli 0.172.0 runs the session on an
  existing app server, under that server's sandbox and approvals).
  `ClaudeCliDriver` refuses `--managed-settings-in-initialize` and
  `--initialize-fields` (managed settings, settings or denied tools read from
  an initialize request instead of the driver's flags) and
  `--hold-repository-while-parked` (a parked checkout keeps its own MCP
  servers, plugins, hooks and credential helpers). See
  [Extra args](docs/external-agent-isolation.md#extra-args).
- **One path fold for the run spec and the post-step check**: the run spec's
  path rules and `checkStepWrites` fold names with the same function (NFKC,
  hidden characters dropped, full case fold, trailing dots and spaces and
  `:` stream suffixes ignored), so a name one refuses the other refuses too.
  `validateRunSpec` now also reports `RUN_SPEC_PATH_OVERLAP` for lanes
  whose allowed paths differ only in a compatibility form, such as
  `src/ﬁles` and `src/files`; before, only canonical composition (NFC) was
  folded for overlap.
- **The run spec refuses a `:` in a path**: `validateRunSpec` now reports
  `RUN_SPEC_PATH_INVALID` for an allowed path or `projectRoot` with a `:`
  (an alternate data stream on Windows), as `checkStepWrites` refuses every
  write below such a path. Before, `src/a:b` was accepted and
  `src/api:stream` was only an overlap of `src/api`. A stream spelling of a
  denied name, such as `.env::$DATA`, is still `RUN_SPEC_PATH_DENIED` too.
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

- **A dangling symlink with `..` no longer resolves beside the link**: the
  permission guard's path resolution (and so `createStepWriteRealPath`)
  expanded a dangling link's target lexically, so `link -> hop/../x`, with
  `hop` pointing outside, resolved next to `hop` instead of outside. A `..`
  inside a symlink's target is now resolved after the links before it, as
  the kernel does, and an entry that cannot be read fails closed. A `..` in
  the requested path itself is still collapsed first, as file tools do.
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

## [0.7.3] - 2026-11-29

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

## [0.7.2] - 2026-11-28

### Added

- **`checkChangedPaths(changedPaths, allowedPaths)`** also takes a plain list
  of paths, so a host checks a `tests@1` result with
  `checkChangedPaths(result.testPaths, lane.allowedPaths)` instead of wrapping
  it as `{ changedPaths: result.testPaths }`. A refusal's `index` is the
  path's index in the list. Passing a result with `changedPaths` works as
  before.
- **`toolEnv`** on `ClaudeAgentSdkDriver` and `ClaudeCliDriver`:
  `{ names, source, proxyPassthrough }` passes variables the agent's tools
  need (a `gh` token, a git credential helper, a proxy or CA bundle) to the
  Claude Code child, so a host no longer dresses them up as a model
  credential. Off by default, and the child environment is then unchanged.
  Only names that match the run-spec env grammar are read, and only set,
  non-empty values are copied; `source` defaults to the driver's `env`.
  Names are compared without regard to case. Model names
  (`EXTERNAL_AGENT_MODEL_OVERRIDE`), debug switches and names the runtime
  reads itself, `NODE_*` (except `NODE_EXTRA_CA_CERTS` and
  `NODE_AUTH_TOKEN`), `BUN_*`, `UV_*`, `OTEL_*` and `MCP_*` included
  (`EXTERNAL_AGENT_OPTION_UNSUPPORTED`), are refused
  when the driver is built, and a run whose MCP `{ env }` secret uses a
  `toolEnv` name ends with `EXTERNAL_AGENT_MCP_SECRET_UNENFORCEABLE`.
  `proxyPassthrough: true` copies the Codex proxy and certificate variables
  plus `NODE_EXTRA_CA_CERTS` (`CLAUDE_TOOL_ENV_PROXY_PASSTHROUGH`) from the
  driver's `env`, as Codex does, unless `source` sets them; the two
  spellings of a proxy variable are one variable, so a run's own
  `HTTPS_PROXY` also replaces the host's `https_proxy`. A run copies the
  values once, after its policy refusals, so every env of the run holds the
  same ones and a refused run calls no source. A source function is called
  once per run, and one that throws or returns anything but a plain object
  ends the run with the non-recoverable `CLAUDE_TOOL_ENV_SOURCE_FAILED`
  `error` event (which names the error's class, not its message) and
  `completed`, without spawning. `buildEnv(request, snapshot?)` is the
  environment the run spawns with, so a subclass override applies. See
  [Tool environment](docs/external-agent-isolation.md#tool-environment-claude)
  and host duty 5 of the run spec.
- **`toolArgsAllowlist`** on `ClaudeAgentSdkDriver` narrows the shell
  commands an agent may run with Claude Code permission rules, such as
  `["Bash(git log:*)", "Bash(bun test)"]`, so a host no longer needs a
  wrapper script for it. The list is closed: a `Bash` command that matches no
  rule is denied, and so is every `PowerShell` or `Monitor` call (`Monitor`
  runs a shell command too). Tool names match in any case, in rules and in
  calls, so a call reported as `bash` is checked like `Bash`. A command with
  a shell operator (`;`, `&`, `|`, `$`, a backtick, a redirect, a
  parenthesis, a backslash, a line break) never matches. A `PreToolUse` hook
  checks each call, so the list holds in every permission mode; it is part
  of the options `buildOptions` and `buildOptionsForRun` return, so a host
  that calls `query()` itself gets it too. A listed command that runs
  workspace files (`bun test`, `git status`, `git commit` with its hooks)
  gives the full shell when the agent can also write those files, and a
  prefix rule on a command with a write option (`git log --output`) is
  itself a way to write them. Off by default. A malformed rule refuses the
  driver with the new `EXTERNAL_AGENT_TOOL_ARGS_RULE_INVALID` code. Loaded
  settings run commands the list cannot see (hooks, skill `!` lines), so a
  `toolArgsAllowlist` with a non-empty `settingSources` or
  `inheritHostConfig` refuses the driver with the new
  `EXTERNAL_AGENT_TOOL_ARGS_SETTINGS_UNCHECKED` code. See
  [Narrowing shell commands](docs/external-agent-isolation.md#narrowing-shell-commands).

### Fixed

- **The `basic-agent-codex` and `codex-workflow` credential guards** look for
  `auth.json` under `$HOME/.codex` when `CODEX_HOME` is unset, the home Codex
  and the driver's run env use. Under Bun `os.homedir()` keeps the home the
  process started with, so a `HOME` changed at runtime was ignored. On
  Windows they keep using `os.homedir()` (the user profile, as Codex does),
  since Git Bash or MSYS may point `HOME` elsewhere. Both guards also accept
  `CODEX_ACCESS_TOKEN`, a credential the Codex provider passes through.
  `codex-workflow` now exports `codexCredentialsAvailable()`.
- **The Codex example path tests and credential guard tests** run on a temp
  `HOME` and `CODEX_HOME`, an empty `PATH` and no Codex variables
  (`withHermeticCodexEnv` in `tests/helpers/env.ts`), so a signed-in
  developer machine with a `codex` binary gets the same results as CI. The
  path tests also import the examples and build their agents in that env,
  with the variables the examples read (such as
  `ARCHITECTURE_ANALYSIS_PATHS`) unset.
- **`JsonlWorkflowEventExporter` lock takeover**: the exporter that holds
  the takeover claim for a dead writer's lock now swaps that lock for its own
  in one rename, instead of deleting it and then creating its own. Before,
  another exporter that tried the directory between the delete and the
  create took the lock, and the exporter that did the takeover failed with
  `WORKFLOW_STORAGE_UNAVAILABLE`. There was still one writer, but the claim
  no longer decided which one. Exporters that wait for a takeover now read
  only its claim, not the lock, because Windows refuses the rename while
  another process has the lock open. When the rename is refused anyway, the
  claimer tries again under its claim until the takeover wait ends. A lock
  that cannot be replaced fails with the file system code (for example
  `EPERM`) in the message and in `details.code`, on every platform. See
  [Known limits of the JSONL exporter lock](docs/workflow-durability.md#known-limits-of-the-jsonl-exporter-lock).
- **`Monitor` is removed where the sandbox would hold the policy.** It runs
  a shell command, and Claude Code's sandbox is not shown to cover it, so
  the Claude drivers remove it without `allowNetwork: true`, with
  `allowedPaths`, `readPaths` or `pathBounds`, and under `read-only`, and
  the network guard denies a `Monitor` call without `allowNetwork: true`
  even when the `Bash` sandbox is on. Before, a run offering `Monitor` ran
  it unsandboxed.
- **The network guard matches shell tool names in any case**, so a call
  reported as `bash` or `monitor` is denied without `allowNetwork: true`
  like `Bash`.

## [0.7.1] - 2026-11-28

### Added

- **`runExternalAgentOnce(agent, { prompt, signal, sessionId })`** runs an
  `ExternalAgent` for one prompt without an ADK `Runner` or a parent
  `InvocationContext`. It returns an `AgentRunOutcome`:
  `{ structured, text, usage: { costUsd, turns, tokens, scope }, sessionId, errorKind, cause }`.
  `sessionId` is the session id the driver reported for the run: the id
  stored under the session state key the agent's driver reads, whatever the
  provider id (`claude_sdk_session:<agent>` for `ClaudeAgentSdkDriver`, the
  `CodexSdkDriver`'s `threadStateKey`, `codex_thread:<agent>` by default,
  `fx_session:<agent>` for `FxCliDriver`), or on a resume the session the driver says it kept
  (`ClaudeAgentSdkDriver`, `CodexSdkDriver`, `FxCliDriver`). Passing it
  back resumes that session, so the ids chain across any number of runs,
  also from a new agent instance and through the driver's `sessionStore`
  (such as `SqliteSessionStore`). A passed id is not echoed back: drivers
  that resume nothing (`ClaudeCliDriver`, `CodexCliDriver`, a Claude SDK
  run with an MCP server secret) return no `sessionId`. A failed or
  aborted run returns it only when the driver named the session before it
  stopped: a new session, or a resumed Claude SDK session when the run
  threw. A resumed session that is aborted is not returned, for any
  driver, so the caller keeps the id it passed. Under default delegation
  (`finalAnswer: "subagent"`), `text` is the sub-agent's answer after the
  agent's transfer, nested transfers included, from any agent below the
  target (a SequentialAgent's children), even when the agent then used a
  built-in tool (Read, Bash...). Only the agent's own run report counts: a delegated sub-agent's
  session and turns are never the agent's, and `usage.costUsd` sums the
  run-scoped costs of the agent and its sub-agents (a session total is the
  agent's own, and so are `usage.tokens` then). `signal` aborts the run, and the driver stops its child
  process. `text` is the agent's last event with content when it is text,
  never a tool's output or an error message. `structured` is that answer
  parsed as JSON when the agent has an `outputSchema` or the driver marks
  it as structured output (`metadata.structuredOutput`, as
  `ClaudeAgentSdkDriver`'s `outputSchema` does); a Codex SDK driver
  `outputSchema` is not marked, so set the agent's `outputSchema` too.
  Failures are not thrown: `errorKind` is one of the gateway's kinds, or
  `interrupted` (the run waits for an approval or a long-running tool) or
  `invalid-output` (no JSON answer under an output schema), and `cause`
  holds the message, and the code of the error event the failure is (not
  of an earlier one when the run then threw, timed out or was aborted). An error event the run
  went on after (a permission denial, a session store mirror error) is not
  a failure when the runtime exited with 0 and an answer follows it.
- **`ExternalAgent` reports a run's cost, turns, exit code and session on
  its events.** The event that carries the run's usage and model info gets
  `customMetadata.externalAgentRun` (`EXTERNAL_AGENT_RUN_METADATA_KEY`, an
  `ExternalAgentRunReport` of `costUsd`, `turns`, `scope`, `exitCode` and
  `sessionId`) when the `completed` event has any of them. That event is
  the held final text, else the held error (which now gets the run's token
  usage too), else a content-less event of its own when the run ended on a
  tool result and reported tokens, a cost, a turn count or a session (put
  ahead of a delegated sub-agent's final answer, which stays the last
  event, as ADK's `AgentTool` reads it). A
  cost that covers that run only also goes to `customMetadata.costUsd`, so
  `AgentInvocationGateway`'s `usage.costUsd` (and a Workflow step's usage)
  no longer leaves `ExternalAgent` cost out, even for a run that reported
  no tokens. A session total is not added there, so resumed sessions are
  not counted twice. A delegated sub-agent's events keep their run report,
  cost (with `costSource` and `marketCostUsd`) and cache writes on the host
  timeline, and its content-less report carrier surfaces there too, so they
  are counted. A coordinator's streamed partial chunks and its built-in tool
  calls and results no longer release a held sub-agent answer early. `CodexSdkDriver.threadStateKeyFor(agentName)`
  returns the key the driver resumes a thread from.
  `ExternalAgentCompletedEvent` has a new `sessionId`:
  `ClaudeAgentSdkDriver`, `CodexSdkDriver` and `FxCliDriver` set it to the
  session the run kept, a resumed one included, and the Claude SDK driver
  also sets it when the run throws or is aborted after the SDK named it.

- `ClaudeAgentSdkDriver` takes run caps: `maxBudgetUsd` (a number, or a
  function the driver reads when each `query()` call starts), `effort` and
  `maxThinkingTokens`. Values that are not valid are refused when the driver
  is built. A budget function that throws or returns a value that is not
  valid ends the run with `CLAUDE_MAX_BUDGET_INVALID`, and `query()` is not
  called. A run that goes over its budget ends with the non-recoverable
  `MAX_BUDGET_EXCEEDED` error. `maxThinkingTokens` goes to the SDK's
  deprecated option of the same name: on models with adaptive thinking
  (such as Opus 4.6) any positive value turns adaptive thinking on and sets
  no token limit, and 0 turns thinking off, so `effort` and `maxBudgetUsd` are the controls that limit
  spend.
- `ClaudeAgentSdkDriver` takes `outputSchema`, a JSON Schema that the SDK
  gets as `outputFormat: { type: "json_schema" }`. The structured value is
  the run's only `output` event (`metadata.structuredOutput: true`), and
  `ExternalAgent` parses it into the Workflow node output. A success with no
  value, or with a value that does not match the schema, ends the run with
  the non-recoverable `CLAUDE_OUTPUT_SCHEMA_MISMATCH` error, never with the
  raw text. A success that Claude Code flags `is_error` (an API error) ends
  with its own text and classified code instead. `ClaudeCliDriver` refuses `outputSchema` with
  `EXTERNAL_AGENT_OPTION_UNSUPPORTED`. An isolated run accepts the
  `StructuredOutput` tool that Claude Code adds for the schema, only when
  `outputSchema` is set. Its input is never read as paths, and the
  permission callback allows it without asking the host. It is not reported
  as a `tool_call` or `tool_result`. The driver's own second check is never
  stricter than JSON Schema: it leaves `format`, `pattern`,
  `patternProperties`, object or array `const` and `enum` values, any
  non-empty `not`, `maxContains` next to `contains` and integrality to the
  SDK, doubles `maxLength`, and reads `oneOf` as `anyOf`. The SDK parses the
  structured value with `JSON.parse`, so an integer beyond
  `Number.MAX_SAFE_INTEGER` arrives rounded (still a number in the node
  output); declare such fields as strings.

- **Standard agent result schemas** (experimental, needs zod >= 4): the new
  subpath `adk-llm-bridge/agents/results` exports frozen JSON Schemas and zod
  parsers for `implement@1`, `tests@1`, `review@1` and `gate@1`,
  `parseAgentResult`, and `checkChangedPaths`, which refuses changed paths
  outside a lane's allowed paths. The documents declare no `$schema`, so
  Claude Code's `--json-schema` accepts them; Codex strict output does not
  accept `implement@1` or `review@1`, which have optional properties. The run
  spec does not use them, so `runSpecHash` is unchanged. See
  [docs/agent-result-schemas.md](./docs/agent-result-schemas.md).

### Fixed

- **An error thrown inside `fetch` says what failed.** A refused connection,
  DNS or TLS failure, abort, or a custom `fetch` that throws used to surface as
  the SDK's bare `Connection error.` or `Request timed out.`. The
  `ProviderLlmError` `detail` (and `errorMessage` in `errorMode: "response"`)
  now appends the `name` and `code` of each error in the `cause` chain and the
  request's hostname, for example
  `Connection error. (cause: TypeError, Error ECONNREFUSED; host: api.openai.com)`,
  or `Error ConnectionRefused` from Bun's own `fetch`. Cause messages, URLs,
  query strings and headers are left out; a name is kept only when it ends in
  `Error` or `Exception` and a code only when it is shaped like a system or
  library code (`ECONNREFUSED`, `UND_ERR_SOCKET`, `ConnectionRefused`; upper
  snake words of at most 12 capitals, with no digit inside), so a token-like
  value is reported as plain `Error`. A part that would make
  `classifyRecoverable` give the message another code than `TRANSPORT_ERROR`
  (a host such as `payments.example.com` or `ratelimit.example.com`, a code
  such as `ENOENT`) is left out, and a `cause` that throws when read ends the
  summary instead of the error handler. The original error is on `cause`, also
  for Anthropic's `Request timed out.`, which the SDK throws without one (where
  `process.getBuiltinModule` is available); the provider error's `code`,
  `status` and SDK retries are unchanged. `AnthropicLlm` now throws when it is
  built in a runtime with no global `fetch`.

### Documentation

- **MCP from a headless lane** ([docs/mcp-headless-lane.md](./docs/mcp-headless-lane.md)):
  two recipes for a `ClaudeAgentSdkDriver` lane that reaches a
  token-protected HTTP MCP server through `mcp: ["pai"]` and
  `selectMcpServers`. The token recipe puts the machine token behind a
  `{ resolve }` header, with a `kernel.yama.ptrace_scope` precheck on Linux;
  it turns off resume and the session store and truncates MCP results over
  `MAX_MCP_OUTPUT_TOKENS` inline. The loopback-proxy recipe names only an
  `http://127.0.0.1:<port>` proxy that adds the header, so the entry carries
  no secret, the agent runs with `allowNetwork: false`, and resume and the
  session store stay on. The sample proxy forwards only `/mcp` and only
  MCP's own request headers, refuses browsers (403 on a foreign `Host` or
  any `Origin` or `Sec-Fetch-*` header), keeps slow calls and
  quiet SSE streams open on both sides (`idleTimeout: 0` and an upstream
  `fetch` with `timeout: false`), and passes compressed answers on intact.
  It never follows an upstream redirect, cancels the upstream request when
  the agent goes away, and answers any failure with a plain 502. The
  precheck also covers Windows, where a token lane with a shell is always
  refused.
  The page says to keep every shell on the host in the no-network sandbox,
  since an unsandboxed shell can call the proxy directly, and to keep the
  proxy's token out of any environment, file or process the agent can read.
  The token recipe says the same of its resolver's source.
  A Linux conformance test with a shell offered runs both recipes,
  and the page's own proxy, against a fake HTTP MCP server.

## [0.7.0] - 2026-11-13

0.7.0 follows 0.5.3. See [docs/migration-0.7.md](./docs/migration-0.7.md) to
upgrade from 0.5.3.

### Breaking

- **Driver options are checked by name.** Every built-in driver
  (`ClaudeAgentSdkDriver`, `ClaudeCliDriver`, `CodexSdkDriver`,
  `CodexCliDriver`, `FxCliDriver`,
  `SubprocessJsonlDriver`) throws `ExternalAgentPolicyError`
  `EXTERNAL_AGENT_OPTION_UNKNOWN` for a config key it does not know, and for a
  config that is not a plain object, instead of ignoring it. An option of
  another driver says which driver supports it. `FxCliDriver` keeps its
  `EXTERNAL_AGENT_OPTION_UNSUPPORTED` refusal for `sessionStoreFlush` and
  `sessionStoreLoadTimeoutMs`.
- **Model checks on the external agent drivers** (`EXTERNAL_AGENT_MODEL_*`,
  see [Model](./docs/external-agent-isolation.md#model)):
  - `ClaudeCliDriver` with a blank `model` throws `ExternalAgentPolicyError`
    `EXTERNAL_AGENT_MODEL_INVALID` instead of `InputValidationError`.
  - `ClaudeAgentSdkDriver` and `CodexSdkDriver` reject `model: ""` (it used to
    run the default model silently), and every driver rejects ids with
    whitespace or a leading `-` (`EXTERNAL_AGENT_MODEL_INVALID`).
  - `args`/`config` that set, remap or route the model are refused even with
    `allowPolicyOverrideArgs` (`EXTERNAL_AGENT_MODEL_OVERRIDE`): Claude CLI
    `--model`, `--fallback-model`; Codex CLI `--model`/`-m`, `--oss`,
    `--local-provider`, `--profile`/`-p`, and `-c` keys `model`,
    `model_provider`, `model_providers`, `oss_provider`, `openai_base_url`,
    `chatgpt_base_url`, `model_catalog_json`, `model_catalog_url`, `profile`,
    `profiles`; the same keys anywhere in the Codex SDK `config`.
  - A run whose environment would carry a model-selection variable
    (`ANTHROPIC_MODEL`, `ANTHROPIC_DEFAULT_*_MODEL`,
    `ANTHROPIC_SMALL_FAST_MODEL`, `CLAUDE_CODE_SUBAGENT_MODEL`, and for Codex `OPENAI_BASE_URL`, `CODEX_OSS_BASE_URL`,
    `CODEX_OSS_PORT`) through a custom provider `envAllowlist` is refused
    (`EXTERNAL_AGENT_MODEL_OVERRIDE`).
- **OpenAI-compatible `candidatesTokenCount` no longer includes reasoning
  tokens.** It is now `completion_tokens` minus
  `completion_tokens_details.reasoning_tokens`, as genai and Gemini define it,
  and `thoughtsTokenCount` keeps the reasoning part. Candidates plus thoughts
  equals `completion_tokens`; `totalTokenCount` is unchanged. ADK 2.5 adds
  the two for `gen_ai.usage.output_tokens`, which double counted reasoning
  before.
- **`OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true` (or `1`) keeps
  content off the bridge's spans.** As in ADK 2.5, the old boolean form means
  `EVENT_ONLY` (content on log records only). Only `SPAN_ONLY` and
  `SPAN_AND_EVENT` put content on spans; with the variable unset, no content
  goes on spans either (see Changed).
- **Node.js `>=22.0.0` is now required** (`openai` 7 requires it).
- **AI Gateway reads only `AI_GATEWAY_API_KEY` and `AI_GATEWAY_URL`.** It no
  longer falls back to `OPENAI_API_KEY` / `OPENAI_BASE_URL`. A host that set
  only an OpenAI key now gets `[ai-gateway] API key is required`; set
  `AI_GATEWAY_API_KEY` or pass `apiKey`.
- **OpenAI sends `max_completion_tokens`, and GPT-6 and later are reasoning
  models.** The OpenAI provider sends `maxOutputTokens` as
  `max_completion_tokens` for every model (OpenAI deprecates `max_tokens`).
  On every provider, `gpt-<N>` with N of 5 or more and the o-series `o<N>` are
  OpenAI reasoning models: they get `max_completion_tokens` and
  `reasoning_effort`, and lose `temperature`, `top_p`, stop sequences,
  penalties and logprobs.
- **Peers:**
  - `@google/adk` is now `>=2.5.0 <3`. ADK 0.x, 1.x and 2.0 to 2.4 are not
    supported.
  - `@google/genai` (`>=2.29.1 <3`) and `@opentelemetry/api` (`>=1.9.1 <2`) are
    now required peers. `@opentelemetry/api` was a regular dependency before.
  - `zod` is an optional peer at `^4` (ADK 2.5 requires zod 4); zod 3 is no
    longer supported.
  - `@anthropic-ai/claude-agent-sdk` `>=0.3.319 <0.4` and `@openai/codex-sdk`
    exactly `0.167.2` (optional, for `adk-llm-bridge/agents`). The Codex SDK
    range narrows from `>=0.167.0 <0.168` to `0.167.2`, because the contained
    exec copy (see Fixed) is verified against that exact version.
  - `quickjs-emscripten-core` and `@jitl/quickjs-wasmfile-release-sync`
    `>=0.32.0 <0.33.0` (optional, new, for `ScriptWorkflowAgent`).
- **Providers throw by default.** With the new `errorMode: "throw"` default, a
  failed provider call throws `ProviderLlmError` instead of returning an
  `LlmResponse` with `errorCode`. This enables ADK's `onModelErrorCallback` and
  `RoutedLlm` failover. `afterModelCallback` no longer sees provider errors in
  this mode. Use `errorMode: "response"` for the previous behavior.
- Truncated or invalid tool-call arguments now produce
  `finishReason: MALFORMED_FUNCTION_CALL` with an `errorCode`, instead of
  running the tool with `{}`.
- Warnings go through ADK's logger (`setLogger`) with stable codes and the
  `[adk-llm-bridge]` prefix; `console.warn` is no longer used.
- Invalid configuration (for example a missing API key, an empty model or an
  invalid base URL) throws ADK's `InputValidationError`, with credentials
  redacted from the message. `registerCustomProvider` validation failures throw
  it too. It extends `Error`, so existing `catch` blocks keep working.
- Anthropic `promptTokenCount` now includes cache-read and cache-creation
  tokens.
- `candidateCount` other than `1` is rejected on OpenAI-compatible providers
  ([#88](https://github.com/pailat/adk-llm-bridge/issues/88)) with
  `InputValidationError`, thrown before any provider call in every
  `errorMode` (never a `ProviderLlmError` or an error response).
- `timeout`, `maxRetries` and Anthropic's `maxTokens` must be integers: a
  fraction, `NaN`, `Infinity` or a non-number throws `InputValidationError`
  (from the model constructor and from `register*()`) instead of being passed
  on or falling back to the default. `timeout` can be at most 2147483647 ms,
  because a larger value overflows the timer and aborted every request at
  once. Integers below the minimum are still clamped, and `null` counts as
  unset.
- A streamed reply that ends before its final chunk (no `finish_reason`,
  including a `[DONE]` without one, or no Anthropic `message_stop`) fails with
  `INCOMPLETE_STREAM` (thrown by default; a terminal error response with
  `errorMode: "response"`) instead of ending after the partials.
- **External agents** (`adk-llm-bridge/agents`):
  - the native `transfer_to_agent` call uses `{ agent_name }` (ADK 2.1+)
    instead of `{ agentName }`;
  - the default delegation is `delegation: { finalAnswer: "subagent" }`: the
    `transfer_to_agent` response carries `skipSummarization: true` and the
    sub-agent's answer is final. Use `finalAnswer: "coordinator"` to let the
    coordinator write the final answer (fan-out, aggregation);
  - the Codex definition no longer declares `tools` or
    `mcpServers` support.
  - `ClaudeAgent` with its default Claude Agent SDK driver no longer inherits
    the host's Claude Code setup. The agent gets the built-in tools in
    `DEFAULT_CLAUDE_TOOLS` (alias `DEFAULT_CLAUDE_SDK_TOOLS`; Read, Glob, Grep,
    Edit, Write, NotebookEdit,
    Bash, WebFetch, WebSearch, TodoWrite) plus the bridge's own tools. Host
    tools (Task, Skill, cron, worktrees, Workflow, ToolSearch, messaging), MCP
    servers from other config and claude.ai connectors are off, and bundled
    skills are hidden from the model. Pass
    `driver: new ClaudeAgentSdkDriver({ tools: [...] })` to choose the built-in
    tools, or `driver: new ClaudeAgentSdkDriver({ inheritHostConfig: true })`
    to restore the host setup;
  - under a `read-only` policy, the Claude Agent SDK driver removes write and
    shell tools (Edit, Write, MultiEdit, NotebookEdit, Bash, PowerShell) from
    the model's tool list. WebFetch/WebSearch are removed from the default
    tool list in every mode unless `allowNetwork: true`. Calls to removed
    tools are still denied. A Claude agent whose `tools` name WebFetch or
    WebSearch (in any case) while the network is off is refused at run start
    with `EXTERNAL_AGENT_NETWORK_UNENFORCEABLE` instead of running without
    them;
  - external agent spans changed shape: a delegation is one
    `execute_tool transfer_to_agent` span instead of a call/response pair of
    0 ms spans, Codex item progress no longer has its own
    `execute_tool <itemType>` span, and bridge tool spans set
    `llm_request`/`llm_response` to `"{}"`, as ADK's tool spans do.
  - `ClaudeCliDriver` is isolated from the host's Claude Code configuration
    by default, like the SDK driver: an explicit tool list
    (`DEFAULT_CLAUDE_TOOLS`), no MCP servers, settings files, skills or
    claude.ai connectors. New options `tools` and `inheritHostConfig: true`
    (restores the previous behavior);
  - network is off unless the policy sets `allowNetwork: true`. An unset
    `allowNetwork`, or no `permissions` at all, now means `false` everywhere:
    at the root, in workflow steps (a root `WorkflowAgent` applies no
    ceiling, so a step with `allowNetwork: true` keeps network), in delegated
    children (a child under an `ExternalAgent` cannot turn network on) and in
    a driver run directly. Agents that need the network must set
    `allowNetwork: true`. Without it, shell commands and MCP tools are kept
    off the network (see Security): Claude agents run Bash in the Claude Code
    sandbox; the run fails at start where the sandbox cannot run (Windows,
    Linux without bubblewrap), unless the driver has
    `allowUnsandboxedShell: true`. Codex agents in `full-access` mode, and
    Codex drivers given a prebuilt `sdk` client, are refused with
    `EXTERNAL_AGENT_NETWORK_UNENFORCEABLE` unless the driver has
    `allowUnenforcedNetwork: true`. In the other modes every Codex run lists
    the host MCP servers with `codex mcp list --json` to turn them off, and is
    refused with the same error when the listing fails or a server name
    cannot be turned off;
  - `ClaudeAgentSdkDriver` throws `InputValidationError` when
    `requiredMcpServers` names a server other than `adk_bridge` without
    `inheritHostConfig: true`; such a server could never connect in an
    isolated run. The tools of every required server count as expected in the
    isolation check;
  - a missing optional dependency is an error event instead of an exception
    from the agent: `EXTERNAL_AGENT_DEPENDENCY_MISSING` for
    `@anthropic-ai/claude-agent-sdk` or `@openai/codex-sdk`, `MISSING_BINARY`
    (`EXTERNAL_AGENT_MISSING_BINARY`) for the `claude` or `codex`
    binary. The message names the install command.
- **Agent invocation gateway:**
  - `AgentInvocationResult.output` is the text of the last final response, as
    with ADK's Runner and `AgentTool`. The previous concatenation of all text is
    now `transcript`;
  - `sessionHistoryMode` defaults to `replace` (was `inherit`), and `merge`
    mode passes a deep copy of the parent state (values that cannot be cloned
    are omitted);
  - `AgentInvocationErrorKind` has a new `"invalid-resume"` member (exhaustive
    switches must handle it).
- **Workflows** (`adk-llm-bridge/workflows`):
  - no longer re-exports `BaseAgent`; import it from `@google/adk`;
  - new `"waiting"` status, `step_waiting`/`workflow_waiting` events and the
    `WORKFLOW_STEP_INTERRUPTED` error code (exhaustive switches must handle
    them). Checkpoints that contain a waiting step cannot be read by earlier
    versions;
  - a step whose agent stops on an ADK interrupt (for example a tool
    confirmation) ends the run as `waiting`, instead of completing with empty
    output;
  - a change commit or integration journaled by a 0.7.0 pre-release build and
    retried after upgrading fails closed with an intent mismatch. Let in-flight
    `WorkflowValidatedCommitter` / `WorkflowValidatedIntegrator` operations
    finish before upgrading, and do not retry one under a new `operationId`
    without checking the target ref;
  - the workflow control plane validates every command payload (exact keys,
    types, enums, bounds, JSON limits) before calling a controller. Malformed
    payloads that used to reach a controller now fail earlier with
    `WorkflowControlPlaneError` code `WORKFLOW_CONTROL_INVALID_REQUEST`, where
    they used to give `WORKFLOW_EXECUTION_INVALID_REQUEST`,
    `WORKFLOW_ORCHESTRATION_INVALID_REQUEST`, `WORKFLOW_TASK_INVALID_REQUEST`
    or a `TypeError`. Empty `executionId`/`artifactId` strings are rejected.
    Cross-field plan rules keep `WORKFLOW_ORCHESTRATION_INVALID_REQUEST`;
  - `QuickJSModuleLoader` returns `Promise<QuickJSModuleLike>` (a new
    structural type) instead of `QuickJSWASMModule`, so the published
    declarations no longer import the optional `quickjs-emscripten-core` peer.
    Loaders that return a real module still type-check.

- **External agent surface and codes** (`adk-llm-bridge/agents`):
  - error codes are provider neutral: `AUTH_ERROR`, `BILLING_ERROR`,
    `QUOTA_EXHAUSTED`, `MAX_BUDGET_EXCEEDED`, `MAX_TURNS_EXCEEDED`,
    `MAX_STRUCTURED_OUTPUT_RETRIES`, `MAX_OUTPUT_TOKENS`, `INVALID_REQUEST`,
    `MISSING_BINARY`, `RATE_LIMIT`, `SERVER_ERROR`, `TRANSPORT_ERROR` (type
    `RecoverableErrorCode`). They replace `CLAUDE_AUTH_ERROR`,
    `CLAUDE_AUTH_STATUS`, `CODEX_AUTH_ERROR`, `CLAUDE_BILLING_ERROR`,
    `CODEX_QUOTA_EXHAUSTED`, `error_max_budget_usd`, `error_max_turns`,
    `error_max_structured_output_retries`, `max_output_tokens`,
    `CLAUDE_INVALID_REQUEST`, `CODEX_MISSING_BINARY`, `CLAUDE_RATE_LIMIT`,
    `CLAUDE_SERVER_ERROR` and `TRANSIENT_ERROR`; the old codes are documented
    aliases (`LEGACY_RECOVERABLE_ERROR_CODES`, `normalizeRecoverableErrorCode`).
    A usage cap is `QUOTA_EXHAUSTED` for every runtime. Explicit codes the
    classifier knows are reported as the neutral code (a Codex line with
    `code: "rate_limit"` reports `RATE_LIMIT`; an old code reports its
    replacement). Unknown Claude SDK error subtypes report
    `CLAUDE_AGENT_SDK_ERROR` / `CLAUDE_AGENT_SDK_RESULT_ERROR` instead of the
    raw subtype. The undocumented subtypes `transport`, `transient` and
    `missing_binary` are gone: `{ code: "transport" }` keeps its raw code and
    is not recoverable by default;
  - `ExternalAgentDefinition.capabilities` is removed; read
    `agent.driver.capabilities?.()`. The Claude CLI and Codex CLI drivers
    implement `capabilities()`;
  - `ExternalAgentDefinition.createDriver` takes the agent's `driverOptions`;
    `createExternalAgent()`, `createExternalAgentConfig()` and
    `registry.create()` apply them and throw `InputValidationError` for
    `driver` plus `driverOptions`, or `driverOptions` with a definition that
    has no `createDriver`;
  - `ExternalAgentAuthKind` no longer includes `"custom"`. A credential of any
    kind other than `env` or `none` ends the turn with
    `EXTERNAL_AGENT_CREDENTIAL_UNSUPPORTED`;
  - `CodexAgent` reads credentials with `EnvCredentialProvider` by default
    (allow-listed `CODEX_*` variables), like `ClaudeAgent`;
  - `ExternalAgent` no longer sends `runtimeSession` to the driver (it carried
    the invocation id, not a runtime session id); the SDK drivers resume
    `request.runtimeSession.id` when a host sets it (Claude:
    `resumeSessionId`, then `runtimeSession.id`, then session state, then
    memory; Codex: `runtimeSession.id`, then session state).
    `ExternalAgentRunRequest.tools`, `ToolGateway.listSubAgents()` and
    `AgentRuntimeRequestMetadata` are removed;
  - a parent's relative `allowedPaths` roots no longer pass to a delegated
    agent; a child of a parent with only relative roots gets `[]`, and a
    child's own relative roots stay only when the parent sets no
    `allowedPaths`. `ExternalAgentPermissionPolicy` has a new optional
    `pathBounds` field, validated with the rest of the policy (a malformed
    value throws `InputValidationError`);
  - `adk-llm-bridge/agents` no longer exports `SubprocessJsonlDriver`,
    `SubprocessJsonlDriverConfig`, `contentsToSdkMessages`,
    `summarizeHistoryForColdStart`, `userContentToCodexInput`,
    `CodexInputMapperOptions`, `CodexInputMapping`,
    `collectContents`, `flattenContentsToPrompt`,
    `mapPolicyToClaudeSdkPermission`, `mapPolicyToCodexArgs`,
    `mapPolicyToCodexSdkThreadOptions`, `mapClaudePermissionArgs`,
    `mapPermissionPolicyToFlags`, `ProviderPermissionFlags`,
    `externalAgentProviderRegistry` or `externalAgentDefinitionRegistry`.
- **Workflow surface, identifiers, paths and codes**
  (`adk-llm-bridge/workflows`, `adk-llm-bridge/workflows/node`):
  - `WorkflowControlPlane` rejects `execution.*`, `artifact.*` and
    `integration.validate` without an authorized actor unless
    `trustedHostMode` is on, and actor failures use the new
    `WORKFLOW_CONTROL_UNAUTHORIZED` instead of
    `WORKFLOW_CONTROL_INVALID_REQUEST` (see Security);
  - artifacts are keyed by execution: `WorkflowArtifactStore` stores an
    artifact under `(executionId, artifactId)`, so the same id in two
    executions names two artifacts and never conflicts. `get` takes
    `{ executionId, artifactId }` and `list` requires `executionId`, and so
    do the `artifact.get` and `artifact.list` payloads (an `artifact.list`
    without `executionId` is `WORKFLOW_CONTROL_INVALID_REQUEST`, even in
    trusted host mode). Artifact execution ids use the record grammar. A
    missing or invalid execution or artifact id throws the new
    `WorkflowArtifactIdentityError` (`WORKFLOW_ARTIFACT_IDENTITY_INVALID`, a
    `TypeError`). Custom stores must key by both ids; see the migration guide;
  - both entries export explicit lists. Internal helpers are no longer
    exported: `immutableJson`, `immutableTaskJson`,
    `immutableWorkflowOrchestrationJson`, the
    `DEFAULT_WORKFLOW_{EXECUTION,TASK,ORCHESTRATION}_JSON_LIMITS` constants and
    their `Workflow{Execution,Task,Orchestration}JsonLimits` types,
    `validateExecutionId`, `validateIdentifier`, `validateTaskHandle`,
    `isTerminalTaskStatus`, `workflowCheckpointKey`,
    `toDurableWorkflowCheckpoint`, `isWorkflowCheckpointV1`, `canonicalJson`,
    `optionalJsonObject`, `requiredResourceIdentity`, `snapshotJson`,
    `throwIfResourceAborted`, `workflowMutationReservations`,
    `validateWorkflowPath`, `verifyWorkflowChangeSet`,
    `normalizeAuthoritativeIntegrationRequest` and
    `requireWorkflowActorContext`;
  - `WorkflowDefinitionRegistry` is keyed by id and version: `get`, `has`,
    `require` and `delete` take `(id, version)`, `versions(id)` is new, and
    `require` throws the new `WORKFLOW_DEFINITION_NOT_FOUND` (was
    `WORKFLOW_DEFINITION_INVALID`);
  - workflow definition ids and versions must match `A-Z a-z 0-9 . _ : + / -`,
    start with a letter or digit, and be at most 256 characters
    (`Code Review`, `pkg@1.2.3`, `café`, `_a` and `" a "` are rejected with
    `WORKFLOW_DEFINITION_INVALID`);
  - one identifier grammar set: actor `agentId`, `executionId` and `taskId`,
    message, grant and proposal ids, and change-set execution, task, agent,
    grant and reservation ids accept only `A-Z a-z 0-9 . _ : -` (up to 256);
    `actorId` still allows `@` and `/` but not `+`; resource ids allow 256
    characters (were 128); `plan.baseRevision` uses the revision grammar (no
    spaces); `InMemoryWorkspaceProvisioner` requires record ids for
    `executionId` and `taskId`;
  - one portable path grammar for leases, change sets, claims and the Git
    driver: `normalizeWorkspacePath` rejects `\` (it used to convert it to
    `/`), backslashes, NUL, `..` segments, paths over 4096 characters, and a
    first segment of one letter and a colon (a drive prefix, so `C:x`, `x:y`
    and `a:b.txt` are rejected);
  - an unauthorized orchestration actor throws
    `WORKFLOW_ORCHESTRATION_UNAUTHORIZED` (was
    `WORKFLOW_ORCHESTRATION_INVALID_REQUEST`); `details.reason:
    "unauthorized"` is kept for this release;
  - `WORKFLOW_PLAN_STALE` is the one stale-revision code, raised when an actor
    or task is bound to a revision older than the active plan (a task bound to
    an inactive revision used `WORKFLOW_OWNERSHIP_STALE`); an actor bound to
    another revision (one not active yet, or an older one it asks to read)
    gets `WORKFLOW_ORCHESTRATION_UNAUTHORIZED`;
  - `WorkflowTaskDispatcher.sweep` throws `WorkflowTaskControlError` with
    `WORKFLOW_TASK_INVALID_REQUEST` for a bad request, limit or cursor (was
    `TypeError`);
  - `WorkspaceLeaseLossReason.code` is `WORKSPACE_LEASE_LOST` or
    `WORKSPACE_ADAPTER_DISPOSED` (was lower case);
  - `NodeGitWorktreeError` adds `GIT_COMMAND_FAILED` (a failed `git` process,
    raised as a raw `ExecException` until now, or unreadable Git output, with
    `cause`) and `GIT_ENTRY_UNSUPPORTED` (unsupported tree or filesystem
    entry, including an untracked nested Git repository in a worktree). Both
    used `GIT_CONFIGURATION_INVALID` before, which now covers caller input
    only: a `repoRoot` outside a repository, an unknown `baseRevision` and an
    invalid `commandTimeoutMs` are `GIT_CONFIGURATION_INVALID` instead of a
    raw `ExecException` or `TypeError`;
  - a recorded step failure is replayed when the execution is entered again
    (a `step_failed` event with `failure.replayed: true`, and the same error
    code, message and details), instead of throwing a new
    `WORKFLOW_EXECUTION_ERROR` "requires resumePolicy retry". A turn that
    answers a waiting step always replays it, even with `retryFailedSteps` or
    `resumePolicy: "retry"`; other re-entries still re-run it with either.
    `WorkflowStepResolution` gains the `"replay-failure"` action and
    `WorkflowStepFailure` the optional `replayed` flag;
  - `WORKFLOW_INPUT_MISMATCH`, `WORKFLOW_VERSION_MISMATCH`,
    `WORKFLOW_SOURCE_MISMATCH` and the id mismatches of
    `validateWorkflowCheckpoint` name the stored value `details.checkpoint`
    and the value of the current turn `details.current` (were `actual` and
    `expected`, which read backwards);
  - `WorkflowAgent` and `ScriptWorkflowAgent` deliver events with
    back-pressure: the run continues only after the consumer has handled an
    event and asked for the next one, as with any ADK agent. A consumer that
    stops reading pauses the run.

- **Drivers that cannot check tool paths refuse `allowedPaths`.**
  `ClaudeCliDriver`, `CodexSdkDriver` and `CodexCliDriver`
  run file tools without asking the bridge, so `allowedPaths` (and the
  `pathBounds` a parent agent passes to a delegated child) were never
  enforced on them. A run with either now ends with the new non-recoverable
  error `EXTERNAL_AGENT_PATHS_UNENFORCEABLE`, exported from
  `adk-llm-bridge/agents`. Use `ClaudeAgentSdkDriver`, drop `allowedPaths`,
  or build the driver with the new option `allowUnenforcedPaths: true` to run
  anyway. The `basic-agent-codex` and `codex-workflow` examples no longer set
  `allowedPaths`; the Codex sub-agent of `external-agents` opts in, because it
  inherits the Claude root's paths.
- **The guard exempts only registered bridge tools from the MCP network
  denial.** Without `allowNetwork: true`, the confirmation guard denied every
  `mcp__*` tool except names starting with `mcp__adk_bridge__`, so a host
  server named `adk_bridge__x` was exempt. It now exempts only the tools
  `ExternalAgent` bridged for the run.
- **New `interrupted` workflow step status and `step_interrupted` event.**
  `WorkflowCheckpointStepStatus` and `WorkflowEvent` each gain a member, so an
  exhaustive `switch` over either stops compiling until it handles the new
  case. Workflow checkpoints are new in 0.7.0, so no earlier release reads
  them. A step stopped by an abort or by the
  workflow execution timeout is stored as `interrupted`, and a re-run without
  `retryFailedSteps` or `resumePolicy: "retry"` fails with
  `WORKFLOW_INDETERMINATE_STEP`. Checkpoints written before keep an aborted
  step as `failed` with `WORKFLOW_ABORTED` and still replay it as that failure.
  The new `WorkflowStepInterruptedEvent` type is exported from
  `adk-llm-bridge/workflows`.
- **Boolean driver options must be booleans.** Every `?: boolean` option of
  `ClaudeAgentSdkDriver`, `ClaudeCliDriver`, `CodexSdkDriver`, `CodexCliDriver`
  and `FxCliDriver` (for example `allowUnsandboxedShell`,
  `inheritHostConfig`, `allowLocalBinding`, `allowUnenforcedPaths`,
  `allowUnenforcedNetwork`, `allowPolicyOverrideArgs`,
  `allowUncontainedCodexSdk`, `strictBinaryResolution`, `requireExplicitModel`,
  `forkSession`, `debugEvents`, `skipGitRepoCheck`, `webSearchEnabled`) now
  throws `InputValidationError` naming the driver and the option when it is
  set to anything but `true` or `false`. Before, the driver read the value as
  truthy, so an untyped host that passed the string `"false"` (an env var, a
  JSON file) turned the escape hatch ON.
- **Unknown options are refused where a typo drops a host limit** (`ExternalAgentWorkflowFactory`
  and `FileSystemWorkflowCheckpointStore`, both new in 0.7.0; see
  [Unknown options](./docs/external-agent-isolation.md#unknown-options)):
  - `new ExternalAgentWorkflowFactory(...)` throws `WorkflowAgentFactoryError`
    `WORKFLOW_AGENT_INVALID_REQUEST` for an unknown top-level option (for
    example `allowFullAccess`, which belongs under `policy`) or an unknown
    `limits` key (for example `maxTurnz`). The message names the key.
  - `new FileSystemWorkflowCheckpointStore(...)` and
    `FileSystemWorkflowCheckpointProvider` throw `WorkflowError`
    `WORKFLOW_DEFINITION_INVALID` (`unknown checkpoint store option: <key>`)
    for an option that is not `root`, `lockTimeoutMs`, `lockRetryMs`, `signal`
    or `maxCheckpointBytes` (the provider also takes `operationTimeoutMs`,
    `retry` and `onOperation`). A misspelled `maxCheckpointBytes` or
    `lockTimeoutMs` used to keep the default silently.

### Security

- **A child process cannot set the bridge's `customMetadata` keys.** The
  `metadata` of a bridge-shaped stdout line (`output`, `tool_call`,
  `tool_result`) now lands under `customMetadata.childMetadata` only
  (`ClaudeCliDriver`, `CodexCliDriver` and `SubprocessJsonlDriver.parseLine`),
  so a child can no longer forge or shadow `costUsd`, `externalAgentModel`,
  `externalAgentTools`, `title`, `externalAgent` or any other key the bridge
  writes; read a child's own keys from `customMetadata.childMetadata` (the key
  is exported as `EXTERNAL_AGENT_CHILD_METADATA_KEY` from
  `adk-llm-bridge/agents`).

- `SubprocessJsonlDriver.parseLine` now ignores child-emitted `started`,
  `state_delta`, `completed` and transport-envelope lines, returning an empty
  `output` event with none of the child payload. Its event return type stays
  unchanged and subclass read loops continue without throwing on those lines.
  `ExternalAgent` recognizes the internal placeholder by identity and skips
  it before delegation, tracing or ADK processing, so it creates no message,
  turn completion or Workflow node output. Legitimate empty outputs still
  pass through. Other
  recognized event records keep their fields unchanged, including
  `turnComplete`, except `metadata`: a JSON object moves under
  `childMetadata` (`EXTERNAL_AGENT_CHILD_METADATA_KEY`) and any other value
  is dropped. Subclasses yield driver-owned events from their own `run` instead. Codex's
  internal transport envelopes use a private symbol and cannot be forged
  through child JSON stdout.

- **A Claude agent under `allowedPaths` can read its own large tool
  outputs.** Claude Code saves a tool output too large to return inline to
  the session's `tool-results` directory and tells the model to `Read` it;
  the path guard denied that read, so the agent lost its own command output.
  `ClaudeAgentSdkDriver` now lets through `Read` of a file in the
  `tool-results` directory of the session the run started, derived from the
  runtime (session id from `system/init`, transcript path from the hook
  input, config directory from the child environment), never from the
  model. Writes there, other tools, and other sessions' directories stay
  denied; anything that does not match exactly fails closed.
- **A shell tool named in any case gets the no-network sandbox.** Claude Code
  matches built-in tool names case-insensitively, but the Claude drivers
  checked for a shell by exact name, so `tools: ["bash"]` (or `"BASH"`,
  `"powershell"`) ran shell commands without the sandbox while the network was
  off. Built-in names in `tools` are now passed on in their canonical
  spelling (`bash` becomes `Bash`, duplicates collapse), and every check sees
  that spelling.
- **`SqliteSessionStore` refuses an unsafe database path.** A symlink at the
  path (dangling or not) is refused instead of followed, a new file is
  `0600` whatever the umask, and the store refuses a file owned by another
  user or a directory owned by another user (root excepted) or writable by
  others without the sticky bit, with the new `SESSION_STORE_UNSAFE_PATH`.
  An existing directory or file is not re-moded.
- **The SDK drivers no longer run a `claude` or `codex` binary from the run's
  working directory.** `ClaudeAgentSdkDriver` and `CodexSdkDriver` searched
  `<workingDirectory>/node_modules` for the runtime binary before the bridge's
  own install. The agent can write its working directory, so a binary left
  there by one run would start the next run outside the runtime's sandbox.
  The lookup now skips every candidate whose real path (symlinks resolved) is
  at or under a directory the agent may write: the run's `workingDirectory`
  (the process directory when it is unset, the default setup) and its
  `allowedPaths`. That covers `PATH` entries such as the `node_modules/.bin`
  a package-manager script adds, `executableSearchPaths`, and the bridge's
  own install when it lies inside the workspace. `CodexSdkDriver` with the
  network off refuses with `MISSING_BINARY` instead of listing MCP servers
  through a bare `codex` on `PATH`. Explicit paths (`CLAUDE_CODE_EXECUTABLE`,
  `CODEX_EXECUTABLE`, `pathToClaudeCodeExecutable`, `codexPathOverride`) are
  used as given; set one if the only copy lives in the workspace. When the
  bridge finds nothing, the SDK still falls back to the binary bundled with
  its own install, so a host installed inside a workspace the agent can
  write remains exposed: install it outside, give the run another
  `workingDirectory`, or turn on `strictBinaryResolution` to refuse such
  runs.
- **The CLI drivers no longer start a `claude` or `codex` from the
  run's working directory.** `ClaudeCliDriver` and `CodexCliDriver` started a bare `command` through the child's `PATH`,
  which under `npm run` / `bun run` starts with `<cwd>/node_modules/.bin`, so
  with the default `workingDirectory` a binary the agent planted there ran
  on the host the next run. With the built-in spawn a bare `command` is now
  resolved to an absolute path, skipping every `PATH` entry whose real path
  is at or under the run's `workingDirectory` (the process directory when it
  is unset) or `allowedPaths`, and every relative or empty entry; the Codex
  MCP listing uses the same path. When nothing is left the run ends with
  `MISSING_BINARY`. A `command` with a path separator and a custom `spawn`
  get `command` as given.
- **A prompt cannot set CLI flags or run a CLI subcommand.** `CodexCliDriver`
  and `ClaudeCliDriver` passed the prompt as a bare argument, so a user
  message such as `--dangerously-skip-permissions` (Claude) or
  `--dangerously-bypass-approvals-and-sandbox` (Codex) was parsed as a flag.
  `CodexCliDriver` now passes `--` before the prompt. `ClaudeCliDriver` writes
  the prompt to `claude -p --input-format text` on stdin and passes no prompt
  argument, because Claude Code runs a subcommand named by its first operand
  even after `--` (a prompt of `update` ran `claude update`).
- **Driver `args` cannot override the policy flags.** `ClaudeCliDriver` and
  `CodexCliDriver` append `args` after the flags they set from the permission
  policy and isolation, so an entry such as `--permission-mode
  bypassPermissions`, `--settings`, `--mcp-config` (Claude) or
  `-c sandbox_workspace_write.network_access=true`, `--sandbox`, `--profile`
  (Codex) could undo them. Such an entry now makes the constructor throw an
  `ExternalAgentPolicyError` with code `EXTERNAL_AGENT_OPTION_UNSUPPORTED`,
  unless the driver is built with `allowPolicyOverrideArgs: true`. A non-string
  `args` entry throws `InputValidationError`. Checked against the real CLIs
  (Claude Code 2.1.322, codex-cli 0.167.2), the list also refuses flags that
  widen the run another way: Claude `--agents`/`--agent` (subagents with their
  own tools and permission mode), `--plugin-url`, `--permission-prompts`,
  `--worktree`/`-w`, `--remote-control`, `--cloud`, `--teleport`,
  `--environment`; Codex `--approve-for-me` (and its hidden alias
  `--not-so-yolo`), `--dangerously-bypass-hook-trust`, `--ignore-rules`
  (it drops the execpolicy rules), `--worktree` and `-c` overrides of
  `approvals_reviewer`, `default_permissions`, `permissions` and `agents`.
  One-letter flag clusters (`-pw`, `-hs danger-full-access`) are split
  before the match. A test pins the CLI versions the list was reviewed
  against. `CodexCliDriver` also refuses a positional word in `args` (an
  entry that is not an option or an option's value, `-` and `--`): `codex
  exec` would read it as a subcommand (`review`, `resume`, `fork`, `help`) or as
  the prompt. Repeat `-i` for several images.
- **`CodexSdkDriver` refuses a thread id that starts with `-`.** The SDK
  passes the id to resume as its own argv entry after `resume`, where codex
  reads `-`-prefixed entries as options, so an id from session state such as
  `--dangerously-bypass-approvals-and-sandbox` would have changed the run's
  policy. Such an id now ends the run with `EXTERNAL_AGENT_OPTION_UNSUPPORTED`
  before anything starts.
- **Codex runs pin the approvals reviewer.** `approvals_reviewer =
  "auto_review"` in `~/.codex/config.toml` turned the CLI's `--ask-for-approval
  never` into `on-request` with a model reviewer, which could approve a
  command outside the sandbox. Both Codex drivers now pass
  `-c approvals_reviewer="user"` outside `full-access`.
- **Dangling symlinks no longer pass the path guard.** A link inside an
  allowed root whose target does not exist yet was compared by its own path,
  so a write through it could land outside the root. The guard now follows
  such links (and denies a symlink loop).
- **`ClaudeAgentSdkDriver` keeps `workspace-write` inside `allowedPaths`.**
  `workspace-write` runs as `acceptEdits`, which approves edits inside the
  working directory without asking, and the Bash sandbox let commands write
  anywhere under the working directory. An agent with
  `allowedPaths: ["<repo>/lib/data"]` in `<repo>` could write `<repo>/app/...`
  with Write and `<repo>/components/...` with Bash. A `PreToolUse` hook now
  runs the path guard on every tool call (Write, Edit, MultiEdit,
  NotebookEdit and the rest), in every permission mode, and the sandbox may
  write only to the allowed roots and the temp directories it always keeps
  writable (below). Claude Code always lets the sandbox write
  to the working directory, so with a shell tool on offer a run whose working
  directory is outside `allowedPaths`, or whose shell runs unsandboxed
  (`allowNetwork: true`, `allowUnsandboxedShell`), is refused with
  `EXTERNAL_AGENT_PATHS_UNENFORCEABLE`. So is a run with `inheritHostConfig:
  true` (host settings merge into the sandbox's writable paths) or whose
  working directory or allowed roots lie in a temp directory the sandbox
  always keeps writable (`/tmp`, the host temp directory, `TMPDIR`). `Glob`
  and `Grep` without a search path, and any relative glob without one (such
  as a `read_many_files` `include`), are checked against the working
  directory. The sandbox confines Bash writes, not reads.
- **The workflow agent factory resolves symlinks before checking roots.**
  `workingDirectory` and `allowedPaths` were checked against
  `workingDirectoryRoots` by lexical path, so a symlink inside a root could
  point outside it. Both sides are now compared as real paths.
- **No polynomial-time regular expressions on caller input.** The
  `errorPrefix` check and the trailing-whitespace trim of a flattened prompt
  backtracked on long runs of `0` or spaces (CodeQL
  `js/polynomial-redos`). They now run in linear time, with the same results.
- **Read-only Claude agents cannot use host MCP tools.** With
  `inheritHostConfig: true`, a host MCP tool that host settings pre-approve
  ran without a prompt, so a `read-only` agent could write through it.
  `ClaudeCliDriver` now always denies `mcp__*` under `read-only`, and
  `ClaudeAgentSdkDriver` adds a `PreToolUse` hook that denies every MCP tool
  except the bridge's own. A `read-only` agent with `requiredMcpServers`
  cannot call those servers' tools. The same denial now applies with
  `inheritHostConfig: true` in `ask`, `workspace-write` and `full-access`
  whenever the policy does not set `allowNetwork: true`: a host MCP server
  runs outside the shell sandbox, so its tools (pre-approved ones too) would
  have reached the network. Set `allowNetwork: true` to use them.
- **AI Gateway no longer sends an OpenAI key to Vercel.** With only
  `OPENAI_API_KEY` set, the gateway sent that key to `ai-gateway.vercel.sh`, a
  host it was not issued for (and `OPENAI_BASE_URL` could redirect gateway
  traffic). Each provider now reads only its own environment variables. The
  OpenAI SDK's own defaults are off for every provider except OpenAI:
  `OPENAI_ORG_ID` / `OPENAI_PROJECT_ID` no longer reach AI Gateway, OpenRouter,
  xAI or custom endpoints as `OpenAI-Organization` / `OpenAI-Project` headers,
  and `OPENAI_ADMIN_KEY` / `OPENAI_WEBHOOK_SECRET` are never read. A
  manually configured `OpenAICompatibleLlm` without `baseURL` throws
  `InputValidationError` instead of using `OPENAI_BASE_URL`.
- **Permission inheritance:** an agent's effective policy is the intersection
  of its own policy and the one it inherits. This holds through ADK
  Sequential/Parallel/Loop agents, `LlmAgent` transfer, `clone()`, ADK
  `Workflow` edges, `runNode`, `NodeTool`, workflow steps, nested gateways,
  state-writing tools and the separate dist bundles. A nested `ExternalAgent`
  never runs wider than the `ExternalAgent`s above it, even when ADK resumes it
  directly. Policies inherited through a session, and the effective policy
  derived from them, are deep-frozen, and the policy registry rejects
  look-alike objects. ADK `AgentTool` still starts a new permission
  chain (documented).
- **Confirmations (human in the loop):**
  - a confirmation never widens the effective policy;
  - `read-only` is never confirmable;
  - paths are normalized and symlink-resolved, and file-tool inputs are
    checked against `allowedPaths`;
  - an answer is bound to its exact call and cannot be replayed.
- In `read-only` mode, a toolset that fails to list its tools is skipped
  instead of being exposed unfiltered.
- `settingSources: []` did not isolate `ClaudeAgent`: the Claude Code CLI still
  loaded its full default tool set, and on a subscription login claude.ai
  connectors could reach the agent through ToolSearch, which put unrelated
  instructions in the agent's context. The Claude Agent SDK driver now passes
  an explicit `tools` list, `strictMcpConfig: true`, `skills: []` and
  `disableClaudeAiConnectors` (see Breaking). `ClaudeCliDriver` is isolated
  the same way through its flags.
- `ExternalAgent` ancestors are detected by a `Symbol.for` brand instead of
  `instanceof`, so a duplicated install or a bundle split can no longer skip an
  ancestor's policy. An ancestor's policy is read through a frozen, validated
  reader; an unreadable policy counts as `ask`.
- **No message content on spans unless you ask for it.** Unless
  `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT` is `SPAN_ONLY` or
  `SPAN_AND_EVENT`, the bridge's spans carry no prompts, model output, tool
  arguments or results, not even in span names or
  `gcp.vertex.agent.event_title`. Before, they carried them by default.
  `ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS=true` no longer turns capture on (see
  Changed).
- Dynamic scripts have no imports or host globals. Each execution receives a
  fresh QuickJS runtime with CPU, memory, stack, source, message, and step
  limits; ADK work runs outside the VM through a JSON generator/yield protocol.
- Both Claude drivers check the tools and MCP servers the runtime reports at
  start, and every tool the model is about to use. Anything outside the
  configured set ends the run with the non-recoverable error
  `EXTERNAL_AGENT_ISOLATION_VIOLATED`, unless `inheritHostConfig` is set. An
  outside tool is denied before it runs in every permission mode (a
  `PreToolUse` hook in `ClaudeAgentSdkDriver`, a `permissions.deny` rule for
  MCP tools in `ClaudeCliDriver`); the bridge's own tools are matched by their
  registered names. A host admin or managed policy that adds tools or
  connectors, at start or later, no longer goes unnoticed. On
  `ClaudeAgentSdkDriver` a call to a tool the model was not offered, which the
  runtime refuses without running, is reported on its `tool_result` event
  (`metadata.isolation: "EXTERNAL_AGENT_TOOL_NOT_OFFERED"`, new export
  `EXTERNAL_AGENT_TOOL_NOT_OFFERED`) and the run goes on; the third one in a
  run stops it.
- Network is off unless the policy sets `allowNetwork: true`; an unset
  `allowNetwork`, or no policy, is `false`. Keeping it off covers shell
  commands and MCP tools. Claude agents run
  Bash in the Claude Code sandbox with every host denied, in every permission
  mode. The confirmation guard denies MCP tools of other servers and shell
  calls that are not sandboxed, before the approver sees them.
- Without `allowNetwork: true`, `CodexCliDriver` and `CodexSdkDriver` turn off
  every MCP server in the host's Codex config (they run outside the Codex
  sandbox). The servers are listed with `codex mcp list --json`, using the same
  npm-installed binary and `PATH` as the SDK; if the listing fails, or a
  prebuilt `sdk` client is passed, the run is refused with
  `EXTERNAL_AGENT_NETWORK_UNENFORCEABLE` (opt in with
  `allowUnenforcedNetwork: true`). New option `listMcpServers`.
- `CodexCliDriver` pins `sandbox_workspace_write.network_access` and
  `web_search` to the policy, and `CodexSdkDriver` disables network access and
  web search unless `allowNetwork: true`, so a host `config.toml` cannot widen
  them.
- The confirmation path guard checks the path arguments of file tools of every
  runtime (Claude Code, Codex and other known names, nested file changes,
  `apply_patch` file headers), and the base of globs that leave the working
  directory (`Glob`, `Grep`'s `glob`, and the known `glob` and `read_many_files`),
  including brace alternatives and globs relative to the tool's own search
  root (`path`, `dir_path`). Its denial is final: it runs before the approver
  and the ADK confirmation, and no approval overrides it. It does not check
  paths inside shell commands; those rely on the runtime sandbox or the
  `read-only` mode. `PermissionRequest` gains `networkSandbox`.
- `WorkflowControlPlane` no longer serves `execution.*`, `artifact.*` and
  `integration.validate` without a host-authenticated actor unless
  `trustedHostMode` is on. With an actor, these operations are limited to the
  actor's execution; `execution.*` also requires an actor that is not bound to
  a task, and `artifact.put` / `integration.validate` the actor's task when it
  has one. `execution.list` needs `trustedHostMode`.
- The control plane no longer lets one execution use or probe another's
  artifacts. Artifacts are keyed by execution, so another execution can
  neither take an id nor learn that it is used; `artifact.get` for another
  execution returns `undefined` without reading the store, an artifact of
  another execution that a store returns is dropped from `artifact.get` and
  `artifact.list`, and `IntegrationGate` reports another execution's
  artifact like a missing one.
- The Git repository mutation lock can no longer be held by two processes:
  it is published atomically, a dead owner's lock is retired under a
  token-keyed name, and a lock with an unreadable owner is never taken over.
- Git subprocesses ignore `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` and
  related variables inherited from the host, the pathspec variables
  (`GIT_GLOB_PATHSPECS`, `GIT_NOGLOB_PATHSPECS`, `GIT_ICASE_PATHSPECS`), hook
  quarantine (`GIT_QUARANTINE_PATH`) and history rewrites
  (`GIT_REPLACE_REF_BASE`, `GIT_GRAFT_FILE`, `GIT_SHALLOW_FILE`); they run
  with `GIT_NO_REPLACE_OBJECTS=1` and treat paths as literal pathspecs.
- Orchestration messages, plans and state, and the in-memory execution, task,
  event and mailbox stores, validate and store one frozen snapshot, so a getter
  or proxy can no longer pass validation with one value and be stored with
  another.
- Script workflows can no longer crash the host or alter host messages by
  replacing `JSON` or generator methods; malformed turns and operations with
  unknown fields fail with `WORKFLOW_SCRIPT_INVALID`. The sandbox checks that
  the compiled factory is a generator function and drives every turn with the
  generator `next` captured before guest code runs, so a forged factory or
  iterator fails with `WORKFLOW_SCRIPT_INVALID`.
- Codex image attachments are written to a private per-run temporary
  directory (mode 0700) with exclusive, owner-only files, and the directory is
  removed when the run ends, including on error and abort. Before, they used a
  predictable shared path that concurrent runs overwrote and that followed
  pre-planted symbolic links.
- A delegated agent's `allowedPaths` are intersected by containment on
  canonical paths (`["/repo"]` with `["/repo/src"]` gives `["/repo/src"]`; it
  gave `[]`). Both sides' roots stay as `pathBounds`, and the guard resolves
  and checks them on every request, so a symlink created or retargeted after
  delegation, or `..`, cannot leave a parent root. A delegated agent no longer
  resolves its parent's relative roots against its own working directory.
- A credential provider that returns an unsupported credential `kind` no
  longer lets the run fall back to the runtime's own login: the credential is
  read once into a frozen copy, and `""`, `"ENV"`, a missing kind or a
  malformed `env` end the turn with `EXTERNAL_AGENT_CREDENTIAL_UNSUPPORTED`
  before the driver starts.
- **Isolated Claude runs turn Claude Code auto-memory off.**
  `ClaudeAgentSdkDriver` and `ClaudeCliDriver` pass `autoMemoryEnabled: false`
  in the flag settings when they isolate, so the agent is no longer told to
  read or write the host's `~/.claude/projects/.../memory/` directory.
  `inheritHostConfig: true` keeps the host's setting. Known limit: Claude Code
  still adds the signed-in account's email to isolated sessions; no SDK option
  or documented setting removes it.
- **The Claude SDK `PreToolUse` hooks deny a call with no tool name.** The
  isolation hook and the read-only MCP hook used to allow it; under isolation
  the run now stops with `EXTERNAL_AGENT_ISOLATION_VIOLATED`. The hook's
  violation message quotes tool names, like the per-message check.

### Added

- **External agents** (`adk-llm-bridge/agents`). Wraps full external coding
  agents as native ADK agents, keeping multi-agent orchestration, tool calling
  and streaming: Anthropic Claude through the Claude Agent SDK or the `claude`
  CLI (`ClaudeAgent`), OpenAI Codex through the Codex SDK or CLI
  (`CodexAgent`), and fx (`FxAgent`). It includes a driver abstraction (SDK,
  CLI and subprocess modes), credential providers, permission-policy mapping,
  runtime sessions, a tool gateway and a native ADK event stream
  (`ExternalAgentEvent`). New examples: `basic-agent-claude`,
  `basic-agent-codex`, `codex-workflow` and the combined `external-agents`
  showcase. A Gemini CLI external agent is not included; use Antigravity or
  Gemini models through ADK. See [External agents](./README.md#external-agents)
  and [Migrating to 0.7.0](./docs/migration-0.7.md#6-external-agents-adk-llm-bridgeagents).
- **Claude sessions on ADK artifacts (experimental).** `adkArtifactSessionStore()`
  from the new `adk-llm-bridge/agents/session-store/adk-artifacts` subpath keeps
  Claude transcripts in the ADK artifact service of the run (in-memory, file or
  GCS), scoped to the ADK session, with no extra database. `sessionStore` on
  `ClaudeAgentSdkDriver` (and `driverOptions` of `ClaudeAgent`) now also takes a
  `SessionStoreFactory` (type exported from `adk-llm-bridge/agents`), called once
  per run with the invocation context. A run whose context has no artifact
  service ends before the SDK starts with the new non-recoverable
  `CLAUDE_SESSION_STORE_UNAVAILABLE` event (exported from
  `adk-llm-bridge/agents`). `ClaudeCliDriver` still refuses any `sessionStore`.
  See [Persisting Claude sessions](./docs/claude-session-store.md#adk-artifacts).
- **Cost of gateway model calls.** The cost a provider reports on a call (AI
  Gateway and OpenRouter `usage.cost`, streaming and not) is in
  `customMetadata.costUsd`, and `customMetadata.costSource` names the field it
  came from (`cost`, `cost+upstream` or `market_cost`). A BYOK gateway key
  reports `cost: 0`: `costUsd` then adds `cost_details.upstream_inference_cost`
  when that is positive, otherwise it is the gateway's `market_cost`, also
  kept as `marketCostUsd`. A call that is not BYOK keeps `cost`.
  `AgentInvocationUsage` and `WorkflowStepUsage` gain an optional `costUsd` (a
  sum of the reported values, absent when none was reported, so an
  `ExternalAgent` step has none), and the model-call span gets
  `adk_llm_bridge.usage.cost_usd`. Before, a run's cost counted only the
  external agents. See [Prompt caching](./docs/prompt-caching.md#reading-the-cache-usage).
- **`agentKind` on workflow step events and spans.** `step_started` and
  `step_completed` carry `agentKind: "llm" | "external" | "host" | "workflow"`
  (`WorkflowAgentKind`), derived from the step's agent before it runs:
  `ExternalAgent` is `external`, `LlmAgent` (subclasses included) is `llm`, the
  bridge's workflow agents and ADK's `Workflow`, `SequentialAgent`,
  `ParallelAgent` and `LoopAgent` are `workflow`, and any other `BaseAgent` is
  `host`. The same value is the span attribute
  `gcp.vertex.agent.agent_kind`, always on the step's parent `execute_node` span
  and on `invoke_agent` only for
  `ExternalAgent` runs: ADK creates the `invoke_agent` span of `llm`,
  `workflow` and `host` agents privately in `BaseAgent.runAsync`, and the bridge
  has no hook inside it. Additive: events recorded before this have no
  `agentKind` and are still valid. See
  [Which agent ran a step](./docs/workflow-orchestration.md#which-agent-ran-a-step).
- **Prompt caching for Anthropic models** (see [Prompt caching](./docs/prompt-caching.md)):
  a `promptCaching` option, `boolean | { ttl?: "5m" | "1h" }`, on `AnthropicProviderConfig`,
  `AIGatewayProviderConfig` and `OpenRouterProviderConfig`, and on their register options.
  - cache writes are reported in `customMetadata.cacheCreationTokenCount` (Anthropic,
    AI Gateway, OpenRouter, `ExternalAgent`) and on the model-call span as
    `gen_ai.usage.cache_creation.input_tokens`; reads also set
    `gen_ai.usage.cache_read.input_tokens`;
  - `AgentInvocationUsage.cacheCreationTokens` and `WorkflowStepUsage.cacheCreationTokens`
    (optional, absent when no provider reported a write; old checkpoints still load).
- Claude drivers: `smallFastModel` pins the runtime's small/fast model
  (`ANTHROPIC_SMALL_FAST_MODEL`: WebFetch page processing, tool summaries,
  titles, ...); the driver sets it after the model environment check, so a host
  cannot forward the variable. It is required, as a full model id, with
  `requireExplicitModel`. Runs report every model they billed
  (`externalAgentModel.used`, from `usage.byModel`, or from `completed.model`
  for a trusted driver with one billed model) and the ones nobody requested
  (`unexpected`, with an `UNEXPECTED_MODEL` warning under
  `requireExplicitModel`), on events, spans and workflow steps
  (`result.models.used`, `unexpected`). The workflow factory takes
  `config.smallFastModel`. `ExternalAgentDriver` gains the optional members
  `smallFastModel` and `requireExplicitModel`, and `completed` gains
  `modelFromInit`. See
  [The small/fast model](docs/external-agent-isolation.md#the-smallfast-model-claude).
- Workflow replay records the model each step's agent requested (`model.requested`
  on the checkpoint step) and reports a change on a replayed or resumed step: a
  `step_model_changed` event and a `WORKFLOW_STEP_MODEL_CHANGED` warning.
  `replay.modelChange: "mismatch"` makes it a `WORKFLOW_STEP_MISMATCH` instead
  (both models must be known). A saved step without a record is not compared;
  the turn logs one `WORKFLOW_STEP_MODEL_UNRECORDED` with the count. See
  [Model and input changes on replayed steps](docs/workflow-durability.md#model-and-input-changes-on-replayed-steps).
- `WORKFLOW_STEP_MISMATCH` details gain `mismatch` (the differing parts). An
  input mismatch also gives the host a hint (input lengths and the first
  differing window of the canonical input, with a structural path, never
  input text) through `replay.onStepMismatch` or a
  `WORKFLOW_STEP_MISMATCH_HINT` warning, and never in events, the persisted
  error or the checkpoint. It comes from a per-step input fingerprint
  (`inputLength`, `inputDigest`); `replay.inputDigest: false` turns that off.
  The new `workflowStepInputCanonicalForm()` returns the text the window
  refers to. The residual of the fingerprint is documented in the durability
  guide.
- `replay.acceptChanges`: host-approved input or model changes for completed
  steps, so a relaunch keeps a step's saved result after a known-equivalent
  change. Each entry is bound to the execution, the step and the exact saved
  and current values, with a reason; entries are checked against the
  checkpoint before any step runs (`WORKFLOW_REPLAY_ACCEPTANCE_INVALID`, never
  saved) and applied in one save with an audit entry on the step
  (`acceptances`, `step_change_accepted`, `WORKFLOW_REPLAY_CHANGE_ACCEPTED`).
  A relaunch with the same entry is a no-op. `parseWorkflowReplayAcceptances()`
  validates an operator file. Acceptances must come from a host-only source,
  never a file an agent can write; see
  [Accepting a known-equivalent change](docs/workflow-durability.md#accepting-a-known-equivalent-change).
- **Host MCP servers for isolated Claude agents** (`@experimental`, see
  [Host MCP servers and secrets](docs/external-agent-isolation.md#host-mcp-servers-and-secrets)).
  `ClaudeAgentSdkDriverConfig.mcpServers` declares `http`, `sse` and `stdio`
  servers, each with a per-server `tools` allowlist and secret references
  for headers and env (`{ resolve }`, recommended, or `{ env }`; plain
  values are `{ public }`). Secrets are delivered to Claude Code over its
  control channel, never on its command line, environment, prompt, events
  or spans, and echoed secrets are redacted before the model sees tool
  output. With a declared secret, Claude Code keeps no session transcript
  on disk (`persistSession: false`), where a raw echo would land: such an
  agent resumes nothing, and `sessionStore`, `resumeSessionId` and
  `runtimeSession.id` are refused. A large tool result stays inline too:
  the driver picks the session id and reserves the session's folder path,
  so Claude Code cannot save it under `tool-results/`
  ([Large tool results](docs/external-agent-isolation.md#large-tool-results)).
  Other runtimes keep transcripts in host
  directories the bridge does not own (see
  [Transcripts on disk](docs/external-agent-isolation.md#transcripts-on-disk)).
  Without `allowNetwork: true`, only loopback IP-literal servers and
  host stdio servers are accepted. `requiredMcpServers` can name them, and
  `mcpConnectTimeoutMs` bounds the wait. `selectMcpServers` resolves a run
  plan's MCP grant. New codes: `EXTERNAL_AGENT_MCP_SERVER_INVALID`,
  `EXTERNAL_AGENT_MCP_SECRET_LITERAL`,
  `EXTERNAL_AGENT_MCP_SERVER_NETWORK_REQUIRED`,
  `EXTERNAL_AGENT_MCP_STDIO_UNSAFE`,
  `EXTERNAL_AGENT_MCP_SECRET_UNENFORCEABLE`,
  `EXTERNAL_AGENT_MCP_SECRET_UNRESOLVED`,
  `EXTERNAL_AGENT_MCP_PROVIDER_UNKNOWN` and the recoverable event code
  `EXTERNAL_AGENT_MCP_SERVER_UNAVAILABLE`.
- `readOnly: true` on a declared server with a `tools` list lets those tools
  run under `read-only`.
- MCP tool calls carry `metadata.mcp` (`server`, `tool`) and the result
  `durationMs` (Claude Agent SDK; the Codex SDK driver adds `metadata.mcp`);
  tool spans carry `gcp.vertex.agent.external_agent.mcp_server`.
- **Opt-in strict binary resolution for the SDK drivers.**
  `ClaudeAgentSdkDriver` and `CodexSdkDriver` take `strictBinaryResolution`
  (default `false`, behaviour unchanged). When it is on, no explicit path is
  set and the lookup finds no binary outside the workspace, the run is
  refused with `MISSING_BINARY` instead of letting the SDK fall back to its
  bundled binary, if the bridge's install, the SDK package or the package
  holding its binary overlaps the run's `workingDirectory` or
  `allowedPaths` (at or under one, or containing one), or the SDK package
  cannot be located. An SDK module the host injects is not inspected. `CodexSdkDriver`
  throws `EXTERNAL_AGENT_OPTION_UNSUPPORTED` for the option with a prebuilt
  `sdk` client. It narrows the bundled-binary residual, it does not close
  it: the agent can still edit the installed JavaScript. See
  [Strict binary resolution](docs/external-agent-isolation.md#strict-binary-resolution).
- `QUICKJS_MAX_STACK_BYTES` (32768) from `adk-llm-bridge/workflows`, the largest
  `stackBytes` the bundled script runtime accepts. `WorkflowScriptRuntime` has an
  optional `validateLimits(limits)`; `ScriptWorkflowAgent` calls it when it is
  built, so a `stackBytes` above the maximum throws `WORKFLOW_DEFINITION_INVALID`
  at construction, not at the first run.
- Workflow factory `config.model`: `ExternalAgentWorkflowFactory` forwards it
  to the driver as the `model` option, checks it as applied
  (`WORKFLOW_AGENT_MODEL_NOT_APPLIED`: nothing is registered when the driver
  does not keep exactly that id) and records it in the agent descriptor. The
  revision leaves out the top-level `config.model`, so an agent keeps its
  revision whatever model it names (see Changed below). With a model, the
  definition's `createDriver` receives `{ model }` (and `requireExplicitModel`)
  where it received no options: a custom definition must merge them into its
  own defaults.
- `requireExplicitModel` on `ExternalAgentWorkflowFactory`: a request without
  `config.model`, or with a router or default alias of a built-in provider id
  (`claude`), fails with `WORKFLOW_AGENT_MODEL_REQUIRED` before
  the driver is created. The option is forwarded to the driver, whose refusal
  is rethrown with the same code and the original as `cause`.
- Run rules `allowedModelsByRole` (keys `architect`, `worker`, `integration`,
  `critic`, `reviewer`) narrow `allowedModels` per role; a merge narrows each
  key. A run spec with a missing, empty or blank agent or reviewer `model`
  reports `RUN_SPEC_MODEL_REQUIRED` (it used to be a generic shape code).
- Run spec model ids may end in one bracket suffix of letters and digits
  (`opus[1m]`, `claude-opus-5-5[1m]`), in lanes, reviewers, `allowedModels`
  and `allowedModelsByRole`; 256 characters in all.
- `model` option on `CodexCliDriver`, sent as
  `--model=<id>` and reported as `gen_ai.request.model`.
- `requireExplicitModel` on every built-in driver: refuses a driver without a
  model or with a router/default alias (`default`, `best`, `opusplan`) with `EXTERNAL_AGENT_MODEL_REQUIRED`.
- `ExternalAgentDriver.reportsResolvedModel` (`true` on the Claude drivers),
  and the policy codes `EXTERNAL_AGENT_MODEL_INVALID`,
  `EXTERNAL_AGENT_MODEL_REQUIRED` and `EXTERNAL_AGENT_MODEL_OVERRIDE`.
- `ExternalAgentStartedEvent.modelRouting` (`"plan-mode"`), for a driver
  whose runtime may route a run's turns to another model than the requested
  one.
- `customMetadata.externalAgentModel` (`ExternalAgentModelInfo`: `requested`,
  `resolved`, `status` of `reported`, `not-reported` or `unsupported`) on an
  external agent run's final event, or its last error event when it has no
  final text, and `modelVersion` on that event when a trusted runtime reported
  the model. Only a driver with `reportsResolvedModel: true` is trusted, and a
  `modelRouting: "plan-mode"` run is always `unsupported`.
- Workflow `step_started.requestedModel`, and `step_completed`
  `result.models` (`requested`, `resolved`, `unknown`) on every step whose
  agent names or reports a model, also on `AgentInvocationResult.models`. A
  Codex step has an empty `resolved` and `unknown: true`, and so does
  a step whose `LlmAgent` inherits its model. Checkpoints written before this
  have no `models` and still load; a malformed `models` is rejected as corrupt.
- **Run spec, `adk-llm-bridge/workflows/spec` (experimental).** Validation,
  planning and the JSON Schema of a lanes job submitted as data: `validateRunSpec`,
  `resolveRunPlan`, `mergeRunRules`, `layerRunSpecLanes`, `runSpecHash` and
  `runSpecJsonSchema`, with documented `RUN_SPEC_*` issue codes (stability
  policy in the doc), the zod schemas, limits and constants listed under
  "Exports" in the doc. The plan carries the effective `deniedPathPatterns`,
  which the host enforces on writes (`run-spec.denied-paths`). Rule sets also
  name the workflows a spec may run
  (`allowedWorkflows`) and the refs it may merge into (`allowedTargetRefs`);
  both are required and an empty list allows nothing. A lane agent may name
  MCP providers by id only (`agent.mcp`, at most 16, unique ignoring case,
  no URL, header, command or token shape), checked against the required rule
  `allowedMcpProviders` (deny by default, intersection on merge;
  `RUN_SPEC_MCP_PROVIDER_NOT_ALLOWED`, `RUN_SPEC_MCP_PROVIDER_DUPLICATE`), and
  an `mcp__` tool name in `tools` must name a granted provider
  (`RUN_SPEC_MCP_TOOL_NOT_GRANTED`); the
  plan lists the grant on each agent and the host resolves ids to servers and
  credentials (`run-spec.mcp-providers`). Needs `zod` >= 4; no
  other subpath changes. Conservative by design: lane ids that differ only in
  case, path segments shaped like Windows 8.3 short names (`GIT~1`) and paths
  deeper than 64 segments are rejected; string lengths count code points, as
  JSON Schema does; schema ids live in a registry of the module, not in zod's
  global one. See [docs/workflow-run-spec.md](./docs/workflow-run-spec.md).
- **Checkpoint size diagnostics.** A `checkpoint_size_limit_exceeded` error
  raised while saving now also carries `details.stepId` (the step whose
  transition triggered the save) and `details.largestContributors` (the five
  largest parts of the checkpoint as `{ path, bytes }`), and its message names
  the step and the sizes. A run emits one typed `checkpoint_size_warning`
  event per checkpoint key once a saved checkpoint reaches 80%
  (`WORKFLOW_CHECKPOINT_SIZE_WARNING_RATIO`) of the store's limit, for stores
  that expose the new optional `WorkflowCheckpointStore.maxCheckpointBytes`
  (both bundled stores do). New `WorkflowCheckpointSizeWarningEvent` and
  `WorkflowCheckpointSizeContributor` types. See "Checkpoint size" in
  docs/workflow-durability.md.
- **Checkpoints store a step's text once.** A completed step whose `content`
  is exactly `{ role: "model", parts: [{ text: output }] }` is stored with
  `contentFromOutput: true` instead of `content`, and `content` is rebuilt
  from `output` on replay, so text-heavy checkpoints are about half the size
  and a replayed step returns the same result. Other `content` is stored as
  is. Checkpoints written by earlier 0.7.0 builds load unchanged and are
  compacted on their next save. Read stored results with the new
  `workflowStepResultFromCheckpoint()`; new `WorkflowCheckpointStepResultV1`
  type. See "How a step's text is stored" in docs/workflow-durability.md.
- **`ExternalAgentPermissionPolicy.readPaths`: read wider than you write.**
  Extra roots for read tools only, on top of `allowedPaths` (which it
  requires). The guard knows an explicit set of read tools (Claude Code
  `Read`, `Glob`, `Grep`, `LS`, `NotebookRead`; the known `read_file`,
  `read_many_files`, `list_directory`, `glob`, `grep`, `grep_search`,
  `search_file_content`). Every other tool, an unknown one included, counts as
  a write and stays inside `allowedPaths`. `ClaudeAgentSdkDriver` approves
  reads there in every mode. It does not pass them as
  `additionalDirectories`, and they never become writable for the sandboxed
  shell. The other drivers refuse such a run with
  `EXTERNAL_AGENT_PATHS_UNENFORCEABLE` unless built with
  `allowUnenforcedPaths: true`. A delegated agent reads only where both it and
  its parent may read. New `readPathBounds` holds the inherited read bounds,
  as `pathBounds` does for writes.
- **`allowLocalBinding` on `ClaudeAgentSdkDriver` and `ClaudeCliDriver`.**
  Opt-in (default `false`) to let shell commands bind loopback ports inside
  the no-network sandbox, for tools such as Turbopack's PostCSS worker or
  test servers. macOS only (Claude Code ignores it on Linux). Remote hosts
  stay denied, but services already listening on loopback ports may become
  reachable, so treat it as network access. The local-port limit of the
  sandbox is now documented.
- **`interpreter` and `entry` on `ClaudeCliDriver` and `CodexCliDriver`**,
  so a CLI that ships as a JavaScript package runs as
  `<interpreter> <entry> <flags>`: on Windows, where the npm `.cmd` shim is
  refused, it runs without a custom `spawn`. Only the native
  Node binary is accepted: the interpreter's real path must be
  `node`/`node.exe` and a native executable (PE, Mach-O thin or fat, ELF,
  checked from the file header), because Bun and version-manager shims, the
  symlink kind (mise, volta) and the script kind (asdf, nodenv), read
  configuration from the agent's working directory. The built-in spawn starts
  the real path it checked. The interpreter itself never starts in the
  agent's working directory: it starts in the entry's directory (host-owned,
  not in a sandbox temp directory), and a fixed `--import` preload changes
  into the workspace before the entry runs, reading the path from
  `ADK_LLM_BRIDGE_AGENT_CWD`, so no shim or interpreter reads configuration
  the agent wrote. The entry and the interpreter are started by the canonical
  paths that were checked, so a symlink through an agent-writable directory
  cannot be re-pointed in between. The interpreter goes through the same lookup
  as `command` (native `.exe`/`.com` only on
  Windows, never `cmd.exe`, no `PATH` entry inside the run's writable roots).
  An entry, or an interpreter path, inside the run's working directory or
  `allowedPaths` (symlinks resolved), or a non-Node interpreter, refuses the
  run with the new `EXTERNAL_AGENT_INTERPRETER_UNSAFE`; a missing entry is `MISSING_BINARY`.
  Codex lists its MCP servers the same way (`CodexMcpListOptions.entry`). The
  Windows CI job runs a fake entry through the native `node.exe` under Bun
  and Node.
- **`resumeReason` (`"interrupted" | "retry"`) on `step_started` events and
  checkpoint step records**, so consumers can tell a resume after an interruption
  from a retry after a failure. Unset on a first attempt and on the
  `step_started` of a waiting step that continues with its answer (same attempt
  number); the step record keeps the reason while it waits. A stored value
  outside the union is rejected. New `WorkflowStepResumeReason` type.
- **Persist Claude sessions (experimental).** `ClaudeAgentSdkDriver` (and
  `ClaudeAgent` through `driverOptions`) takes `sessionStore`, passed to the
  Claude Agent SDK's `query()` on every run, resumes included, so every
  session is mirrored to durable storage and a resume loads it from there.
  `SqliteSessionStore` from the new `adk-llm-bridge/agents/session-store/sqlite`
  subpath keeps transcripts in a SQLite file through the built-in
  `node:sqlite` (Node 22.13+, Bun; no new dependency): uuid-idempotent appends
  in order, a new database file created `0600` (an existing file keeps its
  mode), WAL mode, safe across processes. The
  `SessionStore`, `SessionKey` and `SessionStoreEntry` types are exported from
  `adk-llm-bridge/agents`. A batch the SDK drops after its retries is reported
  as a recoverable `CLAUDE_SESSION_STORE_MIRROR_ERROR` event, and
  `ClaudeCliDriver` refuses a `sessionStore` with the new
  `EXTERNAL_AGENT_OPTION_UNSUPPORTED` code. An entry with an empty `uuid` is
  appended like one without a `uuid`. An entry JSON cannot represent, or whose
  `toJSON()` gives something other than a JSON object, is refused with
  `SESSION_STORE_INVALID_ENTRY`, and an out-of-range `busyTimeoutMs` with the
  new `SESSION_STORE_INVALID_OPTION`. Follows the SDK's `@alpha` contract. See
  `docs/claude-session-store.md`.
- **A warning when parallel steps share a sub-agent.** `ctx.parallel` logs
  `WORKFLOW_PARALLEL_STEPS_SHARE_AGENT` once per run and sub-agent when two
  or more steps name the same sub-agent, which runs them one at a time.
- **Aggregate `usage` on workflow step results.** `step_completed` and
  `step_replayed` results now carry `usage` (`WorkflowStepUsage`: tokens, tool
  calls, and events that reported usage) summed over the successful attempt's
  agent run, including nested workflow agents. Failed attempts that were
  retried and failed steps are not counted. `llmCalls` is one per model
  response for an `LlmAgent` and one per run for an `ExternalAgent` that ends
  with a final response; `cachedTokens` is part of `promptTokens`. Cost is not
  computed. `usage` is absent from checkpoints written by 0.7.0 pre-release builds.
  `AgentInvocationResult` gains `usage`, and `AgentInvocationUsage` and
  `WorkflowStepUsage` are exported from `adk-llm-bridge/workflows`.
- **`ExternalAgentConfig.beforeToolCallback` and `afterToolCallback`** for
  bridged ADK tools, with the same types and order as on `LlmAgent` (after the
  plugins' callbacks).
- **`AdkToolExecutionResult` status `"pending"`** (with `pending.functionCallId`
  and `pending.toolName`) for a long-running tool that returned no result, and
  error codes `CALLBACK_FAILED` and `CREDENTIAL_REQUIRED` in
  `AdkToolErrorCode`, with `AdkToolActions.requestedAuthConfigs`. Code that
  switches over `status` or `AdkToolErrorCode` exhaustively must handle them.
- **Error codes `EXTERNAL_AGENT_CONFIRMATION_UNUSED`,
  `EXTERNAL_AGENT_TOOL_CREDENTIAL_REQUIRED` and
  `EXTERNAL_AGENT_TOOL_RESULT_TOO_LARGE`**, exported from
  `adk-llm-bridge/agents`.
- **`ClaudeCliDriver` options `model`, `maxTurns` and `systemPrompt`**
  (`--model`, `--max-turns`, `--system-prompt`), as on `ClaudeAgentSdkDriver`.
  `model` is reported as `gen_ai.request.model`.
- **External agent usage and model:** `ExternalAgentStartedEvent.model` and
  `ExternalAgentCompletedEvent.{model, usage, numTurns, durationMs}` (new
  `ExternalAgentUsage` type), filled by the Claude SDK and CLI drivers and,
  for usage only, the Codex SDK and CLI drivers. Run tokens (including cache
  read and creation), cost and turns go on the agent's `invoke_agent` span
  (`gen_ai.usage.*`, `gcp.vertex.agent.external_agent.*`), and the run's final
  text event carries `usageMetadata` (`promptTokenCount` includes cache
  tokens). On a resumed Claude Agent SDK session the driver reports this
  run's usage and cost: it subtracts the previous result of the same session
  and marks the usage `scope: "run"`. The baseline is kept in memory (the last
  256 sessions). When there is none, or a counter went down, the run reports
  the session total, marked `scope: "session"`. That happens on the first run
  of a session resumed from outside the driver instance (restart, another
  replica, `resumeSessionId`, `runtimeSession.id`) and on a `forkSession` run.
  `ExternalAgentUsage.scope` is the new field; the final ADK event carries it
  as `customMetadata.externalAgentUsageScope`. The Claude CLI driver never
  resumes, so its usage is `scope: "run"`.
- **External agent tool calls:** the Claude SDK and Codex drivers emit
  `tool_call`/`tool_result` events for the runtime's own tools
  (`metadata.builtin: true`). They appear as function call and response
  events (`customMetadata.builtin: true`) and as `execute_tool <name>` spans;
  the content capture rules apply to the spans. The results are stored in the
  session as they are (a `Read` result holds the file content). Codex
  `file_change` and `web_search` items are now reported, and the Codex command
  result includes its output.
- `ClaudeAgentSdkDriverConfig.tools` and `.inheritHostConfig`,
  `DEFAULT_CLAUDE_SDK_TOOLS`, and `model` getters on `ClaudeAgentSdkDriver` and
  `CodexSdkDriver`.
- **First-class workflows** (`adk-llm-bridge/workflows`) as native ADK
  `BaseAgent` implementations:
  - `WorkflowAgent` for trusted TypeScript handlers.
  - `ScriptWorkflowAgent` for dynamic synchronous-generator scripts in a
    bounded QuickJS VM.
  - Sequential and bounded-parallel agent steps, ordered results, retries,
    fail-fast/all-settled behavior, cancellation, timeouts, and normalized
    workflow lifecycle events.
  - Durable checkpoints through ADK session `stateDelta`, with injectable
    stores, stable execution IDs, crash-safe replay, and explicit
    input/version/step/source mismatch protection.
  - Human-in-the-loop steps (`WorkflowInterruptedError`,
    `WorkflowStepInterrupt`) that resume exactly once.
  - ADK node options: `retryConfig`, `timeout`, `rerunOnResume` (default
    `true`) and `retryFailedSteps`; workflows interoperate as ADK 2.5
    `Workflow` nodes.
  - Durable tasks, mailboxes and a workflow control plane, plus orchestration
    host APIs and a Node Git worktree host adapter
    (`adk-llm-bridge/workflows/node`).
  - OpenTelemetry spans `invoke_workflow` and `execute_node` (tracer
    `gcp.vertex.agent`).
- A reusable ADK agent invocation gateway shared by workflows and the external
  agent tool gateway, with an interrupt/resume contract
  (`AgentInvocationResult.interrupt`, `AgentInvocationRequest.resume`) and
  `transcript`.
- **External agents:**
  - `confirmation`: an in-process approver (denies by default) and the
    ADK-native `adk_request_confirmation` flow;
  - ADK `FunctionTool`/`BaseToolset` tools for the Claude SDK runtime
    (`tools`, `readOnlyTools`);
  - the Claude SDK session id is persisted in session state
    (`claudeSdkSessionStateKey`), and child `escalate` is propagated;
  - `RunSubAgentResult.interrupt` (type `RunSubAgentInterrupt`),
    `ToolGatewayConfig.onInterrupt` and `AgentRuntimeCapabilities.approvals`;
  - `CodexCliDriver` option `skipGitRepoCheck`; the CLI subprocess interfaces
    get an optional `kill()`.
- **Custom providers:** `registerCustomProvider` for safe named
  OpenAI-compatible providers
  ([#84](https://github.com/pailat/adk-llm-bridge/issues/84)), and endpoint
  configuration from `CUSTOM_LLM_BASE_URL`, `CUSTOM_LLM_API_KEY` and
  `OPENAI_BASE_URL`
  ([#85](https://github.com/pailat/adk-llm-bridge/issues/85)).
  `CUSTOM_LLM_API_KEY` is sent only to the `CUSTOM_LLM_BASE_URL` host: a
  custom provider with an explicit `baseURL` and no `apiKey` sends no key, as
  before.
- `ProviderLlmError` (`code`, `status`, `provider`, `detail`, `cause`) and the
  `errorMode` option (per model or through `setProviderConfig`). `provider` is
  the provider id (`openai`, `anthropic`, `custom`, ...); the prefix is in
  `code`. The types `ProviderLlmErrorInit`, `CustomProviderRegistrationConfig`
  and `ErrorMode` are exported.
- Usage metadata reports `cachedContentTokenCount`.
- Provider spans get `gen_ai.provider.name`, `gen_ai.response.model`,
  `gen_ai.response.id` and `server.address`, and ERROR status on failure.
  `gen_ai.provider.name` uses the OpenTelemetry semantic-convention value
  where one exists (`openai`, `anthropic`, `x_ai`); OpenRouter, AI Gateway and
  custom providers keep the bridge id.
- Runtime conformance fixtures and profiles
  ([#86](https://github.com/pailat/adk-llm-bridge/issues/86)), and the
  OpenAI-compatible feature degradation matrix
  ([#89](https://github.com/pailat/adk-llm-bridge/issues/89)).
- `workflowCheckpointRevisionMatches(checkpoint, revision)` and
  `workflowArtifactRevisionMatches(artifact, revision)` for durable store
  implementations; both also accept revisions written by 0.7.0 pre-release
  builds.
- `workflowArtifactStoragePath({ executionId, artifactId })` resolves to a
  per-execution, traversal-free relative path for file-backed artifact
  stores, with each segment at most 255 characters (a longer escaped id
  becomes `~` and its SHA-256 hex digest), and `WorkflowArtifactKey` names
  the two ids.
- `CHANGELOG.md` is included in the published package.
- `adk-llm-bridge/package.json` is exported, so tools can read the installed
  version with `import pkg from "adk-llm-bridge/package.json" with { type: "json" }`.
- `"sideEffects": false` in `package.json`: no module runs code on import
  (registration is explicit), so a bundler can drop the modules a consumer
  does not use. The bridge's own build output is the same with or without it.
- A runnable Codex-only planner → implementer → reviewer workflow smoke example.
- `ClaudeAgent` and `CodexAgent` accept `driverOptions`, the
  options of their default driver (for example Claude `tools`,
  `inheritHostConfig`, `allowUnsandboxedShell`; Codex
  `allowUnenforcedNetwork`). Passing both `driver` and `driverOptions`
  throws `InputValidationError`.
- `adk-llm-bridge/agents` exports `ExternalAgentPolicyError`,
  `ExternalAgentPolicyErrorCode`, `EXTERNAL_AGENT_ISOLATION_VIOLATED`,
  `EXTERNAL_AGENT_NETWORK_UNENFORCEABLE`, `EXTERNAL_AGENT_DEPENDENCY_MISSING`,
  `EXTERNAL_AGENT_MISSING_BINARY`, `DEFAULT_CLAUDE_TOOLS` and the type
  `CodexMcpLister`.
- `AgentInvocationRequest.appendInput` (default `true`): with `false` the input
  becomes the child's `userContent` without a new user event.
- `ToolGatewayConfig.waitForTimeline`, `ToolGateway.transferToAgent()`,
  `ToolGateway.canTransferTo()`, `AdkToolExecutionResult.confirmation.origin`,
  and the error code `EXTERNAL_AGENT_TRANSFER_FAILED` (a transfer target threw).
- Confirmation answers keep `payload` and `hint`, wrapped
  `{ response: "<json>" }` answers are accepted (a malformed one is a
  rejection), and an approver's `PermissionDecision` can carry `payload`, which
  reaches bridged ADK tools as `toolConfirmation.payload`.
- Driver options `killGraceMs` (CLI drivers), `allowUnenforcedNetwork`
  (Codex), `allowUnsandboxedShell`, `tools` and `inheritHostConfig`
  (Claude), and `listMcpServers` (Codex).
- `WORKFLOW_CONTROL_UNAUTHORIZED` in `WorkflowControlPlaneErrorCode`.
- Types `WorkflowExecutionRecordErrorCode`, `WorkflowTaskRecordErrorCode`,
  `WorkflowCheckpointFailureReason`, `WorkflowChangeMismatchErrorCode`,
  `WorkflowChangeAuthorityErrorCode` and `WorkflowScriptHost`.
- Error code tables in docs/workflow-control-plane.md,
  docs/workflow-orchestration.md and docs/workflow-durability.md.
- `EXTERNAL_AGENT_ERROR`, `EXTERNAL_AGENT_TRANSFER_FAILED` and
  `EXTERNAL_AGENT_NOT_CONFIGURED` constants, `RunSubAgentResult.errorKind`,
  `AgentInvocationErrorKind`, and the bridge and gateway types a custom driver
  uses (`AdkToolBridge`, `AdkToolExecutionResult`,
  `ToolGatewayDelegationTracer` and others) from `adk-llm-bridge/agents`. The
  error codes are listed in docs/external-agent-isolation.md.
- `BaseRegisterOptions` (`timeout`, `maxRetries`) for every register
  function; `registerOpenAI`, `registerXAI` and `registerAnthropic` accept
  `baseURL`.
- `PROVIDER_ERROR_NO_CHOICE`, `PROVIDER_ERROR_MALFORMED_FUNCTION_CALL` and the
  `ProviderErrorCode` type; the README lists the provider error codes.
- `PROVIDER_ERROR_INCOMPLETE_STREAM` and the `INCOMPLETE_STREAM` member of
  `ProviderErrorCode`.
- `OpenAIClientConfig.providerId` and `OpenAIClientConfig.errorPrefix`
  (validated: a non-blank id and an UPPER_SNAKE prefix), so a subclass using
  the manual constructor names its errors without overriding
  `getErrorPrefix()`.
- `caseInsensitivePaths` on `InMemoryWorkspaceAdapter` and
  `FileSystemWorkspaceAdapter` (full case fold, so `ß`/`ss`,
  `ς`/`σ`, `ſ`/`s` and `µ`/`μ` match) and the `caseInsensitive` option of
  `findWorkspacePathOverlaps` (`WorkspacePathOverlapOptions`).
- `authorizeWorkflowActor` takes an optional
  `WorkflowActorAuthorizationContext`; `NodeGitWorktreeError` accepts
  `ErrorOptions`.
- `RecoverableErrorCode`, `LEGACY_RECOVERABLE_ERROR_CODES`,
  `normalizeRecoverableErrorCode()` and `EXTERNAL_AGENT_CREDENTIAL_UNSUPPORTED`
  in `adk-llm-bridge/agents`. `CLAUDE_PROVIDER` lives in its own module; the
  old import path still works.
- Providers send `llmRequest.model` when a `beforeModelCallback` or plugin
  changes it to an id the provider accepts (its model patterns, matched on the
  whole id like `LLMRegistry`). A prefixed or foreign id is not sent: the
  provider uses its own model and warns once with `REQUEST_MODEL_IGNORED`.
- Responses carry `modelVersion` (the model the provider reports), and the
  last streamed response has `partial: false`.
- A content-filter finish (`content_filter`, Anthropic `refusal`) with no
  content carries `errorCode: "SAFETY"` and an `errorMessage`, so the blank
  turn is detectable, as ADK does for Gemini.
- `docs/provider-requests-and-responses.md` (finish-reason and tool-call id
  mapping, `LLMRegistry` matching and cache, tracking headers, telemetry
  provider names) and `examples/keyless`, which runs an agent without an API
  key or network.

- `WorkflowAgent` and `ScriptWorkflowAgent` accept ADK's `waitForOutput`,
  `beforeAgentCallback`, `afterAgentCallback` and `parentAgent`, like any ADK
  agent.
- `ClaudeAgentSdkDriver` options `sessionStoreFlush` (`"batched"` or
  `"eager"`) and `sessionStoreLoadTimeoutMs` (the SDK's `loadTimeoutMs`); both
  need a `sessionStore`, and `ClaudeCliDriver` refuses them with
  `EXTERNAL_AGENT_OPTION_UNSUPPORTED`. Type `ClaudeSessionStoreFlush`.
- `PortableToolDeclaration.outputSchema`: a bridged ADK tool's declared result
  schema (`responseJsonSchema`, or a `FunctionTool` `response`), kept as
  information; the built-in drivers do not advertise it.
- `ExternalAgentModelUsage`, the type of an `ExternalAgentUsage.byModel` entry.
- `WORKFLOW_STEP_MISMATCH` details include the saved step's `savedStatus` and
  `savedAttempts`.
- `FxAgent` and `FxCliDriver`: run the fx coding agent (`fx ask --json`,
  fx 0.0.16) as an external agent. The prompt goes on stdin, the model is
  pinned with `--model` and required by default (`requireExplicitModel`
  defaults to `true` for fx only). fx has no
  sandbox, so `read-only` is refused, and network, paths, `workspace-write`
  and the host `~/.fx` configuration need explicit opt-ins
  (`allowUnenforcedNetwork`, `allowUnenforcedPaths`, `allowUnsandboxedShell`,
  `inheritHostConfig`). In `ask` mode the first write or shell command ends
  the run with `FX_CLI_PERMISSION_REQUIRED`, unless the user's fx permission
  rules in `~/.fx/settings.json` allow it; `workspace-write` (fx `auto` mode)
  asks a reviewer model whose cost is not in `usage`. The driver's boolean
  options must be `true` or `false`. `args` holds only flags: the policy flags
  (`--permission-mode`, `--ask`, `--timeout`, `--profile`, ...)
  need `allowPolicyOverrideArgs`; `--model`, `--provider`, `--config`, `--`,
  a lone `-`, the session flags (`--resume*`, `--continue`, `-c`, `-r`) and
  the unsupported `--image`, `--fast` and `--ultrafast` are never allowed.
  ADK tools, approvers and `subAgents` are refused. A
  run fails on a non-zero process exit, an `exit_code` that is not `0` or an
  `error` field, and then reports no `output`. A stdout line over 8 MiB ends
  the run with `FX_CLI_RESULT_TOO_LARGE`. See
  [External agent isolation](./docs/external-agent-isolation.md#fx).
- `FxCliDriver` multi-turn sessions, the way the Claude and Codex SDK drivers
  keep theirs. By default (`persistSession: true`) the first turn runs without
  `--no-save`, the fx session id of the JSON result goes to ADK session state
  under `fx_session:<agent name>` (`fxSessionStateKey()`), and the next turn of
  the same ADK session runs `--resume-id <id>`. The id to resume is
  `resumeSessionId`, then `request.runtimeSession.id`, then session state, and
  must be a plain token. `persistSession: false` keeps the earlier stateless
  runs (`--no-save`, `sessions` not declared, `runtimeSession` refused). A
  missing session ends with the new `FX_CLI_SESSION_NOT_FOUND`, never a silent
  new session. `sessionStore` (a store or a factory) copies the whole fx
  session directory (`~/.fx/sessions/v2/<id>`: log, blobs and lock file) after
  a turn and restores it when a resume finds it missing; `fxArtifactSessionStore()`
  keeps it in the ADK artifact service, and a failing store gives the
  recoverable `FX_SESSION_STORE_ERROR`. `resumeSessionId` and `sessionStore`
  are accepted now; `sessionStoreFlush` and `sessionStoreLoadTimeoutMs` stay
  refused. `args` still cannot set `--resume*` or `--no-save`. The fx page
  records the decisions on the ten open design questions. See
  [External agent isolation](./docs/external-agent-isolation.md#fx-multi-turn-sessions).
- Workflow storage providers. Checkpoint and event providers are chosen by
  injection (`checkpointStore`) or by URI (`getWorkflowCheckpointStoreFromUri`,
  `getWorkflowEventExporterFromUri`), with custom schemes through
  `registerWorkflowStorageProvider`. Events export through
  `WorkflowEventExportPlugin` and `WorkflowSpanExportProcessor`. The SQLite
  providers load from `adk-llm-bridge/workflows/checkpoint/sqlite` and
  `adk-llm-bridge/workflows/events/sqlite`, and the conformance suite from
  `adk-llm-bridge/workflows/storage/conformance`. The default checkpoint
  store does not change: it was `ADKSessionCheckpointStore` before this
  addition and still is; a provider is used only when you pass or select one.
  Known limitation: concurrent multi-process saves to the file-system
  checkpoint provider are not yet supported on Windows, and its
  `capabilities.multiProcess` is `false` there
  ([#117](https://github.com/pailat/adk-llm-bridge/issues/117)).
  On Windows the SQLite stores and the JSONL exporter set no owner-only mode and
  refuse symbolic links from `lstat`. The Claude SQLite session store now
  opens through the same shared helper: it still takes the write lock
  (`BEGIN IMMEDIATE`) on open, also for a schema that is already current, as
  before; on Windows a symbolic link at the database path is now refused
  before the open, and no mode is set or checked there. The JSONL exporter
  flushes its directory with the same helper as the file-system stores: a
  failed directory flush after it creates or removes a file now fails the call
  instead of being ignored, except on Windows, which cannot flush a
  directory. The SQLite session store now sets `PRAGMA synchronous = FULL`
  explicitly, and a storage URI longer than 8192 characters
  (`MAX_WORKFLOW_STORAGE_URI_LENGTH`) is rejected with
  `WORKFLOW_STORAGE_INVALID_URI`. See
  [Choosing storage providers](./docs/storage-providers.md) and
  [Workflow durability](./docs/workflow-durability.md).

### Changed

- **Message content on spans follows ADK 2.5's rule.** The bridge's spans
  (`call_llm`, `execute_tool`, workflow spans) get prompts, model output, tool
  arguments and results only with
  `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=SPAN_ONLY` or
  `SPAN_AND_EVENT`; the default is no content. The bridge no longer reads
  `ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS`: when it is `true` and the OTel
  variable is unset, the bridge logs one warning
  (`SPAN_CONTENT_CAPTURE_VARIABLE_IGNORED`) and captures nothing. See
  [Telemetry](./README.md#telemetry).
- **The examples are standalone projects.** Each one depends on the published
  `adk-llm-bridge` (`^0.7.0`), `@google/adk` (`^2.5.0`), `@google/genai` and
  `@opentelemetry/api`, and the root `package.json` no longer lists them as
  workspaces, so a copied example installs on its own. CI packs the library and
  installs, type checks and bundles every example against the tarball
  (`bun run check:examples`).
- **Ids the bridge generates come from ADK's id provider.** Tool call ids,
  confirmation request ids, bridged ADK tool call ids and the invocation ids
  of `ToolGateway` child contexts use ADK's `newId()`, so an id provider set
  with `setIdProvider` applies to them too. Without one, the formats are
  unchanged, except that `ToolGateway` sub-agent call ids are now
  `adk-run-subagent-<uuid>`.

- **One Codex run loop.** `CodexCliDriver` is now a compatibility transport in
  front of the same run loop `CodexSdkDriver` uses: both start the thread from
  the same input, report one error per failure (a stream error followed by a
  `turn.failed` with another message now reports both, in order, on the SDK
  driver too), end with exactly one `completed` event, and remove temporary
  files when the run ends, fails or is abandoned. Public exports, options and
  methods are unchanged. `CodexCliDriver` still needs no `@openai/codex-sdk`
  and keeps its custom `spawn`, `interpreter`/`entry` and `args` checks. What
  changes for CLI users: a turn with earlier session history now starts with
  a transcript of it (the same cold-start summary the SDK driver sends), and an
  image in the turn reaches codex as `--image=<file>` (the file is private and
  removed after the run). The CLI driver still refuses `runtimeSession` and
  keeps no thread state.
- **Codex SDK 0.167.2.** The exact peer and development pin of
  `@openai/codex-sdk` moves from `0.167.0` to `0.167.2`, together with the
  contained exec version check, the reviewed `codex exec --help` flag lists
  and the example manifests. Other versions are still refused (or run
  uncontained with `allowUncontainedCodexSdk: true`).
- **A workflow step whose model response stopped early now fails.** A step whose agent
  ended on `MAX_TOKENS`, or on a content stop (`SAFETY`, `RECITATION`, `BLOCKLIST`,
  `PROHIBITED_CONTENT`, `SPII`, `IMAGE_SAFETY`, `IMAGE_PROHIBITED_CONTENT`) with no
  function call and no agent error, used to complete with the cut-off text; it now fails
  with `WORKFLOW_STEP_INCOMPLETE` (details: `finishReason`, `author`, `outputTokens`,
  `thoughtsTokens`, `maxOutputTokens`), and `retry`, `retryFailedSteps` and
  `resumePolicy` apply as for any failed step. `WorkflowStep.allowIncompleteOutput: true`
  accepts the partial output. `WorkflowStepResult.finishReason` (and the `step_completed`
  event) now reports the finish reason. `AgentInvocationResult` gains `finishReason` and
  `incomplete`; the gateway itself still does not fail the run.

- **CLI drivers refuse `runtimeSession`.** `ClaudeCliDriver` and `CodexCliDriver`
  used to ignore `request.runtimeSession`. They now fail the run with
  `EXTERNAL_AGENT_SESSIONS_UNSUPPORTED` (exported from `adk-llm-bridge/agents`) before any
  process starts, and so does the new `FxCliDriver`. `ClaudeAgentSdkDriver` now declares
  `capabilities().sessions = true`, matching what it already did.
- **`FileSystemWorkspaceAdapter` folds path case by default on macOS and
  Windows.** `caseInsensitivePaths` defaults to `true` when `process.platform`
  is `darwin` or `win32` (read at construction) and `false` elsewhere, so `Src/a`
  and `src/a` can no longer both be leased on APFS or NTFS. A value you pass
  wins; `InMemoryWorkspaceAdapter` is unchanged. See
  [Path case](./docs/workflow-durability.md#path-case).
- **Prompt caching is automatic by default for Anthropic models** (fixes zero cache reads on
  AI Gateway, where every turn paid the full prompt again):
  - native `AnthropicLlm`: `promptCaching` was opt-in and marked only the system block and
    the last tool; it is now automatic by default (see below) and also marks the
    last message block, so later turns read
    earlier turns from the cache;
  - AI Gateway `anthropic/*`: sends `providerOptions.gateway.caching = "auto"`;
  - OpenRouter stays opt-in (`promptCaching: true`), and OpenAI, xAI and custom endpoints
    are unchanged;
  - a cache write costs 1.25x the input price and a read 0.1x or less, so it pays off from
    the second turn. With `promptCaching` unset, markers are sent only when the request
    declares a tool of the caller (not the structured-output tool) or already holds an
    earlier model turn: tool loops cache from their first call, and one-shot calls send no
    marker and pay no write surcharge. `true` or `{ ttl }` always caches, `false` never.

- **`ExternalAgent` no longer drops ADK tools silently** (see
  [Read-only agents and host tools](./docs/external-agent-isolation.md#read-only-agents-and-host-tools)):
  - a `read-only` agent with tools not listed in `readOnlyTools` throws
    `EXTERNAL_AGENT_TOOL_NOT_READ_ONLY`;
  - `readOnlyTools` entries that name no tool, or more than one tool, throw
    `EXTERNAL_AGENT_READ_ONLY_TOOL_UNKNOWN`;
  - a listed name that resolves to more than one tool at run time exposes none
    of them and is reported as `ambiguous`;
  - tools on a driver that cannot host them (Codex, Claude CLI)
    throw `EXTERNAL_AGENT_TOOLS_UNSUPPORTED`;
  - tools hidden by a `read-only` policy (an inherited one included) are
    reported by one `EXTERNAL_AGENT_TOOLS_HIDDEN` warning per run, on the final
    event (`customMetadata.externalAgentTools`) and on the span.
- **An approver or ADK confirmation on a driver that never asks is refused**
  (see
  [Approvers and ADK confirmation](./docs/external-agent-isolation.md#approvers-and-adk-confirmation-need-a-driver-that-asks)):
  `confirmation.approver` or `confirmation.adk` on the Claude CLI or Codex
  drivers used to be ignored silently (the runtime decided alone and
  denied what needed approval). It now throws `EXTERNAL_AGENT_APPROVALS_UNSUPPORTED`
  when the agent is built, also on `clone()`. Only `ClaudeAgent` asks the host.
- The Claude drivers refuse every forwarded environment variable whose name
  contains `MODEL`, plus `CLAUDE_CODE_CLIENT_DATA_URL` and `CLAUDE_CODE_3P_*`,
  instead of a fixed list; `ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION` is the one
  exception (a region, not a model). A drift test reads the bundled Claude Code
  binary and fails on a model variable the rule misses. The Codex drivers
  refuse every `config` key containing `model`, except the tuning keys
  (`model_reasoning_effort`, `model_reasoning_summary`, `model_verbosity`,
  `model_context_window`, `model_auto_compact_token_limit`,
  `model_auto_compact_token_limit_scope`). A workflow step is `unknown` when an
  external run in it reported no `used`.
- **Sub-agents, `permissions`, `delegation` and `tools` entries are checked
  when an `ExternalAgent` is built**, instead of being ignored silently (see
  [Sub-agents need a driver that exposes them](./docs/external-agent-isolation.md#sub-agents-need-a-driver-that-exposes-them)):
  - `subAgents` on the Claude CLI, Codex CLI, Codex SDK or fx driver
    (any driver whose `capabilities()` lacks `subagents`) throws
    `EXTERNAL_AGENT_SUBAGENTS_UNSUPPORTED`, also on `clone()`. Those drivers
    never exposed the sub-agents, so they were never called. Use
    `ClaudeAgent`, or put the sub-agents on an ADK `LlmAgent` parent.
  - `permissions` with a key that is not a policy field throws
    `InputValidationError` naming the key(s). Before, the key was dropped: a
    misspelled `allowedPaths` left paths unrestricted.
  - `delegation` throws `InputValidationError` unless it is a plain object
    with only `finalAnswer: "subagent" | "coordinator"` (a misspelled value
    used to mean `"coordinator"`, a misspelled key the default).
  - A `tools` entry that is not an ADK tool or toolset throws
    `InputValidationError` naming its index, before the capability check.

- **The script sandbox stack limit is lower and capped.**
  `DEFAULT_WORKFLOW_EXECUTION_LIMITS.stackBytes` is 32 KiB (32768, was
  512 KiB), and a script workflow whose `stackBytes` is above 32 KiB is refused
  with `WORKFLOW_DEFINITION_INVALID`. With 512 KiB, ordinary deep recursion
  overflowed the host stack before QuickJS reported its limit; see Fixed. At
  32 KiB the 22 recursion patterns measured end in QuickJS's own limit error
  (clean up to 64 KiB on Node 22, 24 and 26 and Bun), and a script gets about
  190 nested calls. The limit does not cover the QuickJS parser: a deeply
  nested source given to `eval` can exhaust the host stack from 32 KiB (24 KiB
  on Bun). That case is contained, not prevented; see Fixed.
- `ExternalAgentWorkflowFactory` leaves the top-level `config.model` out of the
  agent revision: a model change no longer changes the revision (and so no
  longer stops completed steps from replaying); it is reported by the replay
  model check. A `model` key nested elsewhere in `config` stays in the revision.
- The Claude CLI driver emits `started` on the first output line, with the
  resolved model from `system/init` (still first on every path, including
  failures before any output; the timestamp is still the start of the run).
- Documented the code comment standard (docs/contributing/comments.md) and added
  check-comments and check-export-docs to ci and prepublishOnly: no internal
  tracking ids, valid TSDoc, no per-file license headers (LICENSE is the single
  source).
- `check:comments` also rejects backlog, fix, verification, request and audit
  tracking ids (`BF-*`, `BL-*`, `FS-*`, `V-<n>`, `REQ-<n>`, `H-<letter>`) in
  comments and test names; see [comments.md](./docs/contributing/comments.md).
- License holder is now "adk-llm-bridge contributors" (MIT, unchanged); per-file
  license headers were removed, LICENSE is the single source.
- **Dependency upgrade.** Built and tested against `@google/adk` 2.5.0 (the
  only ADK version 0.7.0 supports and tests; see Peers under Breaking),
  `openai` 7, `@anthropic-ai/sdk` 1.6, TypeScript 7 and Biome 2.6; CI uses
  Node 22, 24 and 26 and Bun 1.4.4.
- Providers accept ADK's `parametersJsonSchema` (and `responseJsonSchema`) and
  pass it through as JSON Schema, and follow ADK 2.5 request handling
  (for example, the Anthropic provider no longer returns 400 on empty or
  assistant-final turns).
- Reasoning round trips: OpenAI-compatible `reasoning_details` with ADK
  planners, and namespaced Anthropic thought signatures
  (`adk-llm-bridge:anthropic:v1:`). Sessions stored with older signatures still
  replay, and foreign signatures are never sent. An integer beyond
  `Number.MAX_SAFE_INTEGER` in an echoed `reasoning_details` entry is sent as a
  string of its exact digits, not rounded.
- `AgentInvocationGateway` shares the `maxLlmCalls` counter and the ADK 2
  context fields (`isolationScope`, `nodeToolDepth`, ...) between a parent and
  its child agents, and writes child events through ADK session semantics.
- `ExternalAgent` is a first-class ADK 2.5 node (`BaseAgentConfig`, `clone()`,
  `output` and `nodeInfo` on final events).
- `ClaudeCliDriver` uses `--permission-mode manual` instead of the undocumented
  `default` alias. An aborted CLI run now ends without the trailing exit error
  or `completed` event.
- `normalizeSchema` copies `default`, `example`, `examples`, `enum` and `const`
  verbatim (it no longer rewrites `type` inside instance data), and returns
  `undefined` for array input.
- **Workflows use one canonical hash:** `sha256:` over JSON with object keys
  sorted by UTF-16 code unit at every depth. Before, depending on the site, keys
  were sorted with `localeCompare` (which depends on the locale and ignores
  case) or kept in insertion order. This covers checkpoint input/source hashes
  and revisions, artifact digests and revisions, change-set and intent digests,
  external agent revisions and git worktree directory names. Digests stored
  by 0.7.0 pre-release builds are still accepted when read (0.5.3 and earlier
  have no workflows and wrote none of these digests), so existing checkpoints
  (including the file store), artifacts, change sets, agent revisions and
  worktrees keep resuming and verifying; only new digests use the canonical
  form. The internal canonical JSON form sorts keys by code unit as well, so
  integer-like keys are no longer listed first.
- OpenAI-compatible providers stop emitting responses as soon as the
  `AbortSignal` is aborted, even if the server keeps sending data.
- **CI and release:** a Node 22/24/26 matrix, a non-blocking canary against
  ADK `main`, dependency audit, CodeQL, Dependabot, and npm trusted publishing
  with provenance. `ci` and `prepublishOnly` check the published declarations
  and permission inheritance in the built bundles.
- `CodexCliDriver.parseLine` now throws for `codex exec --json` lines that
  carry no bridge event (lifecycle and unknown events), as
  the other CLI drivers' `parseLine` does, instead of returning them as
  `output`. The new `CodexCliDriver.parseEvent` returns `undefined` for them.
- `WorkflowControlPlane.dispatch` forwards a validated, frozen copy of JSON
  payload fields (members set to `undefined` are dropped, as the stores already
  did). It revalidates every result as JSON with the operation's shape, returns
  a frozen copy, and throws `WORKFLOW_CONTROL_INVALID_RESULT` (new
  `WorkflowControlPlaneErrorCode` member) when a host-injected service returns
  anything else.
- ADK tools exposed to an external agent follow ADK semantics for the actions
  they set. Before, these actions were dropped and such a confirmation failed
  closed:
  - `escalate`, `skipSummarization` and `transferToAgent` ride on the tool's
    function response;
  - `escalate` alone does not end the external turn; an enclosing `LoopAgent`
    stops after this agent's turn;
  - `skipSummarization` and `transferToAgent` end the turn (ADK's
    `ExitLoopTool` sets both `escalate` and `skipSummarization`);
  - a transfer runs the target agent in the same invocation, with the caller's
    policy as ceiling. The target sees the caller's events up to the tool's
    response and reuses the invocation's user message, without adding it
    twice. When the invocation has no user message, a
    `Transferred from <name>.` user event is added for the target;
  - `artifactDelta` is published on the timeline;
  - `toolContext.requestConfirmation()` inside `execute` goes through the
    agent's `confirmation` (approver or ADK `adk_request_confirmation`). The
    tool re-runs with the decision in `toolContext.toolConfirmation`, including
    its `payload` (for example an edited amount) and the answer's `hint`. ADK
    answers in the wrapped `{ response: "<json>" }` shape are accepted; a
    malformed one is a rejection. `PermissionDecision` (object form) accepts an
    optional `payload`.
- On an ADK-protocol resume, a tool that asked for confirmation runs once, with
  the human's decision (before, it ran once more without it first).
- A missing or forged actor, or an actor bound to another task or execution,
  fails with `WORKFLOW_CONTROL_UNAUTHORIZED` instead of
  `WORKFLOW_CONTROL_INVALID_REQUEST` on every control-plane operation.
- Step retry policies are validated strictly (objects with known keys, finite
  non-negative numbers, delays at most 2^31-1 ms); the sandbox applies the
  same step shape check.
- The repository lock never takes over a lock with an unreadable owner
  (waiters time out with `GIT_MUTATION_AMBIGUOUS`). A release of a checkpoint,
  workspace or repository lock removes its own `*.retired.*` directory (best
  effort); only locks recovered from a dead owner, and a leftover after a
  crash, keep one, which is safe to delete only when no workflow process runs
  (documented in docs/workflow-orchestration.md, with the Git driver's
  environment).
- `PlaceholderExternalAgentDriver` reports `EXTERNAL_AGENT_NOT_CONFIGURED` and
  is not recoverable. An unknown sub-agent or transfer target sets
  `RunSubAgentResult.errorKind` to `agent-error`; an error event with an empty
  code is reported as `EXTERNAL_AGENT_ERROR`.
- `ExternalAgentDefinitionRegistry` and `ExternalAgentProviderRegistry` throw
  `InputValidationError` (still an `Error`).
- `OpenAI`, `OpenRouter`, `XAI` and `AIGateway` factories, classes and
  register functions take their provider's own options type, so an unknown or
  misspelled option is a compile error.
- A user tool named `json_output` together with structured output on
  Anthropic throws `InputValidationError` from `generateContentAsync` in every
  `errorMode`, before any API call.
- `PROVIDER_IDS` includes `OPENAI`, `XAI` and `ANTHROPIC`.
- Warnings name their code in the message
  (`[adk-llm-bridge] [BUILTIN_TOOLS_DROPPED] ...`) instead of passing
  `{ code }` as a second logger argument, which ADK's default logger printed as
  `[object Object]`.

- ADK tools an `ExternalAgent` cannot use are logged, once per tool for each
  run, with a stable code: `ADK_TOOL_IN_MODEL_SKIPPED` for in-model tools
  (`GOOGLE_SEARCH`, `URL_CONTEXT`), now reported in `skipped` as `in-model`;
  `ADK_TOOL_REQUEST_PROCESSING_SKIPPED` for a tool or toolset whose
  `processLlmRequest` cannot run (`PRELOAD_MEMORY` is skipped as
  `request-processor`; `LoadArtifactsTool` is exposed without its request
  instructions); `ADK_TOOLSET_FAILED` when a toolset's `getTools` throws, with
  the error as the `skipped` entry's `cause`.
- `ExternalAgentUsage.byModel` entries no longer allow a `scope` of their own;
  the usage's `scope` covers them.
- An abandoned workflow step event stream ends its `execute_node` span with
  `adk.node.status` `cancelled` (ADK's `NodeStatus.CANCELLED`) instead of
  `completed`.

### Deprecated

- Config type names follow one scheme: `<Provider>ProviderConfig` for a
  model's config and `<Provider>RegisterOptions` for a `register*()`
  function. New names, exported from the package root:
  `AIGatewayProviderConfig`, `AIGatewayRegisterOptions`,
  `OpenRouterProviderConfig`, `CustomProviderConfig` and
  `CustomRegisterOptions`. The old names are `@deprecated` aliases of the same
  types and stay until the next major version: `AIGatewayConfig`,
  `RegisterOptions`, `OpenRouterConfig`, `CustomLlmConfig`,
  `CustomLlmProviderConfig` and `CustomProviderRegistrationConfig`.
- `AdkSessionCheckpointStore` and `AdkSessionCheckpointStoreOptions` in
  `adk-llm-bridge/workflows` replace `ADKSessionCheckpointStore` and
  `ADKSessionCheckpointStoreOptions`, matching `AdkWorkflowTaskDriver` and
  `AdkToolBridge`. The old names are `@deprecated` aliases of the same class
  and type.
- `DEFAULT_CLAUDE_SDK_TOOLS` in `adk-llm-bridge/agents` is `@deprecated`: use
  `DEFAULT_CLAUDE_TOOLS`, the same list.
- `LEGACY_RECOVERABLE_ERROR_CODES` in `adk-llm-bridge/agents` is
  `@deprecated`: use `normalizeRecoverableErrorCode()`, which maps every code
  in it.

### Fixed

- `WorkflowEventExportPlugin` exports the buffered workflow events of a run
  that fails (its `onRunErrorCallback`, called by ADK 2.5) before the error
  reaches the caller, waiting at most `flushOnRunEndMs`.
- `FxCliDriver` remembers and resumes session ids that start with `-`, and describes rejected ids without exposing them.

- `ClaudeCliDriver` remembers earlier turns: each turn's prompt now starts with a transcript of the earlier ADK turns (thought parts left out, the current turn last), the same one the Codex drivers send on a fresh thread. Before, a second turn saw only the instruction and its own message.
- **A checkpoint save that fails after its rename says so.** The
  `checkpoint_write_failed` raised when the directory flush fails after the
  rename carries `details.committed: true`: the new revision is visible to
  `load()` but may not survive a crash. See
  [A save that fails after its rename](./docs/workflow-durability.md#a-save-that-fails-after-its-rename).
- The workspace and checkpoint lock's ownership check no longer treats an
  unreadable owner file (`EACCES`, `EIO`) as "not our lock": it throws, so a
  release no longer drops a live lock silently. A missing lock or owner file,
  or an owner file that is a directory, still means the token does not own it.
- The Claude Agent SDK driver's "stream ended without a result message" error
  now names the session of a fresh run too, not only a resumed one.
- The fx driver reports a JSON object without an `exit_code` with the new
  recoverable code `FX_CLI_JSON_WITHOUT_EXIT_CODE` instead of
  `FX_CLI_NON_JSON_LINE` ("non-JSON"). Its Windows hint no longer promises a
  native `fx.exe` that is not documented. `--system` in `args` is now refused
  with `EXTERNAL_AGENT_OPTION_UNSUPPORTED` even with `allowPolicyOverrideArgs`
  (it replaced fx's base prompt; put the instruction in the prompt), so fx never
  receives it and the docs and the code agree.
- `createClaudeRunTempDir` removes the directory it made when resolving its real
  path fails; the SQLite session store closes the database file when the
  permission change on a just-created file fails.
- **Child processes of the external agent drivers end reliably.** A run no
  longer outlives its process: once the CLI has exited, the read of `stdout`
  and `stderr` ends at EOF, or when a wait on the pipe stays unanswered for two
  consecutive idle windows of 500 ms, the same on Bun and Node. A grandchild
  that keeps a pipe open (a background task, an MCP server) no longer blocks
  the run past those idle windows, but it keeps running, and anything it writes
  later is not read. Output not yet read is never dropped, however slow the
  consumer: what the CLI wrote before it exited is still read in full. The
  Codex SDK driver now ends the turn at once when the process fails to start
  (it used to wait for an exit that never came), keeps an `error` on the
  process's `stdout` or `stderr` in the turn instead of ending the host, and
  sends SIGKILL after a 2 s grace to a Codex process that ignores SIGTERM
  after a stop, an abort or a failed prompt write.

- **A delegated sub-agent's model and tool reports reach the host.** Its
  `externalAgentModel` and `externalAgentTools` now ride on the sub-agent's own
  final event (author = the sub-agent). The native-shape delegation stripped all
  of its `customMetadata`, so a coordinator's host saw neither the models the
  sub-agent billed (`used`, `unexpected`) nor its hidden tools. The reports stay
  on the sub-agent's events and are not merged into the coordinator's report, but
  the run's `models` (and a workflow step's `result.models`) now include the
  sub-agent's `used` and `unexpected`. See
  [Reports under delegation](./docs/external-agent-isolation.md#reports-under-delegation).

- **A resumed Claude Agent SDK run no longer completes empty without running
  its input.** Claude Code can write a "model-less" result (success,
  `num_turns` 0, empty `result`) when display rows arrive while no turn is
  under way, for example at the start of a resumed session before the new
  input is queued; the turn that runs the input follows in the same query.
  `ClaudeAgentSdkDriver` ended the run at that first result, so a second
  workflow step of the same Claude agent could complete with empty output and
  no error. The driver now reads past a model-less result that comes before
  any turn activity, and a run whose stream ends after only model-less
  results fails with `EXTERNAL_AGENT_NO_TURN` (recoverable) and exit code 1.
  A real result still ends the run at once.

- **A Claude Agent SDK stream that ends with no result message no longer
  reports a clean exit.** When the SDK stream ended without any `result`
  message (Claude Code exited or the pipe closed mid-run), and no background
  task was pending, `ClaudeAgentSdkDriver` completed with exit code 0 and no
  error, so a workflow step could pass after a cut-off run. The run now emits
  an `EXTERNAL_AGENT_NO_RESULT` error (recoverable) and completes with exit
  code 1, and the workflow step fails with that code.

- **A Codex SDK run can no longer end the host process with `EPIPE`.**
  `@openai/codex-sdk` writes the prompt to codex's stdin with no error
  handler. When codex was gone before it read the whole prompt (it exited
  early, the run was aborted, or it closed stdin), the failed write was an
  uncaught exception that ended the host. With a prompt larger than the pipe
  buffer (256 KiB on Linux, 1 MiB on macOS) this happened at any exit time.
  `CodexSdkDriver` now replaces the client's exec with a copy of the SDK
  exec path (adapted from 0.167.0) that handles the error, with the same arguments,
  environment, binary and abort signal. An abort and a non-zero exit of
  codex's own are reported as before (`CODEX_SDK_ERROR` with stderr). A prompt
  codex did not read in any other way is the new `CODEX_SDK_INPUT_NOT_DELIVERED`
  (not recoverable), and a codex that closed stdin and kept running is
  stopped. The copy is used only on `@openai/codex-sdk` 0.167.2, read from the
  installed package at run time. Another version, an unreadable version, or a
  client whose exec differs from 0.167.2 is refused with
  `EXTERNAL_AGENT_DEPENDENCY_MISSING` before codex starts; the message names
  the supported and the installed version and the ways forward. The new
  opt-in `CodexSdkDriver` option `allowUncontainedCodexSdk: true` runs another
  version through the SDK's own exec without the containment, so an `EPIPE`
  from that SDK can end the host again; the driver logs one
  `CODEX_SDK_UNCONTAINED` warning per driver. The copy is temporary, until the
  SDK handles stdin errors itself. The adapted code is Apache-2.0: its legal
  comment stays in `dist`, and the package ships `THIRD-PARTY-NOTICES`.
- **A script that exhausted the host stack could leave the sandbox unable to
  run scripts.** QuickJS runs on the host's own stack inside a WebAssembly
  module. When the host stack overflowed first (deep recursion under the old
  512 KiB limit, or a deeply nested source given to `eval`), the host
  `RangeError` unwound the module without freeing the guest's objects. Freeing
  the runtime then asserted (`Aborted(Assertion failed:
  list_empty(&rt->gc_obj_list)...)` on stderr) and the runtime stayed in the
  process-wide module; after about fifteen such runs a healthy script failed to
  start. Now any host stack overflow or WebAssembly abort, in a turn, in the
  parser at set-up, while reading an error or while freeing the runtime, ends
  that run with `WORKFLOW_LIMIT_EXCEEDED` (the message says the host stack was
  exhausted and the sandbox was reset). The module is marked poisoned. Every
  other session on it fails its next turn with `WORKFLOW_EXECUTION_ERROR`, a
  new session never starts on it (`WORKFLOW_SANDBOX_UNAVAILABLE` when a custom
  `loader` returns it again), and the default loader builds a new module for
  the next session. One hostile overflow therefore fails the other live script
  sessions of the process: they would otherwise run on a module whose heap may
  be corrupted.
- **A poisoned sandbox module is no longer freed, which could block the host
  thread.** After a host stack overflow or a WebAssembly abort, the runtime
  still freed the turn's argument, the context and the runtime on the poisoned
  module, for the failing session and for every other session on it. A free
  walks the module's untrusted heap without any interrupt check, so it could
  loop and block the host thread. Now the runtime never calls into a poisoned
  module again: its sessions only drop their references, and its memory is
  released when the module is garbage-collected. This is a possible cause of
  one CI run that hung in the forced-overflow tests; that hang was not
  reproduced locally. That a script can never block the host longer than its
  `cpuTimeMs` budget remains unproven: the budget is checked between bytecode
  operations, a single native builtin call (`sort`, `join`,
  `JSON.stringify`) runs to completion, and a host that needs a hard bound must
  run workflows in a process it can kill (see "Time bound" in
  `docs/workflow-orchestration.md`).
- **Headless Claude runs no longer report success while their own background
  job is still running.** `ClaudeAgentSdkDriver` and `ClaudeCliDriver` set
  `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` for Claude Code, so the Bash tool
  has no `run_in_background` and subagents run in the foreground. A run whose
  result arrives while Claude Code still reports a background task ends with
  an `EXTERNAL_AGENT_BACKGROUND_TASK_PENDING` error (not recoverable) and exit
  code 1. `allowBackgroundTasks: true` on either driver leaves background
  tasks on; the check still applies.
- **Each Claude run gets a private temp directory.** Both Claude drivers create
  a fresh `0700` directory under `/tmp` for each run, pass it as
  `CLAUDE_CODE_TMPDIR` (Claude Code's temp root, kept writable in its sandbox)
  and its per-user directory as `TMPDIR`, and remove it when the run ends.
  Runs no longer share `/tmp/claude-<uid>`, and the child no longer runs
  without a `TMPDIR` (shell commands then used the platform default, such as
  `/var/folders/.../T` on macOS). Not used on Windows. On macOS, a bare
  `mktemp` and `diff <(...)` still fail in the sandbox (they ignore `TMPDIR`
  and write to shared temp directories, which stay read-only); use
  `mktemp -p "$TMPDIR"` and `cmp` or files.
- **The build output no longer depends on the entry list.** `bunup.config.ts`
  sets `sourceBase: "./src"`, so every entry builds to the `dist/` path that
  `package.json` `exports` names; before, Bun used the lowest common ancestor
  of the entries and a change to the list could move every file to
  `dist/src/`.
- **`AgentInvocationGateway` reports `errorKind: "llm-calls-limit"` for a real
  `LlmAgent` that goes over `maxLlmCalls`.** ADK catches the limit error inside
  `LlmAgent` and yields an error event, so the gateway reported `agent-error`.
  It now recognises that event (`errorCode` `UNKNOWN_ERROR` and ADK's message
  for the run's own `maxLlmCalls`) as `llm-calls-limit`; any other error event
  stays `agent-error`.
- **A checkpoint mismatch inside `ctx.parallel` fails the run.** With
  `failureMode: "all-settled"` too, it now throws at the changed step after a
  `step_failed` event, instead of returning a failed outcome.
- **A workflow run that failed after a step began waiting for input keeps that
  wait answerable.** The checkpoint keeps the original input, and a resume that
  re-reaches the wait stores it and the `running` status again, so answering it
  no longer fails with `WORKFLOW_INPUT_MISMATCH`.
- **`limits.maxSteps` no longer counts steps replayed from the checkpoint.**
  It bounds the steps one turn executes, so a long-lived run no longer fails
  with `WORKFLOW_LIMIT_EXCEEDED` on a resume because of its earlier steps. The
  new `limits.maxReplayedSteps` (default ten times `maxSteps`) bounds the
  replayed steps of a turn. Both are checked before a step is saved `running`,
  for handler and script workflows alike, and the error details carry
  `limit`, `limitName`, `stepId`, `executedSteps`, `replayedSteps`, `maxSteps`
  and `maxReplayedSteps`. `runWorkflowScript` takes `replaysFromCheckpoint`
  for a host that replays steps; it then enforces only the sum of both bounds
  and the host each bound (see docs/workflow-durability.md "Step limit on a
  resumed run").
- **A recorded failure replayed in an all-settled `ctx.parallel` is marked
  `replayed: true`.** Its outcome is the stored failure record, as
  `WorkflowStepFailure.replayed` documents, instead of a new record without
  the flag.
- **A wall-clock step no longer ends in-process waits early or stretches
  them.** The workspace, checkpoint and repository mutation lock waits, the
  delegated-run abort grace and the sandbox `cpuTimeMs` budget measure elapsed
  time on a monotonic clock instead of `Date.now()`. Before, an NTP correction
  or the jump on waking from sleep could fail a lock wait at once, and a
  backward step could let a sandbox turn run past its CPU budget. Durable lease
  expiry stays wall time; what a sleeping host does to leases and timeouts is in
  docs/workflow-durability.md ("Host sleep and wall-clock steps").
- **A nested workflow's outcome decides its parent step.** A run that completed
  or is waiting is no longer reported as failed because of a retried inner attempt.
- **The CLI drivers never run a Windows `.cmd` or `.bat` file.** The command is
  resolved over `.com` and `.exe` on `PATH`; a batch shim ends the run with
  `EXTERNAL_AGENT_BATCH_COMMAND_REFUSED` (use the native `.exe`, or
  `interpreter` + `entry`; see docs/external-agent-isolation.md),
  and a Windows CI job checks it with fake `.cmd` files on Bun and Node.
- **Aborting a workflow run records an explicit `interrupted` state.** The
  execution is `cancelled` and each in-flight step is checkpointed as
  `interrupted` with a `step_interrupted` event, instead of `failed`, including
  a step whose `running` record was being saved when the abort landed. An
  abort during the delay before an in-run retry records no new attempt: the
  previous attempt keeps its `failed` record. A checkpoint whose `interrupted`
  step lacks a `WORKFLOW_ABORTED` error, `completedAt`, or carries a result or
  interrupt is rejected as corrupt. A resume re-runs the step when
  `retryFailedSteps` or `resumePolicy: "retry"` is set; otherwise, and on a
  turn that answers a waiting step, it fails with
  `WORKFLOW_INDETERMINATE_STEP`. An abort whose reason is a `WorkflowError`
  with another code is handled the same way and fails the run with
  `WORKFLOW_ABORTED`, keeping the reason's code as `details.reasonCode` and
  its details. `docs/workflow-durability.md` documents the
  supported way to stop a run (abort the signal, wait for the workflow to
  record it, then exit) and how to recover an answer turn.
- **A `ctx.parallel` sibling stopped by a fail-fast failure is `interrupted`.**
  When one step fails in `failureMode: "fail-fast"`, a sibling still in flight
  was checkpointed `failed` with the other step's error, so a resume replayed
  a failure the sibling never had. It is now `interrupted` with
  `WORKFLOW_ABORTED` (`details.reasonCode` is the failing step's code,
  `details.failedStepId` its id) and a `step_interrupted` event, like any
  aborted step: a resume re-runs it with `retryFailedSteps` or
  `resumePolicy: "retry"`, and fails with `WORKFLOW_INDETERMINATE_STEP`
  without them. A step still queued behind `concurrency` is no longer started
  and is not recorded, so a resume runs it fresh. The run itself still fails
  with the failing step's error and its checkpoint is `failed`.
- **A `Runner` abort is recorded with the default ADK session store.** The
  workflow appends its final checkpoints, and those of a workflow it delegated
  to, to the session. State then shows the step `interrupted` instead of
  `running`. A failed append logs `WORKFLOW_CHECKPOINT_ABORT_RECORD_FAILED`.
- **A `read-only` agent with `allowNetwork: true` can use its web tools.**
  The confirmation guard denied every call under `read-only`, so WebFetch and
  WebSearch were refused even with the network on and a research agent could
  not read documentation. They now run without a confirmation (no approver is
  asked): the guard lets the exact runtime names through (`WebFetch`,
  `WebSearch`, `web_fetch`, `web_search`, `google_web_search`), and the Claude
  CLI driver adds a `permissions.allow` rule for them, since `dontAsk` denies
  anything that would prompt. Every other read-only denial is unchanged, and
  another spelling or an MCP tool with the same name is still denied, as is a
  path outside `allowedPaths` in a web tool's input. Read-only does not stop
  data leaving: such an agent can send what it reads to any host without an
  approver, so turn the network on only for agents whose inputs you trust.
  Codex web tools never went through the guard and are unchanged.
- **The Claude isolation stop message names what the bridge saw.** The
  `EXTERNAL_AGENT_ISOLATION_VIOLATED` message of the Claude drivers no longer
  always blames host settings: a tool the runtime offered at start points to a
  host or managed setting; a built-in it did not offer is reported as the model
  requesting a tool that was not offered; an MCP tool it did not offer may also
  come from a server or connector that connected after start; a call seen
  before `system/init` gets a neutral message. The code, recoverability and
  event shape are unchanged, and the run still stops.
- **ADK `temp:` state keys never reach a delegated result or a checkpoint.**
  `AgentInvocationResult.stateDelta`, `WorkflowStepResult.stateDelta` and a
  waiting step's stored events drop them, even with an ADK that keeps them.
- **Delegated runs count each function call once.** `AgentInvocationUsage.toolCalls`,
  `AgentInvocationExecutionSummary.toolCalls` and `WorkflowStepUsage.toolCalls`
  now count function calls on non-partial events only, the same events whose
  `usageMetadata` is summed. A function call streamed on a partial event and
  repeated on the final event was counted twice.
- **A checkpoint with a malformed step `usage` is rejected as corrupt.** On
  read, `WorkflowStepResult.usage` must hold every `WorkflowStepUsage` field as
  a finite, non-negative number; otherwise the load fails with the existing
  corrupt-checkpoint error (`WORKFLOW_EXECUTION_ERROR`, and
  `checkpoint_file_corrupt` from `FileSystemWorkflowCheckpointStore`).
  Checkpoints saved without `usage` still load.
- A workflow error whose `details` hold `undefined` values (for example a
  `WORKFLOW_STEP_MISMATCH` on a step saved without `agentRevision`) made the
  failed checkpoint invalid, so the run failed with "Cannot persist an invalid
  workflow checkpoint" and the real error was lost. `WorkflowError.toJSON()`
  now returns `details` as a JSON projection (`undefined` and functions
  dropped, non-finite numbers as `null`, a `bigint` as a string), and
  `withWorkflowFailed` / `withWorkflowStepFailed` store a JSON-safe copy of
  any error, with an empty message replaced by `Workflow error <code>`. The
  original code and message are recorded.
- **No false isolation stop on an offered tool.** The Claude isolation check
  no longer stops a run with `EXTERNAL_AGENT_ISOLATION_VIOLATED` when the
  model or SDK reports an offered built-in under another spelling (for
  example `bash` for `Bash`). Tools added at start or later, built-ins that
  were not offered, unknown names in any case, and MCP names (never
  case-folded) are still caught.
- **A `tool_use` with an empty or missing name stops an isolated Claude run.**
  The check used to skip it. It now ends the run with
  `EXTERNAL_AGENT_ISOLATION_VIOLATED`, and the error message quotes each name.
- **One copy of each class across the entry points.** Each subpath was
  bundled on its own, so 10 classes existed twice in `dist`. For example,
  `WorkflowChangeAuthorityError`, `WorkflowChangeMismatchError` and
  `WorkflowHostMutationConflictError` thrown from inside
  `adk-llm-bridge/workflows/node` came from a second copy of the class, so
  `instanceof` against the class exported by `adk-llm-bridge/workflows` was
  false. The `.d.ts` files had the same problem: `ExternalAgent`,
  `ExternalAgentDefinitionRegistry` and `ToolGateway` were declared in both
  `adk-llm-bridge/agents` and `adk-llm-bridge/workflows`, and their `#private`
  members made the copies unrelated types, so
  `new ExternalAgentWorkflowFactory({ registry: new ExternalAgentDefinitionRegistry() })`
  failed to compile (TS2322) with the registry from `/agents`. Shared modules
  and their declarations are now emitted once under `dist/shared/`, and the
  package is smaller unpacked. `bun run ci` fails if a class is defined in
  more than one `dist` JavaScript file or declared in more than one `.d.ts`
  file, and the NodeNext consumer check passes an `/agents` registry to the
  `/workflows` factory.
- **Plugin and agent tool callbacks run for ADK tools given to an
  `ExternalAgent`.** Each bridged call runs the invocation's plugin
  `beforeToolCallback`, `onToolErrorCallback` and `afterToolCallback`, and the
  agent's own tool callbacks, in ADK's order; before, they never ran, so
  plugin guardrails, redaction and audit were skipped silently. A before
  callback's response replaces the call, an after callback's the result, and
  a throwing callback fails the call with `CALLBACK_FAILED` (a throwing before
  callback means the tool does not run).
- **A bridged tool's credential request no longer looks like success.**
  `toolContext.requestCredential()` returns a `CREDENTIAL_REQUIRED` error to
  the runtime (the request is in `actions.requestedAuthConfigs`), and the
  turn ends with an `EXTERNAL_AGENT_TOOL_CREDENTIAL_REQUIRED` error event.
  ADK's `adk_request_credential` flow is not supported for bridged tools.
- **Long-running bridged tools pause the turn.** A tool with `isLongRunning`
  (such as `LongRunningFunctionTool`) that returns no result is no longer
  reported as finished with `{ result: null }`: the agent emits the call with
  its id in `longRunningToolIds` and ends the turn, as ADK pauses an
  `LlmAgent`. A later `functionResponse` with that id resumes the agent. The
  runtime gets the result as a tool result in its user message, never in its
  instruction (a system prompt for the Claude SDK), and the instruction gets
  only a fixed note. Each call id is used once per turn and once overall.
  The runtime sees only the accepted answers: every other `functionResponse`
  part of the user's messages (a duplicate id, an unknown or another agent's
  id, a re-sent answer, a confirmation answer, earlier turns' results) is
  removed from what the driver gets. A result over 64 KiB (UTF-8 bytes of
  JSON), or more than 256 KiB in one turn, ends the turn with an
  `EXTERNAL_AGENT_TOOL_RESULT_TOO_LARGE` error event before the runtime
  starts; a smaller answer for the same call can follow.
- **The current user turn is sent once in a flattened prompt.** The history
  builder (Claude SDK prompt string, Codex input) added `userContent` again
  after the session's copy of the same message, because it compared the two by
  object identity while the history holds normalized copies; every flattened
  prompt carried the user's message twice. It now skips `userContent` only when
  the user's last message was written by the current invocation
  (`invocationId`) and has the same parts, so a repeated message ("yes",
  "continue") that the session does not hold yet is still sent as the current
  turn.
- **Array tool results are wrapped as `{ results: [...] }`**, as ADK does, for
  bridged ADK tools, their callback responses and the runtime's own tool
  results on the timeline (before: `{ result: [...] }`). Other non-object
  values stay `{ result }`.
- **An approved ADK confirmation that the runtime does not use fails the
  turn.** When the human approved a call and the runtime did not make it
  again on the answer turn, the call never ran but the turn looked
  successful. It now ends with an `EXTERNAL_AGENT_CONFIRMATION_UNUSED` error
  event naming the tool. An unused rejection is not an error.
- **Claude CLI runs report why they stopped and get tool spans.** A failed
  `result` line (for example `error_max_turns`) or an assistant `error` is now
  one `error` event classified from its subtype (`MAX_TURNS_EXCEEDED`, ...),
  not `CLAUDE_CLI_EXIT`. `tool_use` and `tool_result` blocks become
  `tool_call` and `tool_result` events, so each tool use gets an
  `execute_tool` span and each model call its own `call_llm`. Tool results are
  no longer emitted as model output text.
- **Claude SDK error subtypes are classified.** `model_not_found` is
  `INVALID_REQUEST`; `account_on_hold`, `verification_required` and
  `cloud_credential_error` are `AUTH_ERROR` (none recoverable), and
  `overloaded` is a recoverable `SERVER_ERROR`. Before, they were recoverable
  `CLAUDE_AGENT_SDK_ERROR`, so retries spent attempts on a bad model id. The
  error message keeps the SDK's readable text after the subtype.
- **`ClaudeAgentSdkDriver` releases the run's abort signal.** The listener on
  the run's abort signal is removed when the run ends, and the driver aborts
  its own controller after the SDK's teardown.
- **OpenAI-compatible requests always end with a user turn.** Like Anthropic
  and ADK's `GoogleLlm`, the OpenAI-compatible providers now apply ADK's
  `maybeAppendUserContent`: empty contents, or a history that ends on a model
  turn, get ADK's user turn. Both providers drop contents with no parts first.
- **Streamed tool calls and reasoning from loose gateways.** A tool-call name
  repeated on every fragment is no longer doubled. A fragment without `index`
  continues the last call (or starts one when its `id` is new), and a
  `reasoning_details` fragment without `index` continues the last entry of the
  same type. A tool call with an empty `id` gets a generated one.
- **A blank `apiKey` no longer hides a valid one.** For providers that require
  a key, an empty or blank instance or global `apiKey` counts as unset, so the
  global key or the environment applies. An instance option set to
  `undefined` (for example `organization`) no longer erases the global value
  in the provider headers.
- **Thought-only events are not collected as history.** An event whose only
  text is a thought no longer becomes an empty turn in the prompt an external
  agent receives.
- **A read-only denial names the path when the path is the reason.** A
  `read-only` request for a path outside `allowedPaths` was denied with the
  read-only message only; it now says the path is outside the allowed paths.
  The request is still denied either way.
- **A missing Codex SDK package is reported as such.** With the network off,
  `CodexSdkDriver` listed Codex's MCP servers before loading
  `@openai/codex-sdk`, so a host without the package and without a `codex`
  binary got `MISSING_BINARY` instead of `EXTERNAL_AGENT_DEPENDENCY_MISSING`
  with the install command. The package is now loaded first.
- **Read-only Claude CLI agents run the configured model.** `ClaudeCliDriver`
  mapped `read-only` to `--permission-mode plan`, and the CLI's plan mode runs
  a different model: a `--model haiku` run answered with Sonnet at about 25
  times the cost. `read-only` now maps to `--permission-mode dontAsk`, which
  keeps the model. Read-only still holds: the write and shell tools are
  removed, and every MCP tool is denied, also with `inheritHostConfig: true`
  (a host `permissions.allow` rule cannot let one through).
- **Token and reasoning parameters for current models.** `gpt-6-astra`,
  `gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-luna` and later releases fell through
  to `max_tokens` and lost `reasoning_effort`, because detection was a fixed
  list (`gpt-5*`, `o1`/`o3`/`o4`). It now parses the family and version.
  Fine-tuned ids (`ft:o4-mini-...:org::id`) are matched by their base model.
  `grok-*-non-reasoning` no longer receives `reasoning_effort`.
- External agent spans carry the real model: `gen_ai.request.model` is the
  configured model (never the provider id, such as `"claude"`), and
  `gen_ai.response.model` is the model the runtime reports.
- Coordinator mode no longer emits each sub-agent model call twice, and
  state-only events no longer produce `call_llm` spans.
- External agent `call_llm` and `execute_tool` spans have real durations (one
  model step; a tool call to its result), and the delegated sub-agent's
  `invoke_agent` span nests under the `execute_tool transfer_to_agent` span.
- No more `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED` warning on every coordinator run
  with sub-agents.
- Workflow HITL: with the default execution id, every turn while a run waits
  for input now goes to that run instead of starting a fresh one. A turn that
  answers nothing is rejected with `WORKFLOW_INPUT_MISMATCH`, or, if it repeats
  the original input, replays the finished steps and keeps waiting. A
  long-running tool call now counts as an interrupt even when it is not on the
  last event (as with ADK's `LlmAgent` and `LongRunningFunctionTool`), so
  the step waits instead of completing. ADK `NodeTool` calls are not
  interrupts themselves; a paused node's own request is. Gateway,
  `ToolGateway` and `ExternalAgent` delegations report the same interrupt.
- `CodexCliDriver` no longer emits raw `codex exec --json` lifecycle or unknown
  events (for example `{"type":"turn.started"}`) as assistant text. CLI errors
  go through the same classifier as the SDK driver: a usage cap is one
  non-recoverable `QUOTA_EXHAUSTED` event, and a `turn.failed` that
  repeats the previous `error` is dropped.
- `outputSchema` and tool parameter schemas with zod length or count
  constraints (`.min()`/`.max()` on arrays, strings and records) no longer fail
  with 400 on OpenAI and xAI. ADK emits these counts as strings
  (`minItems: "2"`); the bridge now sends integers on every provider path.
  Numeric bounds given as strings become numbers, and instance data (`default`,
  `example`, `examples`, `enum`, `const`) is copied verbatim.
- Tool-call IDs are synthesized and correlated so they never collide
  ([#87](https://github.com/pailat/adk-llm-bridge/issues/87)).
- Thought parts never carry empty text. ADK dropped such events from the
  context, which lost function calls on xAI and Anthropic reasoning turns.
- Anthropic: thinking with tools and `BuiltInPlanner` no longer returns 400,
  and streamed `redacted_thinking` blocks reach the final event.
- External agents:
  - the CLI drivers run on Node (they crashed with "Bun is not defined") and
    stop their subprocess on abort;
  - `ClaudeCliDriver` no longer emits the final answer twice;
  - Codex: `turn.failed` becomes an error event, "usage limit" errors are
    non-recoverable `QUOTA_EXHAUSTED`, and one failure gives one error
    event;
  - clones no longer share driver session state;
  - a sub-agent waiting for confirmation is reported to the coordinator as an
    interrupt, never as a successful empty result;
  - `readOnlyTools` matches tools by their original name.
- Workflows:
  - nested `WorkflowAgent`s work on the default checkpoint store;
  - steps left `running` after an abort or timeout are recorded as `interrupted`;
  - unbounded recursion in a script reports `WORKFLOW_LIMIT_EXCEEDED`;
  - `ownership.validate` accepts change entries with the optional `mode` field,
    which the Git worktree driver always sets.
- The published declaration files no longer contain a bare `private;` member
  (TS7008 under `strict` with `skipLibCheck: false`).
- Workflow HITL: a `NodeTool` call is no longer reported as a pending
  interrupt when the calling `LlmAgent` is a graph node of a
  `NodeTool`-wrapped ADK `Workflow` (at any depth) or when the `NodeTool` comes
  from a toolset. The interrupt scan recognizes the node run by ADK's
  `<tool>@<call id>` branch.
- Workflow HITL: re-entering a step that is still waiting, without an answer,
  emits its pending request and `step_waiting` again (long-running tool calls
  as an id-only marker, so the model never sees a call twice). An outer
  workflow or gateway delegation that re-enters a waiting inner workflow now
  waits on that request instead of completing.
- Workflow HITL: a step that failed earlier in the run no longer runs again on
  the answer turn. Re-running it changed the inputs of the later steps, so the
  answer failed with `WORKFLOW_STEP_MISMATCH` and the approval was lost.
- A failed workflow step's error `details` carry the agent's `causeCode` (the
  `errorCode` of its error event, for example `MODEL_NOT_FOUND`) and the
  gateway's `errorKind`.
- `step_started` reaches the consumer before the step's agent starts; it came
  after the agent's first event when the consumer awaited I/O per event.
- `FileSystemWorkflowCheckpointStore`: a lock release whose rename or
  directory sync fails after the checkpoint was written no longer fails the
  save (which left the coordinator on a stale revision, so later saves failed
  the CAS check); it logs `WORKFLOW_CHECKPOINT_LOCK_RELEASE_FAILED`. A lock
  lost to another owner still fails the save with
  `checkpoint_lock_ownership_lost`, and a lock with no valid owner with
  `checkpoint_lock_corrupt`. A load opens the file once with
  `O_NOFOLLOW` and reads through that handle, so a checkpoint swapped for a
  symlink after the check is rejected (`checkpoint_file_unsafe`) instead of
  read; a FIFO is rejected without blocking.
- The file-system checkpoint store, workspace adapter and Git lock remove the
  tombstone of a lock their owner released, so the state directories no
  longer grow by one directory per save or lease. A recoverer re-reads the
  owner after finding it dead and retires only a lock that still carries the
  dead token; tombstones of recovered locks are kept and collected offline.
- The canonical workflow hash throws on a boxed BigInt (`Object(1n)`), as
  `JSON.stringify` does, instead of hashing it as `{}`.
- Delegation (`run_adk_subagent` / native `transfer_to_agent`) and transfer
  targets see the coordinator's latest events (its text, the call and the
  transfer response) in their session view. A transfer target sees the user
  message once.
- Cancelling a Claude or Codex CLI run kills the CLI's whole process
  group on macOS and Linux (shells, MCP servers and other children it
  started), with SIGKILL after `killGraceMs` (default 2000 ms) if SIGTERM is
  ignored. Ctrl-C, SIGTERM and SIGHUP of the host reach the CLI's group, and
  the host still ends by that signal unless it handles it itself, with
  `process.on` or `process.once` (a `once` listener no longer made the bridge
  re-raise the signal and end the host before it drained). Process
  groups still running when the host exits are killed too. On Windows only
  the CLI process is signaled.
- `CodexCliDriver`: an empty `turn.failed` has a readable message; a non-JSON
  stdout line is logged as a warning instead of ending the run (also in
  `ClaudeCliDriver`); an explicit code such as
  `quota_exhausted` is classified as `QUOTA_EXHAUSTED`.
- The usage-cap rule no longer classifies resource limits ("memory usage limit
  exceeded") as `QUOTA_EXHAUSTED`. A subtype named like an
  `Object.prototype` member (`toString`) is no longer classified by accident.
- int64 count keywords given as digit strings (`minItems: "2"`, `maxLength`,
  ...) in `responseJsonSchema` and a tool's `parametersJsonSchema` are sent as
  integers on OpenAI-compatible providers and Anthropic, including nested
  sub-schemas; the rest of the schema is forwarded unchanged.
- A schema property named `__proto__` is no longer dropped (also for
  Gemini-style `responseSchema` / `parameters`).
- A file that is moved and edited can be committed by the Git worktree driver
  (inspect and prepare both report a deletion plus an addition; exact moves
  stay renames, paired in code-unit order).
- Git driver: owner-only execute bit as Git records it, and
  `core.fileMode=false` is honored; dangling in-tree symlinks are accepted
  consistently; `:name` paths are handled literally; a `\` in a worktree path
  fails with `GIT_WORKTREE_PATH_ESCAPE`; an invalid target ref fails with
  `GIT_CONFIGURATION_INVALID` instead of a raw exec error.
- A task whose driver throws an error with a throwing `code` getter or a
  Proxy finishes as `failed` instead of staying `running`; a task sweep
  reports such a store error as a failure instead of throwing, and the
  controllers rethrow the original error.
- `isWorkflowDefinition` returns `false` for fields of the wrong type or fields
  that throw when read, and `defineWorkflow` / `defineScriptWorkflow` throw
  `WORKFLOW_DEFINITION_INVALID`.
- A checkpoint whose stored interrupt events have malformed resume fields, or
  a non-object `actions` / `actions.stateDelta`, is rejected at load
  (`checkpoint_file_corrupt`) instead of crashing the resume; the checkpoint
  error-code allowlist is exhaustive by type.
- Workflow JSON snapshots reject symbol keys and sparse arrays and read each
  getter once; an own `__proto__` key (for example in an execution input from
  `JSON.parse`) stays a plain key instead of becoming the copy's prototype and
  blocking every later transition; a limits object with missing fields is
  rejected.
- Malformed ADK Content from a script (a `null` or scalar part, a non-string
  `role`) fails with `WORKFLOW_SCRIPT_INVALID` instead of a host `TypeError`;
  a journaled replay with such content fails with `WORKFLOW_ATTEMPT_MISMATCH`.
- Recorded error messages and codes are never cut inside a surrogate pair.
- `WorkflowOrchestrationControlError.details` is deep-frozen; default
  ownership ids use `crypto.randomUUID()`.
- Codex CLI sends the user's message, not only the instruction.
- A missing Claude Code executable in the Claude SDK driver is
  `MISSING_BINARY` and not recoverable, as in the other drivers.
- CLI exit errors are classified: auth, billing and quota failures are no
  longer marked recoverable. They are sorted by the last stderr line, so an
  earlier warning no longer makes a transient failure non-recoverable; the
  message keeps the last 4096 characters, and a stderr line without a newline
  is capped while it arrives. Codex CLI reports `CODEX_CLI_EXIT` for a failed
  exit without an error event, or after `turn.completed`, and sends one
  `completed` with the turn's usage.
- A `null` or non-object JSON line from a CLI, or an `error` line with a
  `null` or non-string detail, no longer crashes the run.
- A child process's `started`, `completed` / `complete` / `result` and
  `state_delta` lines no longer end the turn or change state: the run ends
  when the process exits, with one `completed`. Legacy `output` and
  `tool_call` lines are still read.
- `ExternalAgent` rejects an invalid `permissions` policy at construction
  (`InputValidationError`) and keeps a frozen copy; the gateway and the flag
  mapper treat an unknown policy as read-only.
- Array, scalar, `Date`, `Map` and class-instance results of bridged ADK tools
  are wrapped as `{ result }`.
- Bridged tool results are paired by exact name, so another MCP server's tool
  with the same suffix no longer takes the tool's actions.
- A retried call with malformed arguments no longer uses up the human's
  confirmation answer.
- With an `outputSchema`, integers beyond `Number.MAX_SAFE_INTEGER` in the
  agent's JSON answer (object, array or scalar) arrive as strings of their
  exact digits; declare such fields as `z.string()` or a union.
- The Claude and Codex CLI drivers and `SubprocessJsonlDriver.parseLine`
  keep integers beyond `Number.MAX_SAFE_INTEGER` exact, as strings, in the
  tool inputs and results they read from stdout.
- Sub-agent event titles show the query or tool name like the other titles.
- CLI and Claude SDK drivers validate `command`, `killGraceMs` and `maxTurns`
  at construction (`InputValidationError`).
- Anthropic honors `baseURL` from the instance, `setProviderConfig` and
  `registerAnthropic` (and `ANTHROPIC_BASE_URL`), and passes `timeout` and
  `maxRetries` to the SDK; the base URL is validated (`InputValidationError`,
  value not echoed).
- Base URLs and API keys from environment variables are trimmed, and a blank
  one counts as unset, as the provider SDKs do.
- An array `parametersJsonSchema` is ignored on Anthropic, as on
  OpenAI-compatible providers, instead of being sent as `input_schema` (which
  the API rejected with a 400).
- Anthropic `model_context_window_exceeded` is reported as `MAX_TOKENS`; a
  non-object tool input is a malformed call instead of `{}`.
- An OpenAI-compatible reply with no choices, or a 200 body without `choices`
  (an error object), is `NO_CHOICE` and, in `errorMode: "throw"`, a
  `ProviderLlmError`.
- Non-streaming Anthropic replies keep integers beyond
  `Number.MAX_SAFE_INTEGER` exact, as strings, in tool input and structured
  output, as streaming already did; declare such structured-output fields as
  `z.string()` or a union. An empty or malformed body is `ANTHROPIC_ERROR`.
- A connection that drops after the finish chunk, before the trailing usage
  chunk or `[DONE]`, no longer turns a complete streamed reply into
  `<PREFIX>_ERROR`: the final response is kept, without the missing usage.
- `FileSystemWorkspaceAdapter` drops expired leases written by older releases
  whose paths the new grammar rejects; a live one fails with
  `WORKFLOW_WORKSPACE_STATE_INCOMPATIBLE`.
- A task sweep without `limit` defaults to `min(100, maxSweepTasks)`.
- Git: an abort during a command rejects with the signal's reason; a timeout
  says "timed out after N ms".
- Codex CLI stderr on a successful exit is logged as a `CODEX_CLI_STDERR`
  warning instead of an error event.
- A `null` credential and `driverOptions: null` count as unset instead of
  throwing a TypeError.
- `normalizeSchema` lowercases each name in a `type` array
  (`["STRING", "NULL"]` becomes `["string", "null"]`), not only a single
  `type` string.
- `AgentInvocationGateway` joins the text parts of one event with a newline,
  as ADK's `AgentTool` does, instead of with nothing.

- `WorkflowAgent.clone()` and `ScriptWorkflowAgent.clone()` threw a
  TypeError: the agents passed only part of their config to `BaseAgent`. The
  whole config is forwarded now, so a clone keeps the definition and adapters.

- Windows: a workspace or repository mutation lock taken by another process
  between the occupancy check and the publishing rename is waited for instead
  of failing the mutation. Windows reports a rename onto a non-empty directory
  as `EPERM`, which the checkpoint store already treated as contention.
- Windows: a delayed recovery of an abandoned lock (the checkpoint store, and
  the workspace and repository mutation locks) failed with `EPERM` when another
  recoverer had already retired the same lock, instead of waiting for the new
  owner. `MoveFileExW` never replaces a directory, so Windows reports a rename
  onto the existing tombstone as `EPERM`, not `EEXIST`. That `EPERM` now counts
  as the collision when a directory (the tombstone) is at that path; any other
  `EPERM` still fails.
- Windows: loading a checkpoint could read through a symlink swapped in after
  the store checked the path, because Windows has no `O_NOFOLLOW` and the open
  follows it. On every platform the load now checks the path with `lstat`
  (refusing a symlink before opening it) and reads only when the path names
  the opened file (device and inode; volume and file id on Windows). A file a
  concurrent save renamed over the path is read; a path that became a symlink
  or names another file fails with `checkpoint_file_unsafe` everywhere. On
  Linux kernels older than about 4.19, overlayfs can report different device
  and inode numbers to `stat` and `fstat`, which fails every load there; keep
  the checkpoint root on a volume.
- Windows: releasing a lock (the checkpoint store, and the workspace and
  repository mutation locks) retries a rename that a waiter's open `owner.json`
  blocks (`EPERM`, `EBUSY`, `EACCES`; within a time budget, see the entry on
  the checkpoint publish below) instead of leaving the lock behind under a live
  process.
- Linux and Windows: a checkpoint save that waited while the lock was
  released and taken by another writer could fail with
  `checkpoint_lock_corrupt`. The new lock directory often reuses the old one's
  inode number (ext4, NTFS), so the store took it for the same lock without
  its owner. The store now holds the lock directory open while it reads the
  owner, so its number cannot be reused in between.
- Windows: the file-system checkpoint store failed every save
  (`checkpoint_lock_candidate_failed`, `EPERM` from `fsync`), because Windows
  cannot flush a directory. The checkpoint store, the workspace adapter and the
  repository mutation lock now skip the directory flush on Windows only, where
  NTFS journals the rename; a save that already resolved can still be lost to a
  power failure right after it. File contents are flushed on every platform.
  Elsewhere a failed directory flush is an error, including the codes the
  workspace and repository locks used to ignore; a lock whose flush fails
  right after it is taken is released instead of left behind.
- Windows: saving a checkpoint failed with `checkpoint_write_failed` when
  another process held the checkpoint file open, such as a reader or another
  saver, because the rename that publishes the file is refused (`EPERM`,
  `EBUSY`, `EACCES`) while the handle is open. The file-system checkpoint store
  and the file-system workspace adapter now retry that rename. The checkpoint
  lock release, which retried a fixed 5 times 20 ms apart, uses the same retry:
  a 5 second budget with jittered exponential backoff (5 ms doubling to
  250 ms), so many polling waiters cannot exhaust it. Any other error fails at
  once, and a rename still blocked after the budget fails with its own error.
  On macOS and Linux a rename is not blocked by an open file, so the retry
  does not run in the normal path; but `EPERM` and `EACCES` there are also real
  permission errors (a read-only directory, say), and a save that hits one now
  fails with the same error after the 5 second budget, not at once.
  On Windows a save waits up to 5 s for other processes that hold the
  checkpoint file open (readers, other savers) to release it, then fails with
  `checkpoint_write_failed` (`details.causeCode` `EPERM`, `EBUSY` or
  `EACCES`; `details.waitedMs` is the time waited). A reader that keeps the
  file open almost continuously can make saves fail: read with open, read,
  close, and do other work between reads. Antivirus scanners, indexers and
  editors that watch the checkpoint directory can hold files open too.
  See [Checkpoint commit semantics](docs/workflow-durability.md#checkpoint-commit-semantics).
  Known limitation on Windows: several saves of the same checkpoint at once
  (from one or more processes) can fail to take the lock
  (`checkpoint_lock_acquire_failed`, `EPERM`) instead of waiting; see
  [issue 117](https://github.com/pailat/adk-llm-bridge/issues/117).

### Docs

- `docs/migration-0.7.md` and `docs/external-agent-isolation.md`: the Codex CLI
  driver runs through the shared run loop and still needs no SDK; the Codex SDK
  pin is `0.167.2`.
- `docs/external-agent-isolation.md`: the per-run `/tmp/adk-claude-*` temp
  directory of the Claude drivers stays behind when the host is killed with
  `SIGKILL` before the run ends; how a host cleans stale ones safely.
- `docs/workflow-durability.md`: writing your own checkpoint store, with
  `workflowCheckpointRevision`, `assertWorkflowCheckpointSize`,
  `workflowCheckpointByteLength`, `workflowCheckpointSizeLimitError` and
  `stableSerializeWorkflowValue`; a step tool can write the parent's
  checkpoint in session state (who can write the checkpoint); and re-sending
  an answer after a resumed step's continuation failed can run the approved
  tool again.
- `AgentInvocationResume`: the gateway trusts `resume.events` from the caller
  and does not guard against replay; consume each interrupt once.
- `docs/external-agent-isolation.md`: how bridged ADK tool names are rewritten
  (`adk_tool__` prefix, sanitized, 64 characters, `_2` suffixes); how the
  confirmation protocol differs from ADK's (bridge ids and payload, matching
  by tool name and arguments, one request per turn); which `EXTERNAL_AGENT_*`
  codes are policy refusals and which are agent events; and that the
  case-insensitive built-in name match also applies to the start check, the
  `PreToolUse` hook and the `canUseTool` wrapper.
- `docs/workflow-control-plane.md`: which error class carries which code type.
- `docs/workflow-durability.md`: how to clear a stuck checkpoint lock while
  writers may run (rename the `.lock` directory away, then delete it; a
  recursive delete in place makes a concurrent writer fail with
  `checkpoint_lock_corrupt`).
- `docs/external-agent-isolation.md` and `docs/migration-0.7.md`: a "Planned
  changes" note: 0.8 is planned to replace the CLI drivers' `args` denylist
  with an allowlist, so other flags would need `allowPolicyOverrideArgs`.
- `docs/telemetry-span-names.md`: which spans ADK 2.5 creates and which the
  bridge creates, and the content capture rule they share.

### Known limitations

- The bridge's own spans keep the ADK 2.4 names and attributes (`call_llm`,
  `execute_node`, content in `gcp.vertex.agent.*` attributes) next to ADK
  2.5's spans; a later release moves them to ADK 2.5's schema in one step. See
  [Span names and ADK 2.5](./docs/telemetry-span-names.md).

## [0.5.3] - 2026-06-19

### Added

- **Native model config passthrough** ([#76]). The provider converters now
  forward the full `LlmRequest.config` (a `@google/genai` `GenerateContentConfig`)
  to each provider instead of dropping everything but `systemInstruction`,
  `contents`, and tool `functionDeclarations`. Covers both the OpenAI-compatible
  family (OpenAI/xAI/OpenRouter/AI Gateway/Custom) and the Anthropic native
  provider:
  - Sampling/generation config (`temperature`, `topP`, `topK`,
    `maxOutputTokens`, `stopSequences`, `seed`, presence/frequency penalties,
    `candidateCount`, logprobs).
  - `tool_choice` (from `toolConfig.functionCallingConfig`).
  - `finishReason` (provider finish/stop reason → ADK `FinishReason`).
  - Streaming token usage (OpenAI `stream_options.include_usage`).
  - Multimodal image input (`inlineData`/`fileData` → OpenAI `image_url` /
    Anthropic image + document blocks).
  - Structured output (`responseSchema` → OpenAI `response_format` json_schema /
    Anthropic forced `json_output` tool).
  - Reasoning/thinking input + output (`thinkingConfig` → OpenAI
    `reasoning_effort`, model-gated with `max_completion_tokens`; Anthropic
    extended thinking with a signed thinking-block round-trip), surfaced as ADK
    thought parts + `thoughtsTokenCount`.
  - Anthropic prompt caching (opt-in instance config).
  - Gemini-only tools/config are filtered cleanly with a one-time warning.
  Provider-API forbidden combinations are reconciled and verified against the
  live APIs (e.g. Anthropic drops sampling params and forced `tool_choice` when
  thinking is enabled). Public API is additive; no existing signatures changed.

### Changed

- Tested and built against `@google/adk@1.2.0` ([#75]): dev dependency bumped to
  `^1.2.0`, peer range tightened to `>=0.5.0 <2`, and all examples updated to
  `@google/adk@^1.2.0`. `src/` is compatible with both 0.5.x and 1.2.x.
- Examples: `express-server` uses the `Context` type (the non-existent
  `ToolContext` import is gone) and reports `updatedAt` from `listSessions`; all
  examples bumped `zod` to `^4.2.1` for ADK 1.2.0 type compatibility.

### Fixed

- Hardening from an internal review of the passthrough feature (all additive,
  no public API change):
  - **Anthropic structured output now works with ADK `outputSchema`/`outputKey`.**
    The emulated `json_output` tool result is surfaced as JSON **text** (not a
    dispatchable `functionCall`), so ADK populates `session.state[outputKey]`
    and treats the turn as final — matching the OpenAI path.
  - Anthropic `maxOutputTokens <= 0` no longer sends `max_tokens: 0` (rejected
    by the API); it falls back to the instance default.
  - Anthropic `thinkingConfig.thinkingBudget <= 0` now disables thinking
    (consistent with the OpenAI path) instead of forcing it on at the minimum
    budget.
  - OpenAI-compatible: `candidateCount`/`n` is dropped for reasoning models
    (gpt-5/o-series reject `n > 1`), and `top_logprobs` is clamped to `0..20`.
  - A one-time warning is emitted when image parts on a non-user turn are
    dropped, and when a forced `tool_choice` is downgraded under Anthropic
    extended thinking.

### Docs

- Documented the upstream `@google/adk-devtools` web-UI "Sessions" tab
  limitation and clarified the `LLMRegistry.register` vs factory-pattern
  distinction.

## [0.5.2] - 2026-06-18

### Fixed

- **Runtime import from the package entry now works again** ([#73]). `0.5.1`'s
  `dist/index.js` was a single `export { ... }` statement referencing ~40
  symbols that were never declared, so `import { Custom } from "adk-llm-bridge"`
  failed at runtime (`Export 'AIGateway' is not defined` on Node, `"Custom" is
  not declared in this file` on Bun). Root cause: the build bundled+minified the
  pure re-export barrel `src/index.ts` into one file with `"sideEffects": false`,
  so dead-code elimination dropped the bindings while keeping the export list.

### Changed

- Build migrated from a hand-rolled `Bun.build()` script to
  [`bunup`](https://bunup.dev), which emits the JS and matching `.d.ts` from one
  plan (no more JS/types structure mismatch).
- Removed `"sideEffects": false` from `package.json`. **Note for consumers:** the
  package no longer asserts it is side-effect-free, so bundlers are more
  conservative when tree-shaking unused re-exports. Registration is still
  explicit (no import-time side effects), so this is safe; it only affects how
  aggressively a downstream bundler can drop unused modules.
- `prepublishOnly` and `ci` now run packaging gates: `publint --strict` and
  `@arethetypeswrong/cli --pack --profile esm-only`.
- Pinned the toolchain to Bun 1.3.14 / Node 25.9.0 via `mise.toml`.
- Examples refreshed to each provider's current model (AI Gateway / Anthropic
  `claude-sonnet-4.6`, OpenAI `gpt-5.5`, xAI `grok-4.3`, OpenRouter
  `z-ai/glm-5.2`) and bumped to depend on `^0.5.2`.

### Removed

- `scripts/build.ts` and `scripts/fix-declaration-imports.mjs` (superseded by
  `bunup`, which emits correct ESM import specifiers).

[0.7.7]: https://github.com/pailat/adk-llm-bridge/releases/tag/v0.7.7
[0.7.6]: https://github.com/pailat/adk-llm-bridge/releases/tag/v0.7.6
[0.7.5]: https://github.com/pailat/adk-llm-bridge/releases/tag/v0.7.5
[0.7.4]: https://github.com/pailat/adk-llm-bridge/releases/tag/v0.7.4
[0.7.3]: https://github.com/pailat/adk-llm-bridge/releases/tag/v0.7.3
[0.7.2]: https://github.com/pailat/adk-llm-bridge/releases/tag/v0.7.2
[0.7.1]: https://github.com/pailat/adk-llm-bridge/releases/tag/v0.7.1
[0.7.0]: https://github.com/pailat/adk-llm-bridge/releases/tag/v0.7.0
[0.5.3]: https://github.com/pailat/adk-llm-bridge/releases/tag/v0.5.3
[0.5.2]: https://github.com/pailat/adk-llm-bridge/releases/tag/v0.5.2
[#73]: https://github.com/pailat/adk-llm-bridge/issues/73
[#75]: https://github.com/pailat/adk-llm-bridge/pull/75
[#76]: https://github.com/pailat/adk-llm-bridge/pull/76
