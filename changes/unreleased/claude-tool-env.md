### Added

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
