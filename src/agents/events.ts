/** Lifecycle and output events emitted by external coding-agent runtimes. */
export type ExternalAgentEvent =
  | ExternalAgentStartedEvent
  | ExternalAgentOutputEvent
  | ExternalAgentToolCallEvent
  | ExternalAgentToolResultEvent
  | ExternalAgentArtifactEvent
  | ExternalAgentErrorEvent
  | ExternalAgentStateDeltaEvent
  | ExternalAgentCompletedEvent;

/** The runtime has started a run. Drivers emit it once, first. */
export interface ExternalAgentStartedEvent {
  type: "started";
  /** Runtime-assigned id of the run, when it reports one. */
  runId?: string;
  /** Id of the provider that is running. */
  providerId: string;
  /**
   * Model id the runtime reports at the start of the run: the Claude
   * main-loop model of `system/init` (Agent SDK and CLI). Drivers that do not
   * set `reportsResolvedModel` may report one for diagnostics, and
   * `ExternalAgent` ignores it then; Codex reports none. See
   * {@link ExternalAgentModelInfo}.
   */
  model?: string;
  /**
   * Set when the runtime may route this run's turns to a model other than
   * the requested one (for example a planning mode with its own router). The
   * run's model status is then `unsupported`.
   */
  modelRouting?: "plan-mode";
  /** Epoch milliseconds when the event was produced. */
  timestamp?: number;
}

/**
 * Key of the `metadata` a child process printed, in an event's `metadata` and
 * in the ADK event's `customMetadata`.
 *
 * @remarks
 * A child process can print a stdout line that is already shaped like a
 * bridge event (`output`, `tool_call` or `tool_result`) with its own
 * `metadata` object. The drivers keep that object, unchanged, under this one
 * key and never at the top level, so a child cannot set or shadow a key the
 * bridge writes to `customMetadata` (`costUsd`, `externalAgentModel`,
 * `title`, `externalAgent`, ...). Read it as `customMetadata.childMetadata`
 * and treat it as untrusted.
 */
export const EXTERNAL_AGENT_CHILD_METADATA_KEY = "childMetadata";

/** Key of {@link ExternalAgentModelInfo} in the `customMetadata` of an ADK event. */
export const EXTERNAL_AGENT_MODEL_METADATA_KEY = "externalAgentModel";

/** Key of {@link ExternalAgentRunReport} in the `customMetadata` of an ADK event. */
export const EXTERNAL_AGENT_RUN_METADATA_KEY = "externalAgentRun";

/**
 * Cost, turns, exit code and kept session of one external agent run, from
 * its `completed` event.
 *
 * @remarks
 * `ExternalAgent` writes it to `customMetadata.externalAgentRun` of the event
 * that carries the run's usage and model info (the held final event, else
 * the last error event, else a content-less event of its own when the run
 * ended on a tool result or had no text), when the `completed` event has
 * any of its fields. An event of its own is added only for token usage, a
 * cost, a turn count or a session id: an exit code or a usage scope alone
 * rides only on an existing carrier. When the cost covers this run only (`scope` is not
 * `"session"`), the same event also gets `customMetadata.costUsd`, so the
 * invocation gateway's `usage.costUsd` includes it. A session total is not
 * written there, because adding it to earlier runs would count them twice.
 */
export interface ExternalAgentRunReport {
  /** `usage.totalCostUsd` of the run; see `scope`. */
  costUsd?: number;
  /** Provider-reported USD amounts keyed by billed model; see `scope`. */
  costByModelUsd?: Record<string, number>;
  /**
   * MCP tool calls of the run by server, from the `tool_call` and
   * `tool_result` events that carry `metadata.mcp`. Absent when the run made
   * none. Counts are of real calls: a driver's `maxToolEvents` cap (Codex
   * CLI) drops events from the stream but not from these counts.
   */
  mcpToolCalls?: Record<string, ExternalAgentMcpServerCalls>;
  /** Evidence the run returned, see {@link ExternalAgentArtifactEvent}. Absent when none. */
  artifacts?: ExternalAgentArtifactCounts;
  /** `numTurns` of the run. */
  turns?: number;
  /** `usage.scope` of the run, when the driver reported it. */
  scope?: "run" | "session";
  /** `exitCode` of the run's `completed` event, when the driver set one. */
  exitCode?: number;
  /** `sessionId` of the run's `completed` event, when the driver set one. */
  sessionId?: string;
}

