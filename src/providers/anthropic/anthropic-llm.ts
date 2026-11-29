/**
 * Anthropic (Claude) LLM provider implementation.
 *
 * This module provides the Anthropic-specific LLM class that connects
 * directly to Anthropic's Messages API.
 */

import AnthropicSDK from "@anthropic-ai/sdk";
import type { LlmRequest, LlmResponse } from "@google/adk";
import { InputValidationError } from "@google/adk";
import { getProviderConfig } from "../../config.js";
import { BaseProviderLlm } from "../../core/base-provider-llm.js";
import { resolveConfig } from "../../core/config-resolver.js";
import { DEFAULT_MAX_OUTPUT_TOKENS } from "../../core/default-max-output-tokens.js";
import type { ProviderDefinition } from "../../core/provider-definition.js";
import {
  hostnameOf,
  PROVIDER_ERROR_INCOMPLETE_STREAM,
} from "../../core/provider-llm-error.js";
import {
  annotateCacheUsage,
  annotateLlmSpan,
  recordLlmError,
} from "../../core/telemetry.js";
import type {
  AnthropicProviderConfig,
  PromptCachingConfig,
} from "../../types.js";
import { parseJson } from "../../utils/json.js";
import { LogCode, resetWarnOnce, warnOnce } from "../../utils/log.js";
import { resolveIntegerOption } from "../../utils/validate.js";

/** Marker read by ADK's ContentRequestProcessor to treat a model as Claude. */
const CLAUDE_MODEL_SYMBOL = Symbol.for("google.adk.claudeModel");

/** Default max tokens for Anthropic requests. */
const DEFAULT_ANTHROPIC_MAX_TOKENS = 4096;

/** Model patterns for Anthropic models. Matches claude-* */
export const ANTHROPIC_MODEL_PATTERNS = [/claude-.*/];

/**
 * How {@link resolveConfig} resolves Anthropic's API key, base URL, timeout
 * and retries: instance config, then `setProviderConfig("anthropic", ...)`,
 * then `ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL`, then the defaults.
 */
const ANTHROPIC_CONFIG: ProviderDefinition = {
  id: "anthropic",
  errorPrefix: "ANTHROPIC",
  defaultBaseURL: "https://api.anthropic.com",
  envKeys: { apiKey: ["ANTHROPIC_API_KEY"], baseURL: ["ANTHROPIC_BASE_URL"] },
  modelPatterns: ANTHROPIC_MODEL_PATTERNS,
  requireApiKey: true,
};

/**
 * Resets the one-time warning memory. Test-only.
 *
 * @internal
 */
export function _resetAnthropicWarningState(): void {
  resetWarnOnce();
}

import type { AnthropicGenerationParams } from "./converters/request.js";
import {
  applyAnthropicPromptCaching,
  convertAnthropicRequest,
  JSON_OUTPUT_TOOL_NAME,
} from "./converters/request.js";
import {
  convertAnthropicResponse,
  convertAnthropicStreamEvent,
  createAnthropicStreamAccumulator,
} from "./converters/response.js";

/** The last error `fetch` threw during one provider call. */
interface FetchFailure {
  error?: unknown;
}

/**
 * The {@link FetchFailure} of the provider call that is running. Each call has
 * its own, so concurrent calls do not see each other's errors.
 *
 * @remarks Read through `process.getBuiltinModule` rather than imported, so
 * the package entry loads in a runtime without Node built-ins (a browser, a
 * worker). There it is `undefined`, and a timeout keeps the SDK's error
 * without a `cause`.
 */
type AsyncHooks = typeof import("node:async_hooks");
const fetchFailures:
  | import("node:async_hooks").AsyncLocalStorage<FetchFailure>
  | undefined = (() => {
  try {
    const hooks = (
      globalThis as {
        process?: { getBuiltinModule?: (id: string) => unknown };
      }
    ).process?.getBuiltinModule?.("node:async_hooks") as AsyncHooks | undefined;
    return hooks ? new hooks.AsyncLocalStorage<FetchFailure>() : undefined;
  } catch {
    return undefined;
  }
})();

