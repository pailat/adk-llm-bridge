### Added

- Report MCP tool calls per server in `customMetadata.externalAgentRun.mcpToolCalls` (`calls`, `errors` and calls per tool) for the Claude Agent SDK and Codex drivers. The Codex CLI driver's `maxToolEvents` cap does not reduce the counts. The Codex CLI driver now sets `metadata.mcp` on `mcp_tool_call` events.
- Return images from tool results as `artifact` events (`ExternalAgentArtifactEvent`): PNG, JPEG, WebP and GIF, up to 8 MiB each and 32 per run. The `tool_result` keeps a small `{ type: "image", artifact: <sha256>, ... }` reference instead of the base64, and `externalAgentRun.artifacts` counts them. `ExternalAgent` surfaces each one as an ADK event with an `inlineData` part and `customMetadata.externalAgentArtifact`.
