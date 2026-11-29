### Changed

- **Agent SDKs at their latest versions**: the optional peer
  `@openai/codex-sdk` is now exactly `0.167.2 || 0.172.0` (it was
  `0.167.2`), and the development pin is `0.172.0`, which bundles
  `@openai/codex` 0.172.0. 0.172.0 still writes the prompt to codex's stdin
  with no `error` listener, so `CodexSdkDriver` keeps its contained exec; the
  SDK's `dist/` is byte-identical to 0.167.2's, so the copy is unchanged and
  the driver contains both versions. Install `@openai/codex-sdk@0.172.0`;
  0.167.2 keeps working. Any other version is still refused with
  `EXTERNAL_AGENT_DEPENDENCY_MISSING` unless `allowUncontainedCodexSdk` is
  set, and `CODEX_SDK_INPUT_NOT_DELIVERED` stays the error for a prompt
  codex did not read. The optional peer `@anthropic-ai/claude-agent-sdk`
  moves from `>=0.3.319 <0.4` to `>=0.3.332 <0.4` (Claude Code 2.1.332);
  on 0.3.319 to 0.3.331, upgrade it to 0.3.332 or later, or your package
  manager reports a peer conflict.
  `@google/genai` stays on 2.x (`>=2.29.1 <3`, development pin 2.32.0),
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