/** MCP tool calls of one server in one run. */
export interface ExternalAgentMcpServerCalls {
  /** Calls the runtime made to this server. */
  calls: number;
  /** Calls that ended in an error. */
  errors: number;
  /** Calls by tool name. */
  tools: Record<string, number>;
}

/** How many artifacts a run produced, by kind. */
export interface ExternalAgentArtifactCounts {
  /** Image artifacts emitted (not the omitted ones). */
  images: number;
  /**
   * Images left out because of the per-image size cap (`size`) or the
   * per-run count cap (`count`). Present only when some were left out: the
   * evidence of the run is then incomplete.
   */
  omitted?: { size?: number; count?: number };
}

/**
 * The model of one external agent run, as far as a trusted runtime tells.
 *
 * @remarks
 * `ExternalAgent` writes it to `customMetadata.externalAgentModel` of the run's
 * held final event, or of its last error event when the run has no final
 * text. Partial events never carry it. Only a driver whose
 * `reportsResolvedModel` is `true` has its reported model trusted, and a
 * `started` event with `modelRouting: "plan-mode"` forces `unsupported`.
 * Compare `requested` with `resolved` only for a full model id: an alias such
 * as `opus` always differs from the full id the runtime reports.
 */
export interface ExternalAgentModelInfo {
  /** The driver's configured `model`; absent when it had none (runtime or host default). */
  requested?: string;
  /**
   * The model the runtime reported, set only with `status: "reported"`. For
   * Claude this is the main-loop model at the start of the run (`system/init`);
   * a mid-run fallback or refusal switch shows only in `usage.byModel`, not
   * here.
   */
  resolved?: string;
  /**
   * `reported`: the driver sets `reportsResolvedModel: true` and the run's
   * `started` or `completed` event carried a model.
   * `not-reported`: the driver sets `reportsResolvedModel: true` and neither
   * event carried one.
   * `unsupported`: the driver does not set `reportsResolvedModel: true`, or the
   * run is routed (`modelRouting`); any model on its events is ignored.
   */
  status: "reported" | "not-reported" | "unsupported";
  /** The driver's `smallFastModel` pin; absent when unset or unsupported. */
  smallFast?: string;
  /**
   * Every model this run billed, sorted. It is the keys of the run's
   * `usage.byModel`; when the breakdown is absent, a
   * driver that sets `reportsResolvedModel: true` contributes the model of
   * its `completed` event instead, unless that model came from the start of
   * the run (`modelFromInit`). Absent when neither exists (Codex, a run whose runtime reported no model usage), never an empty guess.
   */
  used?: string[];
  /**
   * The entries of `used` that are none of `requested`, `resolved` or
   * `smallFast`, sorted. Present (maybe empty) exactly when `used` is. An
   * alias in `requested` or `smallFast` matches nothing here: pass full ids.
   * It is never an error: the run already ran and was billed.
   */
  unexpected?: string[];
  /**
   * `["UNEXPECTED_MODEL"]`, set only when the driver was built with
   * `requireExplicitModel` and `unexpected` is not empty, so a dashboard can
   * filter on it.
   */
  warnings?: ["UNEXPECTED_MODEL"];
}