/** Runs `fn` with `failure` as the {@link FetchFailure} of its `fetch` calls. */
function withFetchFailure<T>(failure: FetchFailure, fn: () => T): T {
  return fetchFailures ? fetchFailures.run(failure, fn) : fn();
}

/**
 * Anthropic (Claude) LLM provider.
 *
 * Provides direct access to Anthropic's Messages API for Claude models.
 * Unlike OpenAI-compatible providers, this uses the native Anthropic SDK
 * with custom request/response converters.
 *
 * Configuration priority (highest to lowest):
 * 1. Instance configuration (passed to constructor)
 * 2. Global configuration (via `setProviderConfig("anthropic", {...})`)
 * 3. Environment variables (`ANTHROPIC_API_KEY`)
 *
 * @example
 * ```typescript
 * // Basic usage
 * const llm = new AnthropicLlm({ model: "claude-sonnet-5-5" });
 *
 * // With max tokens
 * const llm = new AnthropicLlm({
 *   model: "claude-sonnet-5-5",
 *   apiKey: "...",
 *   maxTokens: 8192
 * });
 * ```
 *
 * @see {@link Anthropic} for the recommended factory function
 * @see {@link registerAnthropic} for LLMRegistry integration
 */
export class AnthropicLlm extends BaseProviderLlm {
  /**
   * Model patterns supported by this provider.
   *
   * Used by ADK's LLMRegistry to match model strings to this provider.
   * Matches: claude-*
   */
  static readonly supportedModels = ANTHROPIC_MODEL_PATTERNS;

  /**
   * The Anthropic SDK client instance.
   */
  private readonly client: AnthropicSDK;

  /** The `fetch` the client's requests go through. */
  private transportFetch: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response> = (input, init) => globalThis.fetch(input, init);

  /**
   * Maximum tokens to generate in responses.
   */
  private readonly maxTokens: number;

  /**
   * The `max_tokens` sent when the request sets no `maxOutputTokens`: the
   * instance or global `maxTokens`, else the bridge default.
   *
   * @internal
   */
  get [DEFAULT_MAX_OUTPUT_TOKENS](): number {
    return this.maxTokens;
  }

  /** Resolved setting: `false` off, `true` or `{ ttl }` always on, `undefined` automatic (only when the request can be reused). */
  private readonly promptCaching: PromptCachingConfig | undefined;

  /**
   * Creates a new Anthropic LLM instance.
   *
   * @param config - Configuration options for the Anthropic provider
   * @throws {@link InputValidationError} When no API key is found, or the
   *   base URL (from `baseURL`, the global config or `ANTHROPIC_BASE_URL`) is
   *   not a valid absolute URL, or `timeout`, `maxRetries` or `maxTokens` is
   *   set and is not an integer. An integer below the minimum is clamped.
   * @throws Error When the runtime has no global `fetch`.
   *
   * @example
   * ```typescript
   * const llm = new AnthropicLlm({
   *   model: "claude-sonnet-5-5",
   *   apiKey: process.env.ANTHROPIC_API_KEY,
   *   maxTokens: 4096
   * });
   * ```
   */
  constructor(config: AnthropicProviderConfig) {
    super(config);

    const globalConfig = getProviderConfig("anthropic") ?? {};
    const resolved = resolveConfig(ANTHROPIC_CONFIG, config);

    this.maxTokens = resolveIntegerOption({
      owner: ANTHROPIC_CONFIG.id,
      name: "maxTokens",
      value: config.maxTokens ?? globalConfig.maxTokens,
      fallback: DEFAULT_ANTHROPIC_MAX_TOKENS,
      min: 1,
    });

    // Unset stays undefined: prompt caching is then automatic, per request.
    this.promptCaching = config.promptCaching ?? globalConfig.promptCaching;

    // The SDK checks for a global `fetch` only when it is not given one, and
    // it is given the wrapper below.
    if (typeof globalThis.fetch !== "function") {
      throw new Error(
        "`fetch` is not defined as a global; polyfill it: `globalThis.fetch = fetch`",
      );
    }
    this.client = new AnthropicSDK({
      apiKey: resolved.apiKey,
      baseURL: resolved.baseURL,
      timeout: resolved.timeout,
      maxRetries: resolved.maxRetries,
      // On a timeout or abort the SDK throws `APIConnectionTimeoutError`
      // without the error `fetch` threw; record it to restore it as `cause`.
      // A fetch that succeeds clears it, so a later error without a cause is
      // not given an earlier attempt's.
      fetch: async (input, init) => {
        const failure = fetchFailures?.getStore();
        try {
          const response = await this.transportFetch(input, init);
          if (failure) failure.error = undefined;
          return response;
        } catch (error) {
          if (failure) failure.error = error;
          throw error;
        }
      },
    });

    // Opt in to ADK's Claude handling: ContentRequestProcessor keeps the
    // `adk-*` function call/response ids for Claude models, detected by this
    // symbol or by a /^claude-/ model name. The symbol also covers aliases such
    // as `us.anthropic.claude-...` that the name check misses.
    (this as unknown as Record<symbol, boolean>)[CLAUDE_MODEL_SYMBOL] = true;
  }

