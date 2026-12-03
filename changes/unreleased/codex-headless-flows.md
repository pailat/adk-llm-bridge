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

### Fixed

- Plugin-provided Codex MCP servers no longer receive incomplete transport
  overrides that prevent Codex 0.173 from starting.