/** Text produced by the runtime. */
export interface ExternalAgentOutputEvent {
  type: "output";
  /** The text. */
  content: string;
  /** Subprocess stream the text came from, for CLI runtimes. */
  stream?: "stdout" | "stderr";
  /** The text is an incremental chunk, not a complete message. */
  partial?: boolean;
  /** The text ends the model turn. */
  turnComplete?: boolean;
  /**
   * Driver-specific data attached to the output. `ExternalAgent` copies it
   * into the ADK event's `customMetadata`. Metadata a child process printed
   * is under {@link EXTERNAL_AGENT_CHILD_METADATA_KEY} only.
   */
  metadata?: Record<string, unknown>;
  /** Epoch milliseconds when the event was produced. */
  timestamp?: number;
}

/** The runtime called one of its tools. */
export interface ExternalAgentToolCallEvent {
  type: "tool_call";
  /** Tool name as the runtime reports it. */
  name: string;
  /** Arguments of the call. */
  input?: unknown;
  /** Id that pairs the call with its {@link ExternalAgentToolResultEvent}. */
  callId?: string;
  /**
   * Driver-specific data attached to the call. `ExternalAgent` copies it
   * into the ADK event's `customMetadata`. Metadata a child process printed
   * is under {@link EXTERNAL_AGENT_CHILD_METADATA_KEY} only.
   */
  metadata?: Record<string, unknown>;
  /** Epoch milliseconds when the event was produced. */
  timestamp?: number;
}

/** A tool call the runtime made has finished. */
export interface ExternalAgentToolResultEvent {
  type: "tool_result";
  /** Tool name as the runtime reports it. */
  name: string;
  /** Value the tool returned. */
  result: unknown;
  /** Id of the matching {@link ExternalAgentToolCallEvent}. */
  callId?: string;
  /** Error message when the tool call failed. */
  error?: string;
  /**
   * Driver-specific data attached to the result. `ExternalAgent` copies it
   * into the ADK event's `customMetadata`. Metadata a child process printed
   * is under {@link EXTERNAL_AGENT_CHILD_METADATA_KEY} only.
   */
  metadata?: Record<string, unknown>;
  /** Epoch milliseconds when the event was produced. */
  timestamp?: number;
}

/** Largest decoded size of one image artifact; a larger image is omitted. */
export const EXTERNAL_AGENT_ARTIFACT_MAX_BYTES = 8 * 1024 * 1024;

/** Most image artifacts one run emits; later images are omitted. */
export const EXTERNAL_AGENT_ARTIFACT_MAX_IMAGES = 32;

/** Key of the artifact's description in the `customMetadata` of its ADK event. */
export const EXTERNAL_AGENT_ARTIFACT_METADATA_KEY = "externalAgentArtifact";

/**
 * An image a tool returned, taken out of its `tool_result`.
 *
 * @remarks
 * Drivers read image blocks from tool results (MCP image content with
 * `data` and `mimeType`, and Anthropic image blocks with a base64 `source`),
 * emit one artifact per image right after the result,
 * and replace the image in the result with a reference
 * `{ type: "image", artifact: <sha256>, mimeType, bytes }` so the base64 is
 * not carried twice. Only `image/png`, `image/jpeg`, `image/webp` and
 * `image/gif` with valid base64 are taken; anything else stays in the result
 * unchanged. An image over {@link EXTERNAL_AGENT_ARTIFACT_MAX_BYTES} or past
 * {@link EXTERNAL_AGENT_ARTIFACT_MAX_IMAGES} in one run gets no artifact and
 * its reference carries `omitted: "size"` or `omitted: "count"` (no
 * `artifact`), with one warning per run. The run's secret scrubber does not
 * touch `data`.
 *
 * `ExternalAgent` surfaces it as an ADK event with an `inlineData` part and
 * `customMetadata.externalAgentArtifact` (everything but `data`).
 */
export interface ExternalAgentArtifactEvent {
  type: "artifact";
  /** What the artifact is. */
  kind: "image";
  /** `image/png`, `image/jpeg`, `image/webp` or `image/gif`. */
  mimeType: string;
  /** The image bytes, base64. */
  data: string;
  /** Decoded size in bytes. */
  bytes: number;
  /** Hex SHA-256 of the decoded bytes; the `artifact` of the reference in the result. */
  sha256: string;
  /** `callId` of the tool call that returned it. */
  toolCallId?: string;
  /** The tool that returned it; `server` is set for an MCP tool. */
  source: { server?: string; tool: string };
  /** Epoch milliseconds when the event was produced. */
  timestamp?: number;
}

