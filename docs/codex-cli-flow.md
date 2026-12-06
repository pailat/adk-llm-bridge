# Codex CLI calls for headless flows

`CodexCliDriver` uses the machine's Codex login when no credential is supplied.
It does not require an API key. `HOME` and `CODEX_HOME` reach both MCP listings
and `codex exec --json`; a custom `CODEX_HOME` selects that directory's login
and configuration. The bridge does not perform a login or validate credentials
itself.

When `permissions.allowNetwork` is absent or false, both Codex drivers disable
plugins and apps with `features.plugins=false` and `features.apps=false` on
listings and execution. They list configured MCP servers with those features
off, disable only the listed servers, then list again with the overrides to
verify that no server remains enabled. A remaining server produces
`EXTERNAL_AGENT_NETWORK_UNENFORCEABLE`, naming the server, before execution.
This avoids creating incomplete transport tables for plugin-only servers such
as `codex_app`. Callers that want inherited MCP servers can explicitly set
`permissions.allowNetwork: true` (which also permits network access).

Custom `listMcpServers` implementations must apply `configOverrides` to each
listing. With `enabledOnly: true`, return only enabled servers. Listing or
verification failure refuses the run; the existing `allowUnenforcedNetwork`
opt-out permits an initial listing failure, but a positively identified server
that remains enabled is always refused.

The CLI emits `tool_call` and `tool_result` events directly from the JSON stream.
Calls retain the full `input` and add `metadata.shortArgs` (at most 240
characters). Results retain output and error text, and add `metadata.status`,
`metadata.exitCode` when reported, and `metadata.durationMs` measured between
receipt of a matching start and result. Duration is absent when no start was
observed. `metadata.failureKind` distinguishes `infrastructure` (for example a
gRPC code-mode host timeout) from `command` failures. A standalone host timeout
error uses `CODEX_TOOL_HOST_FAILURE`. No rollout files are read.

The CLI driver stops Codex with `CODEX_TOOL_HOST_FAILURE` as soon as stdout or
stderr reports that the code-mode host failed to open or that its executable
was not found. Usage that Codex already reported is kept on the final
`completed` event. A launch that emits no recognized JSONL event within
`startupTimeoutMs` (default 30000) is stopped with `CODEX_CLI_STARTUP_TIMEOUT`.
After the first event, only the caller's deadline bounds the turn.

`maxToolEvents` caps the number of reported tool calls per run, retaining the
matching results for admitted calls. Zero suppresses tool events; omission
leaves them unlimited. This caps reporting, not the agent's actual tool use.
Arguments and results are not redacted by the driver; callers own redaction.
The driver does not log tool arguments or results at info level.

Both Claude drivers disable runtime background tasks by default through
`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`. `allowBackgroundTasks: true` enables
them, but a turn ending with runtime-reported work alive still emits
`EXTERNAL_AGENT_BACKGROUND_TASK_PENDING` and exits with code 1. Tracking accepts
full `background_tasks_changed` snapshots and `task_started` / terminal
`task_notification` events. Once a snapshot is observed, snapshots alone are
authoritative because their ordering relative to notifications is unspecified.
Foreground starts and ambient watchers in snapshots are ignored by default.
Set `includeAmbientBackgroundTasks: true` on either Claude driver to also fail
when a Monitor watcher or other runtime-reported ambient task remains alive.

A Bash `run_in_background` task or Monitor is detectable when Claude reports
its task lifecycle. Raw shell detachment (`&`, `nohup`) does not reliably expose
a PID or terminal status in these streams. Detecting whether such a process is
still alive belongs to the caller's process/container supervision; command
text alone cannot establish liveness. The bridge does not claim that an empty
task set proves no detached process exists.