  /** Hostname of the client's base URL. */
  protected override requestHost(): string | undefined {
    return hostnameOf(this.client.baseURL);
  }

  /**
   * Generates content from the Anthropic API.
   *
   * Converts the ADK request to Anthropic format, makes the API call,
   * and converts the response back to ADK format.
   *
   * @param llmRequest - The ADK LLM request
   * @param stream - Whether to stream the response (default: false)
   * @param abortSignal - Optional signal used to cancel the provider request
   * @returns An async generator yielding LLM responses
   * @throws {@link InputValidationError} In every `errorMode`, when the request
   *   cannot be sent as is: a user tool named `json_output` together with
   *   structured output. Provider failures follow `errorMode`.
   * @throws {@link ProviderLlmError} Only in `"throw"` mode, with code
   *   `API_ERROR_<status>`, `ANTHROPIC_ERROR` or
   *   {@link PROVIDER_ERROR_INCOMPLETE_STREAM} (a stream that ended before
   *   `message_stop`).
   */
  async *generateContentAsync(
    llmRequest: LlmRequest,
    stream = false,
    abortSignal?: AbortSignal,
  ): AsyncGenerator<LlmResponse, void> {
    annotateLlmSpan({ provider: "anthropic", baseURL: this.client.baseURL });
    let incomplete = false;
    const failure: FetchFailure = {};
    try {
      // Anthropic rejects an empty `messages` array, and recent Claude models
      // reject a conversation that ends with an assistant turn.
      const request = this.withUserTurn(llmRequest);
      const model = this.requestModel(llmRequest, ANTHROPIC_MODEL_PATTERNS);

      const { messages, system, tools, params, toolChoice, structuredOutput } =
        convertAnthropicRequest(request);

      if (stream) {
        const completed = yield* this.streamResponse(
          model,
          messages,
          system,
          tools,
          params,
          toolChoice,
          abortSignal,
          structuredOutput,
          failure,
        );
        incomplete = !completed && !abortSignal?.aborted;
      } else {
        yield await this.singleResponse(
          model,
          messages,
          system,
          tools,
          params,
          toolChoice,
          abortSignal,
          structuredOutput,
          failure,
        );
      }
    } catch (error) {
      if (abortSignal?.aborted) return;
      if (
        error instanceof AnthropicSDK.APIConnectionError &&
        error.cause === undefined &&
        failure.error !== undefined
      ) {
        Object.defineProperty(error, "cause", {
          value: failure.error,
          configurable: true,
          writable: true,
        });
      }
      recordLlmError(error);
      // A request the bridge refuses before calling the API (a reserved tool
      // name) is a configuration error, not a provider failure: surface it as
      // is in every error mode.
      if (error instanceof InputValidationError) throw error;
      yield this.handleProviderError(error, {
        prefix: "ANTHROPIC",
        providerId: "anthropic",
      });
      return;
    }
    if (incomplete) {
      // Partials without `message_stop` are not a turn: report it so the
      // caller does not take the cut text as the whole answer. Outside the
      // `try` so a throw is not wrapped.
      const error = new Error("Stream ended before message_stop");
      recordLlmError(error);
      yield this.handleProviderError(error, {
        prefix: "ANTHROPIC",
        providerId: "anthropic",
        code: PROVIDER_ERROR_INCOMPLETE_STREAM,
      });
    }
  }