/** The run failed or the runtime reported an error. */
export interface ExternalAgentErrorEvent {
  type: "error";
  /** Human-readable error message. */
  message: string;
  /** Machine-readable error code, when the runtime or driver classified the error. */
  code?: string;
  /**
   * Whether retrying the run could succeed (for example after a rate limit).
   * `false` marks a condition a retry will not fix, such as auth, billing or
   * exhausted quota. Absent means the driver did not classify the error.
   */
  recoverable?: boolean;
  /** Epoch milliseconds when the event was produced. */
  timestamp?: number;
}

/** Changes to ADK session state that `ExternalAgent` merges into the event's actions. */
export interface ExternalAgentStateDeltaEvent {
  type: "state_delta";
  /** Keys and values to write to the session state. */
  stateDelta: Record<string, unknown>;
  /** Epoch milliseconds when the event was produced. */
  timestamp?: number;
}

/**
 * Token usage and cost reported by an external runtime.
 *
 * @remarks
 * Drivers leave out what the runtime does not report; they never send zeros
 * for unknown values. The counters cover one run (`scope: "run"`) unless
 * `scope` says they are a session total: do not add `"session"` usage to the
 * usage of earlier runs.
 */
export interface ExternalAgentUsage {
  /**
   * Input tokens NOT served from or written to the prompt cache (Anthropic
   * semantics). A runtime that reports cached tokens inside its input count
   * (OpenAI/Codex `input_tokens` includes `cached_input_tokens`) subtracts
   * them here. The prompt size is the sum of `inputTokens`,
   * `cacheReadInputTokens` and `cacheCreationInputTokens`.
   */
  inputTokens?: number;
  /** Tokens the model generated. */
  outputTokens?: number;
  /** Input tokens read from the prompt cache. */
  cacheReadInputTokens?: number;
  /** Input tokens written to the prompt cache. */
  cacheCreationInputTokens?: number;
  /** Cost in US dollars, when the runtime reports it; see `scope`. */
  totalCostUsd?: number;
  /**
   * What the counters and cost cover. `"run"`: this run only. `"session"`: the
   * runtime session's total so far, earlier runs included, so do not add it to
   * the usage of earlier runs.
   *
   * Claude reports session-cumulative values on a resumed session. The Agent
   * SDK driver subtracts the previous result of the same session that it ran
   * itself and reports `"run"`. That baseline is in memory only (the last 256
   * sessions), so these runs report `"session"`:
   * - the first run of a session resumed from outside this driver instance
   *   (restart, another replica, `resumeSessionId`, `runtimeSession.id`);
   * - a `forkSession` run;
   * - a run whose baseline was dropped;
   * - a run where a counter went down.
   *
   * Absent when the driver does not report it.
   */
  scope?: "run" | "session";
  /**
   * Per-model breakdown when the runtime reports it. The entries
   * cover what `scope` says for the whole usage.
   */
  byModel?: Record<string, ExternalAgentModelUsage>;
}

/**
 * The counters of one model in {@link ExternalAgentUsage.byModel}.
 *
 * @remarks
 * No `scope` and no nested breakdown: the entries cover what the enclosing
 * usage's `scope` says.
 */
export type ExternalAgentModelUsage = Omit<
  ExternalAgentUsage,
  "byModel" | "scope"
>;