  /**
   * Builds the shared request parameters for the Anthropic API.
   *
   * Per-request `config.maxOutputTokens` (params.max_tokens) overrides the
   * instance default. Anthropic requires `max_tokens` to always be present.
   * `model` is the id to send (see `requestModel`); it defaults to this
   * instance's model.
   */
  private buildRequestParams(
    messages: AnthropicSDK.MessageParam[],
    system: string | undefined,
    tools: AnthropicSDK.Tool[] | undefined,
    params?: AnthropicGenerationParams,
    toolChoice?: AnthropicSDK.ToolChoice,
    model: string = this.model,
    structuredOutput = false,
  ): AnthropicSDK.MessageCreateParamsNonStreaming {
    const { max_tokens, ...sampling } = params ?? {};

    // Anthropic requires max_tokens to be strictly greater than the thinking
    // budget. When extended thinking is enabled, raise max_tokens if the
    // configured/default value would not leave room for the response.
    let resolvedMaxTokens = max_tokens ?? this.maxTokens;
    if (sampling.thinking?.type === "enabled") {
      const minMaxTokens = sampling.thinking.budget_tokens + 1;
      if (resolvedMaxTokens <= sampling.thinking.budget_tokens) {
        resolvedMaxTokens = minMaxTokens;
      }
    }

    // Prompt caching: attach ephemeral cache breakpoints to the system block,
    // the last tool and the last message block. `true` or `{ ttl }` always
    // does, `false` never does, and unset (automatic) does only when the
    // request can be reused: the caller declared a tool, or the contents
    // already hold an earlier model turn. The synthetic structured-output tool
    // is not a caller tool.
    let systemField: AnthropicSDK.MessageCreateParams["system"] = system;
    let toolsField = tools;
    let messagesField = messages;
    const callerTools = structuredOutput
      ? tools?.filter((t) => t.name !== JSON_OUTPUT_TOOL_NAME)
      : tools;
    const reusable =
      (callerTools?.length ?? 0) > 0 ||
      messages.some((m) => m.role === "assistant");
    if (
      this.promptCaching === undefined ? reusable : this.promptCaching !== false
    ) {
      const ttl =
        typeof this.promptCaching === "object"
          ? this.promptCaching.ttl
          : undefined;
      const cached = applyAnthropicPromptCaching(system, tools, messages, ttl);
      if (cached.system) systemField = cached.system;
      if (cached.tools) toolsField = cached.tools;
      if (cached.messages) messagesField = cached.messages;
    }

    // thinking + forced tool_choice -> 400. Anthropic only allows tool_choice
    // auto/none when extended thinking is enabled; { type: "any" } and
    // { type: "tool", name } both error. When thinking is on, downgrade any
    // forced choice (structured-output's forced json_output tool, or a
    // functionCallingConfig ANY/VALIDATED mapping) to { type: "auto" } so
    // thinking + forced-tool never co-occur. Structured output therefore
    // becomes best-effort under thinking; "none" is preserved (still valid).
    let resolvedToolChoice = toolChoice;
    if (
      sampling.thinking?.type === "enabled" &&
      (toolChoice?.type === "any" || toolChoice?.type === "tool")
    ) {
      resolvedToolChoice = { type: "auto" };
      warnOnce(
        LogCode.THINKING_TOOL_CHOICE_DOWNGRADED,
        "Anthropic forbids a forced tool_choice while extended thinking is " +
          "enabled; downgrading tool_choice to { type: 'auto' }. Structured " +
          "output / forced function calling is best-effort in this request. " +
          "Disable thinking to force tool use.",
      );
    }

    return {
      model,
      max_tokens: resolvedMaxTokens,
      messages: messagesField,
      ...sampling,
      ...(systemField ? { system: systemField } : {}),
      ...(toolsField?.length ? { tools: toolsField } : {}),
      ...(resolvedToolChoice && toolsField?.length
        ? { tool_choice: resolvedToolChoice }
        : {}),
    };
  }

  /**
   * Makes a single (non-streaming) API request.
   */
  private async singleResponse(
    model: string,
    messages: AnthropicSDK.MessageParam[],
    system: string | undefined,
    tools: AnthropicSDK.Tool[] | undefined,
    params?: AnthropicGenerationParams,
    toolChoice?: AnthropicSDK.ToolChoice,
    abortSignal?: AbortSignal,
    structuredOutput = false,
    failure: FetchFailure = {},
  ): Promise<LlmResponse> {
    // The raw body is parsed here, not by the SDK: `JSON.parse` would round
    // integers beyond `Number.MAX_SAFE_INTEGER` in tool inputs (19-digit ids);
    // `parseJson` keeps them exact, as strings, like the streaming path.
    const raw = await withFetchFailure(failure, () =>
      this.client.messages
        .create(
          this.buildRequestParams(
            messages,
            system,
            tools,
            params,
            toolChoice,
            model,
            structuredOutput,
          ),
          abortSignal ? { signal: abortSignal } : undefined,
        )
        .asResponse(),
    );
    const body = parseJson(await raw.text());
    const value = body.ok ? body.value : undefined;
    if (
      typeof value !== "object" ||
      value === null ||
      Array.isArray(value) ||
      !Array.isArray((value as { content?: unknown }).content)
    ) {
      throw new Error(
        `Anthropic returned a response body that is not a JSON object with a content array (${
          body.ok ? "unexpected shape" : "invalid-json"
        }).`,
      );
    }
    const response = value as AnthropicSDK.Message;
    annotateLlmSpan({
      provider: "anthropic",
      model: response.model,
      responseId: response.id,
    });
    const converted = convertAnthropicResponse(response, { structuredOutput });
    annotateCacheUsage("anthropic", converted);
    return converted;
  }

  /**
   * Makes a streaming API request and yields responses as they arrive.
   * Returns `true` when `message_stop` arrived, `false` when the stream ended
   * early or the caller aborted.
   */
  private async *streamResponse(
    model: string,
    messages: AnthropicSDK.MessageParam[],
    system: string | undefined,
    tools: AnthropicSDK.Tool[] | undefined,
    params?: AnthropicGenerationParams,
    toolChoice?: AnthropicSDK.ToolChoice,
    abortSignal?: AbortSignal,
    structuredOutput = false,
    failure: FetchFailure = {},
  ): AsyncGenerator<LlmResponse, boolean> {
    // The SDK sends the request from here, so its `fetch` runs in `failure`'s
    // context.
    const stream = withFetchFailure(failure, () =>
      this.client.messages.stream(
        this.buildRequestParams(
          messages,
          system,
          tools,
          params,
          toolChoice,
          model,
          structuredOutput,
        ),
        abortSignal ? { signal: abortSignal } : undefined,
      ),
    );

    const acc = createAnthropicStreamAccumulator({ structuredOutput });

    for await (const event of stream) {
      if (abortSignal?.aborted) return false;
      if (event.type === "message_start") {
        annotateLlmSpan({
          provider: "anthropic",
          model: event.message?.model,
          responseId: event.message?.id,
        });
      }
      const { response, isComplete } = convertAnthropicStreamEvent(event, acc);
      if (response && isComplete) annotateCacheUsage("anthropic", response);
      if (response) yield response;
      if (isComplete) return true;
    }
    return false;
  }
}