/** The run finished. Drivers emit it once, last. */
export interface ExternalAgentCompletedEvent {
  type: "completed";
  /** Exit code of the runtime process, for CLI runtimes. */
  exitCode?: number;
  /** Signal that ended the runtime process, for CLI runtimes. */
  signal?: string;
  /** Resolved model id when the runtime reports it. */
  model?: string;
  /**
   * `true` when `model` was filled from the start of the run (Claude's
   * `system/init`) because the result named none. It is then not billing
   * data, and the run reports no `used`. Absent otherwise.
   */
  modelFromInit?: boolean;
  /** Token usage the runtime reports for the run. */
  usage?: ExternalAgentUsage;
  /** Number of model turns the runtime reports for the run. */
  numTurns?: number;
  /** Run duration the runtime reports, in milliseconds. */
  durationMs?: number;
  /**
   * The runtime session the run continued or started, when the driver keeps
   * it so the next run can resume it. Absent when the driver resumes nothing
   * (for example a Claude SDK run with an MCP server secret).
   */
  sessionId?: string;
  /** MCP tool calls of the run by server; see {@link ExternalAgentRunReport.mcpToolCalls}. */
  mcpToolCalls?: Record<string, ExternalAgentMcpServerCalls>;
  /** Artifacts the run emitted; see {@link ExternalAgentRunReport.artifacts}. */
  artifacts?: ExternalAgentArtifactCounts;
  /** Epoch milliseconds when the event was produced. */
  timestamp?: number;
}

/**
 * Error code of an `error` event the driver did not classify. `ExternalAgent`
 * puts it on the ADK event (`errorCode`) when the driver gives no code.
 */
export const EXTERNAL_AGENT_ERROR = "EXTERNAL_AGENT_ERROR";

/**
 * Error code of the event `ExternalAgent` adds when a `transfer_to_agent`
 * target fails and the target did not report the error itself.
 */
export const EXTERNAL_AGENT_TRANSFER_FAILED = "EXTERNAL_AGENT_TRANSFER_FAILED";

/**
 * Error code of `PlaceholderExternalAgentDriver`: the agent has no
 * driver configured, so it cannot run.
 */
export const EXTERNAL_AGENT_NOT_CONFIGURED = "EXTERNAL_AGENT_NOT_CONFIGURED";

/**
 * Error code of the event `ExternalAgent` ends a turn with when the human
 * approved a call through the ADK confirmation protocol and the runtime did
 * not make that call again on the answer turn, so the approved call never
 * ran. A rejected answer left unused is not an error.
 */
export const EXTERNAL_AGENT_CONFIRMATION_UNUSED =
  "EXTERNAL_AGENT_CONFIRMATION_UNUSED";

/**
 * Error code of the event `ExternalAgent` ends a turn with when a bridged ADK
 * tool asked for credentials (`toolContext.requestCredential()`). An external
 * runtime cannot run ADK's credential flow, so the call returned a
 * `CREDENTIAL_REQUIRED` error to the runtime instead of a result.
 */
export const EXTERNAL_AGENT_TOOL_CREDENTIAL_REQUIRED =
  "EXTERNAL_AGENT_TOOL_CREDENTIAL_REQUIRED";

/**
 * Error code of the event `ExternalAgent` ends a turn with, before the
 * runtime starts, when the user's results for its long-running calls are too
 * large: one result over 64 KiB (UTF-8 bytes of JSON), or more than 256 KiB
 * in one turn.
 * The results are not marked used, so a smaller answer for the same call id
 * can follow.
 */
export const EXTERNAL_AGENT_TOOL_RESULT_TOO_LARGE =
  "EXTERNAL_AGENT_TOOL_RESULT_TOO_LARGE";

/**
 * Narrows an unknown value to an {@link ExternalAgentEvent}.
 *
 * @remarks
 * Only the `type` discriminant is checked; the other fields are not validated.
 *
 * @param value - Value to test.
 * @returns Whether `value` is an object whose `type` is a known event type.
 */
export function isExternalAgentEvent(
  value: unknown,
): value is ExternalAgentEvent {
  if (!value || typeof value !== "object") {
    return false;
  }

  const type = (value as { type?: unknown }).type;
  return (
    type === "started" ||
    type === "output" ||
    type === "tool_call" ||
    type === "tool_result" ||
    type === "artifact" ||
    type === "error" ||
    type === "state_delta" ||
    type === "completed"
  );
}
