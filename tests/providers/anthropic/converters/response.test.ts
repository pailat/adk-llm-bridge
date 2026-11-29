import { describe, expect, it } from "bun:test";
import type Anthropic from "@anthropic-ai/sdk";
import { FinishReason } from "@google/genai";
import {
  convertAnthropicResponse,
  convertAnthropicStreamEvent,
  createAnthropicStreamAccumulator,
} from "../../../../src/providers/anthropic/converters/response.js";
import {
  EMPTY_THINKING_SIGNATURE_PREFIX,
  THINKING_SIGNATURE_PREFIX,
} from "../../../../src/providers/anthropic/converters/thinking-signature.js";

// Helper to create Anthropic Message with required fields
function createMessage(overrides: {
  content: Anthropic.Message["content"];
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens?: number | null;
    cache_creation_input_tokens?: number | null;
    output_tokens_details?: Anthropic.OutputTokensDetails | null;
  };
  id?: string;
  stop_reason?: Anthropic.Message["stop_reason"];
  stop_sequence?: string | null;
  model?: string;
}): Anthropic.Message {
  return {
    id: overrides.id ?? "msg_123",
    type: "message",
    role: "assistant",
    model: overrides.model ?? "claude-sonnet-4-5-20250929",
    stop_reason: overrides.stop_reason ?? "end_turn",
    stop_sequence: overrides.stop_sequence ?? null,
    stop_details: null,
    container: null,
    diagnostics: null,
    content: overrides.content,
    usage: {
      input_tokens: overrides.usage.input_tokens,
      output_tokens: overrides.usage.output_tokens,
      cache_creation: null,
      cache_creation_input_tokens:
        overrides.usage.cache_creation_input_tokens ?? null,
      cache_read_input_tokens: overrides.usage.cache_read_input_tokens ?? null,
      server_tool_use: null,
      service_tier: null,
      inference_geo: null,
      output_tokens_details: overrides.usage.output_tokens_details ?? null,
      speed: null,
    },
  };
}

describe("convertAnthropicResponse", () => {
  describe("thinking tokens", () => {
    it("splits a reported thinking_tokens out of output_tokens", () => {
      const result = convertAnthropicResponse(
        createMessage({
          content: [{ type: "text", text: "Acme report", citations: null }],
          usage: {
            input_tokens: 100,
            output_tokens: 12_000,
            output_tokens_details: { thinking_tokens: 7_661 },
          },
        }),
      );
      expect(result.usageMetadata).toEqual({
        promptTokenCount: 100,
        candidatesTokenCount: 4_339,
        thoughtsTokenCount: 7_661,
        totalTokenCount: 12_100,
      });
    });

    it("keeps a reported 0 and never makes candidates negative", () => {
      const zero = convertAnthropicResponse(
        createMessage({
          content: [{ type: "text", text: "ok", citations: null }],
          usage: {
            input_tokens: 1,
            output_tokens: 5,
            output_tokens_details: { thinking_tokens: 0 },
          },
        }),
      );
      expect(zero.usageMetadata?.thoughtsTokenCount).toBe(0);
      expect(zero.usageMetadata?.candidatesTokenCount).toBe(5);

      const over = convertAnthropicResponse(
        createMessage({
          content: [{ type: "text", text: "ok", citations: null }],
          usage: {
            input_tokens: 1,
            output_tokens: 5,
            output_tokens_details: { thinking_tokens: 7 },
          },
        }),
      );
      expect(over.usageMetadata?.candidatesTokenCount).toBe(0);
      expect(over.usageMetadata?.totalTokenCount).toBe(6);
    });

    it("keeps output_tokens whole when no split is reported", () => {
      const result = convertAnthropicResponse(
        createMessage({
          content: [{ type: "text", text: "ok", citations: null }],
          usage: { input_tokens: 1, output_tokens: 5 },
        }),
      );
      expect(result.usageMetadata).toEqual({
        promptTokenCount: 1,
        candidatesTokenCount: 5,
        totalTokenCount: 6,
      });
    });
  });

  describe("text response handling", () => {
    it("converts text block to ADK response", () => {
      const message = createMessage({
        content: [{ type: "text", text: "Hello, world!", citations: null }],
        usage: { input_tokens: 10, output_tokens: 5 },
      });

      const result = convertAnthropicResponse(message);

      expect(result.content).toBeDefined();
      expect(result.content?.role).toBe("model");
      expect(result.content?.parts).toHaveLength(1);
      expect(result.content?.parts?.[0].text).toBe("Hello, world!");
      expect(result.turnComplete).toBe(true);
    });

    it("includes usage metadata", () => {
      const message = createMessage({
        content: [{ type: "text", text: "Hi", citations: null }],
        usage: { input_tokens: 100, output_tokens: 50 },
      });

      const result = convertAnthropicResponse(message);

      expect(result.usageMetadata).toBeDefined();
      expect(result.usageMetadata?.promptTokenCount).toBe(100);
      expect(result.usageMetadata?.candidatesTokenCount).toBe(50);
      expect(result.usageMetadata?.totalTokenCount).toBe(150);
    });
  });

  describe("tool use handling", () => {
    it("converts tool_use block to function call", () => {
      const message = createMessage({
        content: [
          {
            type: "tool_use",
            caller: { type: "direct" },
            id: "call_456",
            name: "get_weather",
            input: { city: "Tokyo" },
          },
        ],
        stop_reason: "tool_use",
        usage: { input_tokens: 10, output_tokens: 20 },
      });

      const result = convertAnthropicResponse(message);

      expect(result.content?.parts).toHaveLength(1);
      expect(result.content?.parts?.[0].functionCall).toBeDefined();
      expect(result.content?.parts?.[0].functionCall?.id).toBe("call_456");
      expect(result.content?.parts?.[0].functionCall?.name).toBe("get_weather");
      expect(result.content?.parts?.[0].functionCall?.args).toEqual({
        city: "Tokyo",
      });
    });

    it("handles mixed text and tool_use blocks", () => {
      const message = createMessage({
        content: [
          { type: "text", text: "Let me check the weather.", citations: null },
          {
            type: "tool_use",
            caller: { type: "direct" },
            id: "call_456",
            name: "get_weather",
            input: { city: "Tokyo" },
          },
        ],
        stop_reason: "tool_use",
        usage: { input_tokens: 10, output_tokens: 30 },
      });

      const result = convertAnthropicResponse(message);

      expect(result.content?.parts).toHaveLength(2);
      expect(result.content?.parts?.[0].text).toBe("Let me check the weather.");
      expect(result.content?.parts?.[1].functionCall?.name).toBe("get_weather");
    });
  });

  describe("edge cases", () => {
    it("handles empty content", () => {
      const message = createMessage({
        content: [],
        usage: { input_tokens: 10, output_tokens: 0 },
      });

      const result = convertAnthropicResponse(message);

      expect(result.content).toBeUndefined();
      expect(result.turnComplete).toBe(true);
    });
  });

  describe("finishReason mapping (non-stream)", () => {
    function withStop(reason: Anthropic.Message["stop_reason"]) {
      return convertAnthropicResponse(
        createMessage({
          content: [{ type: "text", text: "x", citations: null }],
          stop_reason: reason,
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      );
    }

    it("maps end_turn to STOP", () => {
      expect(withStop("end_turn").finishReason).toBe(FinishReason.STOP);
    });

    it("maps max_tokens to MAX_TOKENS", () => {
      expect(withStop("max_tokens").finishReason).toBe(FinishReason.MAX_TOKENS);
    });

    it("maps tool_use to STOP", () => {
      expect(withStop("tool_use").finishReason).toBe(FinishReason.STOP);
    });

    it("maps refusal to SAFETY", () => {
      expect(withStop("refusal").finishReason).toBe(FinishReason.SAFETY);
    });

    it("maps model_context_window_exceeded to MAX_TOKENS", () => {
      expect(withStop("model_context_window_exceeded").finishReason).toBe(
        FinishReason.MAX_TOKENS,
      );
    });

    it("gives pause_turn and an unknown reason no finish reason", () => {
      expect(withStop("pause_turn").finishReason).toBeUndefined();
      expect(
        withStop("brand_new_reason" as Anthropic.StopReason).finishReason,
      ).toBeUndefined();
    });
  });
});

describe("createAnthropicStreamAccumulator", () => {
  it("creates empty accumulator", () => {
    const acc = createAnthropicStreamAccumulator();

    expect(acc.text).toBe("");
    expect(acc.toolUses.size).toBe(0);
    expect(acc.currentBlockIndex).toBe(-1);
    expect(acc.inputTokens).toBeUndefined();
    expect(acc.outputTokens).toBeUndefined();
  });
});

describe("convertAnthropicStreamEvent", () => {
  describe("text streaming", () => {
    it("handles text_delta events", () => {
      const acc = createAnthropicStreamAccumulator();
      const event: Anthropic.MessageStreamEvent = {
        type: "content_block_delta",
        index: 0,
        delta: {
          type: "text_delta",
          text: "Hello",
        },
      };

      const result = convertAnthropicStreamEvent(event, acc);

      expect(result.isComplete).toBe(false);
      expect(result.response?.content?.parts?.[0].text).toBe("Hello");
      expect(result.response?.partial).toBe(true);
      expect(acc.text).toBe("Hello");
    });

    it("accumulates text across multiple deltas", () => {
      const acc = createAnthropicStreamAccumulator();

      convertAnthropicStreamEvent(
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Hello" },
        },
        acc,
      );

      convertAnthropicStreamEvent(
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: ", world!" },
        },
        acc,
      );

      expect(acc.text).toBe("Hello, world!");
    });
  });

  describe("tool use streaming", () => {
    it("handles content_block_start for tool_use", () => {
      const acc = createAnthropicStreamAccumulator();
      const event: Anthropic.MessageStreamEvent = {
        type: "content_block_start",
        index: 0,
        content_block: {
          type: "tool_use",
          caller: { type: "direct" },
          id: "call_123",
          name: "get_weather",
          input: {},
        },
      };

      const result = convertAnthropicStreamEvent(event, acc);

      expect(result.isComplete).toBe(false);
      expect(acc.toolUses.get(0)).toBeDefined();
      expect(acc.toolUses.get(0)?.id).toBe("call_123");
      expect(acc.toolUses.get(0)?.name).toBe("get_weather");
    });

    it("handles input_json_delta events", () => {
      const acc = createAnthropicStreamAccumulator();

      // First, start the tool use block
      convertAnthropicStreamEvent(
        {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            caller: { type: "direct" },
            id: "call_123",
            name: "get_weather",
            input: {},
          },
        },
        acc,
      );

      // Then receive JSON delta
      const event: Anthropic.MessageStreamEvent = {
        type: "content_block_delta",
        index: 0,
        delta: {
          type: "input_json_delta",
          partial_json: '{"city": "Tokyo"}',
        },
      };

      convertAnthropicStreamEvent(event, acc);

      expect(acc.toolUses.get(0)?.input).toBe('{"city": "Tokyo"}');
    });
  });

  describe("message_stop handling", () => {
    it("returns complete response with accumulated text", () => {
      const acc = createAnthropicStreamAccumulator();
      acc.text = "Hello, world!";

      const event: Anthropic.MessageStreamEvent = {
        type: "message_stop",
      };

      const result = convertAnthropicStreamEvent(event, acc);

      expect(result.isComplete).toBe(true);
      expect(result.response?.turnComplete).toBe(true);
      expect(result.response?.content?.parts?.[0].text).toBe("Hello, world!");
    });

    it("returns complete response with accumulated tool calls", () => {
      const acc = createAnthropicStreamAccumulator();
      acc.toolUses.set(0, {
        id: "call_123",
        name: "get_weather",
        input: '{"city":"Tokyo"}',
      });

      const event: Anthropic.MessageStreamEvent = {
        type: "message_stop",
      };

      const result = convertAnthropicStreamEvent(event, acc);

      expect(result.isComplete).toBe(true);
      expect(result.response?.content?.parts?.[0].functionCall).toBeDefined();
      expect(result.response?.content?.parts?.[0].functionCall?.name).toBe(
        "get_weather",
      );
      expect(result.response?.content?.parts?.[0].functionCall?.args).toEqual({
        city: "Tokyo",
      });
    });

    it("clears accumulator after message_stop", () => {
      const acc = createAnthropicStreamAccumulator();
      acc.text = "Hello";
      acc.toolUses.set(0, { id: "call_123", name: "test", input: "{}" });

      convertAnthropicStreamEvent({ type: "message_stop" }, acc);

      expect(acc.text).toBe("");
      expect(acc.toolUses.size).toBe(0);
    });
  });

  describe("message_start handling", () => {
    it("captures input_tokens from message_start event", () => {
      const acc = createAnthropicStreamAccumulator();
      const event: Anthropic.MessageStreamEvent = {
        type: "message_start",
        message: createMessage({
          content: [],
          stop_reason: null,
          usage: { input_tokens: 100, output_tokens: 0 },
        }),
      };

      const result = convertAnthropicStreamEvent(event, acc);

      expect(result.isComplete).toBe(false);
      expect(result.response).toBeUndefined();
      expect(acc.inputTokens).toBe(100);
    });
  });

  describe("message_delta handling", () => {
    it("captures output_tokens from message_delta event", () => {
      const acc = createAnthropicStreamAccumulator();
      const event: Anthropic.MessageStreamEvent = {
        type: "message_delta",
        delta: {
          stop_reason: "end_turn",
          stop_sequence: null,
          container: null,
          stop_details: null,
        },
        usage: {
          output_tokens: 50,
          input_tokens: null,
          cache_creation_input_tokens: null,
          cache_read_input_tokens: null,
          server_tool_use: null,
          output_tokens_details: null,
        },
      };

      const result = convertAnthropicStreamEvent(event, acc);

      expect(result.isComplete).toBe(false);
      expect(acc.outputTokens).toBe(50);
    });
  });

  describe("thinking tokens", () => {
    const delta = (
      output: number,
      details: Anthropic.OutputTokensDetails | null,
    ): Anthropic.MessageStreamEvent => ({
      type: "message_delta",
      delta: {
        stop_reason: "end_turn",
        stop_sequence: null,
        container: null,
        stop_details: null,
      },
      usage: {
        output_tokens: output,
        input_tokens: null,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: null,
        server_tool_use: null,
        output_tokens_details: details,
      },
    });

    it("splits a reported thinking_tokens out of the streamed output", () => {
      const acc = createAnthropicStreamAccumulator();
      acc.text = "Acme report";
      acc.inputTokens = 100;
      convertAnthropicStreamEvent(
        delta(12_000, { thinking_tokens: 7_661 }),
        acc,
      );
      const result = convertAnthropicStreamEvent({ type: "message_stop" }, acc);
      expect(result.response?.usageMetadata).toEqual({
        promptTokenCount: 100,
        candidatesTokenCount: 4_339,
        thoughtsTokenCount: 7_661,
        totalTokenCount: 12_100,
      });
    });

    it("keeps output_tokens whole when the stream reports no split", () => {
      const acc = createAnthropicStreamAccumulator();
      acc.text = "Acme report";
      acc.inputTokens = 100;
      convertAnthropicStreamEvent(delta(50, null), acc);
      const result = convertAnthropicStreamEvent({ type: "message_stop" }, acc);
      expect(result.response?.usageMetadata).toEqual({
        promptTokenCount: 100,
        candidatesTokenCount: 50,
        totalTokenCount: 150,
      });
    });

    it("does not carry a split into the next streamed message", () => {
      const acc = createAnthropicStreamAccumulator();
      acc.text = "a";
      acc.inputTokens = 1;
      convertAnthropicStreamEvent(delta(10, { thinking_tokens: 4 }), acc);
      convertAnthropicStreamEvent({ type: "message_stop" }, acc);
      acc.text = "b";
      acc.inputTokens = 1;
      convertAnthropicStreamEvent(delta(10, null), acc);
      const result = convertAnthropicStreamEvent({ type: "message_stop" }, acc);
      expect(
        result.response?.usageMetadata?.thoughtsTokenCount,
      ).toBeUndefined();
      expect(result.response?.usageMetadata?.candidatesTokenCount).toBe(10);
    });
  });

  describe("usage metadata in final response", () => {
    it("includes usage metadata in message_stop response", () => {
      const acc = createAnthropicStreamAccumulator();
      acc.text = "Hello";
      acc.inputTokens = 100;
      acc.outputTokens = 50;

      const event: Anthropic.MessageStreamEvent = {
        type: "message_stop",
      };

      const result = convertAnthropicStreamEvent(event, acc);

      expect(result.isComplete).toBe(true);
      expect(result.response?.usageMetadata).toBeDefined();
      expect(result.response?.usageMetadata?.promptTokenCount).toBe(100);
      expect(result.response?.usageMetadata?.candidatesTokenCount).toBe(50);
      expect(result.response?.usageMetadata?.totalTokenCount).toBe(150);
    });

    it("resets usage tokens after message_stop", () => {
      const acc = createAnthropicStreamAccumulator();
      acc.inputTokens = 100;
      acc.outputTokens = 50;

      convertAnthropicStreamEvent({ type: "message_stop" }, acc);

      expect(acc.inputTokens).toBeUndefined();
      expect(acc.outputTokens).toBeUndefined();
    });

    it("omits usage metadata when no tokens captured", () => {
      const acc = createAnthropicStreamAccumulator();
      acc.text = "Hello";

      const event: Anthropic.MessageStreamEvent = {
        type: "message_stop",
      };

      const result = convertAnthropicStreamEvent(event, acc);

      expect(result.response?.usageMetadata).toBeUndefined();
    });
  });

  describe("finishReason mapping (stream)", () => {
    it("captures stop_reason from message_delta and emits it on message_stop", () => {
      const acc = createAnthropicStreamAccumulator();
      acc.text = "done";

      convertAnthropicStreamEvent(
        {
          type: "message_delta",
          delta: {
            stop_reason: "max_tokens",
            stop_sequence: null,
            container: null,
            stop_details: null,
          },
          usage: {
            output_tokens: 5,
            input_tokens: null,
            cache_creation_input_tokens: null,
            cache_read_input_tokens: null,
            server_tool_use: null,
            output_tokens_details: null,
          },
        },
        acc,
      );

      const result = convertAnthropicStreamEvent({ type: "message_stop" }, acc);

      expect(result.response?.finishReason).toBe(FinishReason.MAX_TOKENS);
      expect(acc.stopReason).toBeUndefined();
    });

    it("maps tool_use stop_reason to STOP", () => {
      const acc = createAnthropicStreamAccumulator();
      acc.toolUses.set(0, {
        id: "c1",
        name: "get_weather",
        input: "{}",
      });

      convertAnthropicStreamEvent(
        {
          type: "message_delta",
          delta: {
            stop_reason: "tool_use",
            stop_sequence: null,
            container: null,
            stop_details: null,
          },
          usage: {
            output_tokens: 5,
            input_tokens: null,
            cache_creation_input_tokens: null,
            cache_read_input_tokens: null,
            server_tool_use: null,
            output_tokens_details: null,
          },
        },
        acc,
      );

      const result = convertAnthropicStreamEvent({ type: "message_stop" }, acc);
      expect(result.response?.finishReason).toBe(FinishReason.STOP);
    });
  });

  describe("extended thinking (non-streaming)", () => {
    it("converts a thinking block to a thought part with signature", () => {
      const message = createMessage({
        content: [
          {
            type: "thinking",
            thinking: "Let me reason about this...",
            signature: "sig-abc-123",
          },
          { type: "text", text: "The answer is 42.", citations: null },
        ],
        usage: { input_tokens: 10, output_tokens: 20 },
      });

      const result = convertAnthropicResponse(message);

      expect(result.content?.parts).toHaveLength(2);
      const thought = result.content?.parts?.[0];
      expect(thought?.thought).toBe(true);
      expect(thought?.text).toBe("Let me reason about this...");
      expect(thought?.thoughtSignature).toBe(
        `${THINKING_SIGNATURE_PREFIX}sig-abc-123`,
      );
      expect(result.content?.parts?.[1].text).toBe("The answer is 42.");
    });

    it("converts a redacted_thinking block to a thought part carrying data", () => {
      const message = createMessage({
        content: [
          { type: "redacted_thinking", data: "encrypted-blob" },
          { type: "text", text: "Done.", citations: null },
        ],
        usage: { input_tokens: 5, output_tokens: 5 },
      });

      const result = convertAnthropicResponse(message);

      const thought = result.content?.parts?.[0];
      expect(thought?.thought).toBe(true);
      expect(thought?.thoughtSignature).toBe(
        `${THINKING_SIGNATURE_PREFIX}encrypted-blob`,
      );
      expect(thought?.text).toBeUndefined();
    });
  });

  describe("extended thinking (streaming)", () => {
    it("emits a partial thought part for thinking_delta and assembles signature", () => {
      const acc = createAnthropicStreamAccumulator();

      convertAnthropicStreamEvent(
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "", signature: "" },
        },
        acc,
      );

      const deltaResult = convertAnthropicStreamEvent(
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "Step 1..." },
        },
        acc,
      );

      const part = deltaResult.response?.content?.parts?.[0];
      expect(deltaResult.response?.partial).toBe(true);
      expect(part?.thought).toBe(true);
      expect(part?.text).toBe("Step 1...");

      convertAnthropicStreamEvent(
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: "sig-xyz" },
        },
        acc,
      );

      expect(acc.thinkingBlocks.get(0)?.thinking).toBe("Step 1...");
      expect(acc.thinkingBlocks.get(0)?.signature).toBe("sig-xyz");

      const final = convertAnthropicStreamEvent({ type: "message_stop" }, acc);
      const thought = final.response?.content?.parts?.[0];
      expect(thought?.thought).toBe(true);
      expect(thought?.text).toBe("Step 1...");
      expect(thought?.thoughtSignature).toBe(
        `${THINKING_SIGNATURE_PREFIX}sig-xyz`,
      );
      expect(acc.thinkingBlocks.size).toBe(0);
    });

    it("emits a partial thought for a redacted_thinking content_block_start", () => {
      const acc = createAnthropicStreamAccumulator();

      const result = convertAnthropicStreamEvent(
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "redacted_thinking", data: "enc-blob" },
        },
        acc,
      );

      const part = result.response?.content?.parts?.[0];
      expect(result.response?.partial).toBe(true);
      expect(part?.thought).toBe(true);
      expect(part?.thoughtSignature).toBe(
        `${THINKING_SIGNATURE_PREFIX}enc-blob`,
      );
    });
  });
});

describe("structured output (json_output synthetic tool)", () => {
  it("non-streaming: json_output tool_use surfaces as TEXT, not functionCall", () => {
    const message = createMessage({
      content: [
        {
          type: "tool_use",
          caller: { type: "direct" },
          id: "call_1",
          name: "json_output",
          input: { city: "Tokyo", temp: 21 },
        },
      ],
      stop_reason: "tool_use",
      usage: { input_tokens: 10, output_tokens: 20 },
    });

    const result = convertAnthropicResponse(message);

    expect(result.content?.parts).toHaveLength(1);
    expect(result.content?.parts?.[0].functionCall).toBeUndefined();
    expect(result.content?.parts?.[0].text).toBe(
      JSON.stringify({ city: "Tokyo", temp: 21 }),
    );
    expect(JSON.parse(result.content?.parts?.[0].text as string)).toEqual({
      city: "Tokyo",
      temp: 21,
    });
  });

  it("non-streaming: a REAL tool still emits a functionCall (regression guard)", () => {
    const message = createMessage({
      content: [
        {
          type: "tool_use",
          caller: { type: "direct" },
          id: "call_1",
          name: "get_weather",
          input: { city: "Tokyo" },
        },
      ],
      stop_reason: "tool_use",
      usage: { input_tokens: 10, output_tokens: 20 },
    });

    const result = convertAnthropicResponse(message);

    expect(result.content?.parts?.[0].functionCall?.name).toBe("get_weather");
    expect(result.content?.parts?.[0].text).toBeUndefined();
  });

  it("streaming: json_output tool surfaces as TEXT at message_stop", () => {
    const acc = createAnthropicStreamAccumulator();
    acc.toolUses.set(0, {
      id: "c1",
      name: "json_output",
      input: '{"answer":42}',
    });

    const result = convertAnthropicStreamEvent({ type: "message_stop" }, acc);

    expect(result.isComplete).toBe(true);
    const part = result.response?.content?.parts?.[0];
    expect(part?.functionCall).toBeUndefined();
    expect(JSON.parse(part?.text as string)).toEqual({ answer: 42 });
  });

  it("streaming: real tool still emits functionCall at message_stop (regression guard)", () => {
    const acc = createAnthropicStreamAccumulator();
    acc.toolUses.set(0, {
      id: "c1",
      name: "get_weather",
      input: '{"city":"Tokyo"}',
    });

    const result = convertAnthropicStreamEvent({ type: "message_stop" }, acc);

    expect(result.response?.content?.parts?.[0].functionCall?.name).toBe(
      "get_weather",
    );
    expect(result.response?.content?.parts?.[0].text).toBeUndefined();
  });

  it("produces ADK-parseable JSON text with no functionCall (outputKey contract)", () => {
    const message = createMessage({
      content: [
        {
          type: "tool_use",
          caller: { type: "direct" },
          id: "call_1",
          name: "json_output",
          input: { a: 1, b: "two" },
        },
      ],
      stop_reason: "tool_use",
      usage: { input_tokens: 1, output_tokens: 1 },
    });

    const result = convertAnthropicResponse(message);
    const parts = result.content?.parts ?? [];

    // isFinalResponse would be true: no functionCall parts present.
    expect(parts.every((p) => p.functionCall === undefined)).toBe(true);
    // maybeSaveOutputToState reads parts.map(p=>p.text).join("") and JSON.parses.
    const resultStr = parts.map((p) => p.text ?? "").join("");
    expect(() => JSON.parse(resultStr)).not.toThrow();
    expect(JSON.parse(resultStr)).toEqual({ a: 1, b: "two" });
  });
});

describe("cache read tokens", () => {
  it("maps cache_read_input_tokens to cachedContentTokenCount (non-stream)", () => {
    const result = convertAnthropicResponse(
      createMessage({
        content: [{ type: "text", text: "Hi", citations: null }],
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_read_input_tokens: 1234,
        },
      }),
    );

    expect(result.usageMetadata?.cachedContentTokenCount).toBe(1234);
    // promptTokenCount is the full prompt (input + cache read).
    expect(result.usageMetadata?.promptTokenCount).toBe(1244);
    expect(result.usageMetadata?.totalTokenCount).toBe(1249);
  });

  it("omits cachedContentTokenCount when the API reports none (non-stream)", () => {
    const result = convertAnthropicResponse(
      createMessage({
        content: [{ type: "text", text: "Hi", citations: null }],
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
    );

    expect(result.usageMetadata).toBeDefined();
    expect("cachedContentTokenCount" in (result.usageMetadata ?? {})).toBe(
      false,
    );
  });

  it("accumulates cache_read_input_tokens from message_start in streams", () => {
    const acc = createAnthropicStreamAccumulator();
    convertAnthropicStreamEvent(
      {
        type: "message_start",
        message: {
          usage: {
            input_tokens: 7,
            output_tokens: 0,
            cache_read_input_tokens: 99,
          },
        },
      } as unknown as Anthropic.MessageStreamEvent,
      acc,
    );
    convertAnthropicStreamEvent(
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 3 },
      } as unknown as Anthropic.MessageStreamEvent,
      acc,
    );
    const { response } = convertAnthropicStreamEvent(
      { type: "message_stop" } as Anthropic.MessageStreamEvent,
      acc,
    );

    expect(response?.usageMetadata).toMatchObject({
      promptTokenCount: 106,
      candidatesTokenCount: 3,
      totalTokenCount: 109,
      cachedContentTokenCount: 99,
    });
    expect(acc.cacheReadTokens).toBeUndefined();
  });

  it("lets message_delta usage override the cache read count in streams", () => {
    const acc = createAnthropicStreamAccumulator();
    convertAnthropicStreamEvent(
      {
        type: "message_start",
        message: { usage: { input_tokens: 7, cache_read_input_tokens: 10 } },
      } as unknown as Anthropic.MessageStreamEvent,
      acc,
    );
    convertAnthropicStreamEvent(
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 3, cache_read_input_tokens: 42 },
      } as unknown as Anthropic.MessageStreamEvent,
      acc,
    );
    const { response } = convertAnthropicStreamEvent(
      { type: "message_stop" } as Anthropic.MessageStreamEvent,
      acc,
    );

    expect(response?.usageMetadata?.cachedContentTokenCount).toBe(42);
  });
});

describe("prompt token count includes the cache", () => {
  it("adds cache read and creation tokens to promptTokenCount (non-stream)", () => {
    const result = convertAnthropicResponse(
      createMessage({
        content: [{ type: "text", text: "Hi", citations: null }],
        usage: {
          input_tokens: 5,
          output_tokens: 20,
          cache_read_input_tokens: 100,
          cache_creation_input_tokens: 30,
        },
      }),
    );

    expect(result.usageMetadata).toMatchObject({
      promptTokenCount: 135,
      candidatesTokenCount: 20,
      totalTokenCount: 155,
      cachedContentTokenCount: 100,
    });
  });

  it("does not change counts when no cache is used", () => {
    const result = convertAnthropicResponse(
      createMessage({
        content: [{ type: "text", text: "Hi", citations: null }],
        usage: { input_tokens: 5, output_tokens: 20 },
      }),
    );

    expect(result.usageMetadata).toEqual({
      promptTokenCount: 5,
      candidatesTokenCount: 20,
      totalTokenCount: 25,
    });
  });

  it("adds cache creation tokens in streams and resets the accumulator", () => {
    const acc = createAnthropicStreamAccumulator();
    convertAnthropicStreamEvent(
      {
        type: "message_start",
        message: {
          usage: {
            input_tokens: 5,
            cache_read_input_tokens: 100,
            cache_creation_input_tokens: 30,
          },
        },
      } as unknown as Anthropic.MessageStreamEvent,
      acc,
    );
    convertAnthropicStreamEvent(
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 20 },
      } as unknown as Anthropic.MessageStreamEvent,
      acc,
    );
    const { response } = convertAnthropicStreamEvent(
      { type: "message_stop" } as Anthropic.MessageStreamEvent,
      acc,
    );

    expect(response?.usageMetadata).toMatchObject({
      promptTokenCount: 135,
      totalTokenCount: 155,
      cachedContentTokenCount: 100,
    });
    expect(acc.cacheCreationTokens).toBeUndefined();
  });
});

describe("malformed tool calls", () => {
  function streamToolTurn(
    json: string,
    stopReason: string,
    extra?: (acc: ReturnType<typeof createAnthropicStreamAccumulator>) => void,
  ) {
    const acc = createAnthropicStreamAccumulator();
    const send = (event: unknown) =>
      convertAnthropicStreamEvent(event as Anthropic.MessageStreamEvent, acc);
    send({ type: "message_start", message: { usage: { input_tokens: 4 } } });
    send({
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "toolu_1", name: "lookup" },
    });
    send({
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: json },
    });
    extra?.(acc);
    send({
      type: "message_delta",
      delta: { stop_reason: stopReason },
      usage: { output_tokens: 9 },
    });
    return send({ type: "message_stop" }).response;
  }

  it("reports truncated streamed arguments as MALFORMED_FUNCTION_CALL", () => {
    const response = streamToolTurn('{"city": "Tok', "max_tokens");

    expect(response?.finishReason).toBe(FinishReason.MALFORMED_FUNCTION_CALL);
    // The shared helper sets errorCode so ADK does not drop the response when
    // no retry plugin is installed (contract change in the helper, not here).
    expect(response?.errorCode).toBe("MALFORMED_FUNCTION_CALL");
    expect(response?.errorMessage).toContain("lookup");
    expect(response?.content).toBeUndefined();
    expect(response?.usageMetadata?.candidatesTokenCount).toBe(9);
  });

  it("keeps text and drops the function call when arguments are invalid", () => {
    const response = streamToolTurn("not json", "tool_use", (acc) => {
      acc.text = "Let me check.";
    });

    expect(response?.finishReason).toBe(FinishReason.MALFORMED_FUNCTION_CALL);
    expect(response?.errorCode).toBe("MALFORMED_FUNCTION_CALL");
    expect(response?.content?.parts).toEqual([{ text: "Let me check." }]);
  });

  it("treats a streamed tool call cut by max_tokens as truncated even if the JSON parses", () => {
    const response = streamToolTurn('{"city": "Tokyo"}', "max_tokens");

    expect(response?.finishReason).toBe(FinishReason.MALFORMED_FUNCTION_CALL);
  });

  it("accepts a streamed call without arguments", () => {
    const response = streamToolTurn("", "tool_use");

    expect(response?.finishReason).not.toBe(
      FinishReason.MALFORMED_FUNCTION_CALL,
    );
    expect(response?.errorCode).toBeUndefined();
    expect(response?.content?.parts?.[0]?.functionCall).toMatchObject({
      name: "lookup",
      args: {},
    });
  });

  it("does not flag a complete tool call", () => {
    const response = streamToolTurn('{"city": "Tokyo"}', "tool_use");

    expect(response?.content?.parts?.[0]?.functionCall?.args).toEqual({
      city: "Tokyo",
    });
  });

  it("reports a non-stream tool_use cut by max_tokens as malformed", () => {
    const result = convertAnthropicResponse(
      createMessage({
        content: [
          { type: "text", text: "Checking", citations: null },
          {
            type: "tool_use",
            id: "toolu_1",
            name: "lookup",
            input: { city: "To" },
            caller: { type: "direct" },
          } as unknown as Anthropic.ToolUseBlock,
        ],
        stop_reason: "max_tokens",
        usage: { input_tokens: 4, output_tokens: 9 },
      }),
    );

    expect(result.finishReason).toBe(FinishReason.MALFORMED_FUNCTION_CALL);
    expect(result.errorCode).toBe("MALFORMED_FUNCTION_CALL");
    expect(result.content?.parts).toEqual([{ text: "Checking" }]);
  });

  it("keeps a non-stream tool_use when the turn ended normally", () => {
    const result = convertAnthropicResponse(
      createMessage({
        content: [
          {
            type: "tool_use",
            caller: { type: "direct" },
            id: "toolu_1",
            name: "lookup",
            input: { city: "Tokyo" },
          } as unknown as Anthropic.ToolUseBlock,
        ],
        stop_reason: "tool_use",
        usage: { input_tokens: 4, output_tokens: 9 },
      }),
    );

    expect(result.finishReason).not.toBe(FinishReason.MALFORMED_FUNCTION_CALL);
    expect(result.content?.parts?.[0]?.functionCall?.name).toBe("lookup");
  });
});

describe("tool calls cut by the context window, and non-object inputs", () => {
  function toolUse(input: unknown, name = "lookup"): Anthropic.ToolUseBlock {
    return {
      type: "tool_use",
      caller: { type: "direct" },
      id: "toolu_1",
      name,
      input,
    } as unknown as Anthropic.ToolUseBlock;
  }

  it("reports a non-stream tool_use cut by the context window as malformed", () => {
    const result = convertAnthropicResponse(
      createMessage({
        content: [toolUse({ city: "To" })],
        stop_reason: "model_context_window_exceeded",
        usage: { input_tokens: 4, output_tokens: 9 },
      }),
    );
    expect(result.finishReason).toBe(FinishReason.MALFORMED_FUNCTION_CALL);
  });

  it("reports a streamed tool call cut by the context window as malformed", () => {
    const acc = createAnthropicStreamAccumulator();
    const send = (event: unknown) =>
      convertAnthropicStreamEvent(event as Anthropic.MessageStreamEvent, acc);
    send({ type: "message_start", message: { usage: { input_tokens: 4 } } });
    send({
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "toolu_1", name: "lookup" },
    });
    send({
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: '{"city": "Tokyo"}' },
    });
    send({
      type: "message_delta",
      delta: { stop_reason: "model_context_window_exceeded" },
      usage: { output_tokens: 9 },
    });
    const response = send({ type: "message_stop" }).response;
    expect(response?.finishReason).toBe(FinishReason.MALFORMED_FUNCTION_CALL);
  });

  it("reports a non-object non-stream tool input as malformed, not as {}", () => {
    for (const input of ["oops", 42, [1, 2], null]) {
      const result = convertAnthropicResponse(
        createMessage({
          content: [toolUse(input)],
          stop_reason: "tool_use",
          usage: { input_tokens: 4, output_tokens: 9 },
        }),
      );
      expect(result.finishReason).toBe(FinishReason.MALFORMED_FUNCTION_CALL);
      expect(result.errorMessage).toContain("lookup (not-an-object)");
    }
  });

  it("keeps a missing non-stream tool input as a call without arguments", () => {
    const result = convertAnthropicResponse(
      createMessage({
        content: [toolUse(undefined)],
        stop_reason: "tool_use",
        usage: { input_tokens: 4, output_tokens: 9 },
      }),
    );
    expect(result.content?.parts?.[0]?.functionCall?.args).toEqual({});
  });
});

describe("a user tool named json_output", () => {
  const block = {
    type: "tool_use",
    caller: { type: "direct" },
    id: "toolu_1",
    name: "json_output",
    input: { a: 1 },
  } as unknown as Anthropic.ToolUseBlock;

  it("is a function call when structured output was not requested (non-stream)", () => {
    const result = convertAnthropicResponse(
      createMessage({
        content: [block],
        stop_reason: "tool_use",
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      { structuredOutput: false },
    );
    expect(result.content?.parts?.[0]?.functionCall).toMatchObject({
      name: "json_output",
      args: { a: 1 },
    });
  });

  it("is a function call when structured output was not requested (stream)", () => {
    const acc = createAnthropicStreamAccumulator({ structuredOutput: false });
    const send = (event: unknown) =>
      convertAnthropicStreamEvent(event as Anthropic.MessageStreamEvent, acc);
    send({
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "toolu_1", name: "json_output" },
    });
    send({
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: '{"a":1}' },
    });
    send({ type: "message_delta", delta: { stop_reason: "tool_use" } });
    const response = send({ type: "message_stop" }).response;
    expect(response?.content?.parts?.[0]?.functionCall?.name).toBe(
      "json_output",
    );
  });
});

describe("no empty text parts", () => {
  // ADK's shouldIncludeEventInContext drops any history event whose first part
  // has `text === ""`, which removes the turn and its tool calls from the next
  // request ("No function call event found for function responses ids").
  const noEmptyText = (parts: Anthropic.MessageStreamEvent | unknown) =>
    (parts as { text?: string }[]).every((p) => p.text !== "");

  const send = (
    acc: ReturnType<typeof createAnthropicStreamAccumulator>,
    event: unknown,
  ) => convertAnthropicStreamEvent(event as Anthropic.MessageStreamEvent, acc);

  it("omits text on an empty thinking block (non-stream) and marks its signature", () => {
    const result = convertAnthropicResponse(
      createMessage({
        content: [
          { type: "thinking", thinking: "", signature: "SIG" },
          { type: "tool_use", id: "toolu_1", name: "lookup", input: {} },
        ] as Anthropic.Message["content"],
        stop_reason: "tool_use",
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    );

    const parts = result.content?.parts ?? [];
    expect(noEmptyText(parts)).toBe(true);
    expect(parts[0]?.text).toBeUndefined();
    expect(parts[0]?.thought).toBe(true);
    expect(parts[0]?.thoughtSignature).toBe(
      `${EMPTY_THINKING_SIGNATURE_PREFIX}SIG`,
    );
    expect(parts[1]?.functionCall?.name).toBe("lookup");
  });

  it("drops an empty text block and an empty thinking block without signature (non-stream)", () => {
    const result = convertAnthropicResponse(
      createMessage({
        content: [
          { type: "thinking", thinking: "", signature: "" },
          { type: "text", text: "", citations: null },
          { type: "text", text: "Hello", citations: null },
        ] as Anthropic.Message["content"],
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    );

    expect(result.content?.parts).toEqual([{ text: "Hello" }]);
  });

  it("omits text on an empty streamed thinking block that has a signature", () => {
    const acc = createAnthropicStreamAccumulator();
    send(acc, {
      type: "content_block_start",
      index: 0,
      content_block: { type: "thinking", thinking: "", signature: "" },
    });
    send(acc, {
      type: "content_block_delta",
      index: 0,
      delta: { type: "signature_delta", signature: "SIG" },
    });
    send(acc, {
      type: "content_block_start",
      index: 1,
      content_block: { type: "tool_use", id: "toolu_1", name: "lookup" },
    });
    send(acc, {
      type: "content_block_delta",
      index: 1,
      delta: { type: "input_json_delta", partial_json: "{}" },
    });
    send(acc, {
      type: "message_delta",
      delta: { stop_reason: "tool_use" },
      usage: { output_tokens: 3 },
    });
    const parts = send(acc, { type: "message_stop" }).response?.content?.parts;

    expect(noEmptyText(parts)).toBe(true);
    expect(parts?.[0]).toEqual({
      thought: true,
      thoughtSignature: `${EMPTY_THINKING_SIGNATURE_PREFIX}SIG`,
    });
    expect(parts?.[1]?.functionCall?.name).toBe("lookup");
  });

  it("emits no part for a streamed thinking block without text or signature", () => {
    const acc = createAnthropicStreamAccumulator();
    send(acc, {
      type: "content_block_start",
      index: 0,
      content_block: { type: "thinking", thinking: "", signature: "" },
    });
    acc.text = "Answer";
    const parts = send(acc, { type: "message_stop" }).response?.content?.parts;

    expect(parts).toEqual([{ text: "Answer" }]);
  });

  it("does not emit partial responses for empty text or thinking deltas", () => {
    const acc = createAnthropicStreamAccumulator();
    send(acc, {
      type: "content_block_start",
      index: 0,
      content_block: { type: "thinking", thinking: "", signature: "" },
    });

    const thinking = send(acc, {
      type: "content_block_delta",
      index: 0,
      delta: { type: "thinking_delta", thinking: "" },
    });
    const text = send(acc, {
      type: "content_block_delta",
      index: 1,
      delta: { type: "text_delta", text: "" },
    });

    expect(thinking.response).toBeUndefined();
    expect(text.response).toBeUndefined();
  });

  it("keeps a streamed redacted_thinking block in the final response", () => {
    const acc = createAnthropicStreamAccumulator();
    const start = send(acc, {
      type: "content_block_start",
      index: 0,
      content_block: { type: "redacted_thinking", data: "ENC" },
    });
    acc.text = "Done";
    const final = send(acc, { type: "message_stop" }).response?.content?.parts;

    // The partial is still emitted for live consumers...
    expect(start.response?.partial).toBe(true);
    // ...and the stored final event carries the block, after no empty text.
    expect(final).toEqual([
      { thought: true, thoughtSignature: `${THINKING_SIGNATURE_PREFIX}ENC` },
      { text: "Done" },
    ]);
  });

  it("ignores a redacted_thinking block with no payload", () => {
    const result = convertAnthropicResponse(
      createMessage({
        content: [
          { type: "redacted_thinking", data: "" },
          { type: "text", text: "Hi", citations: null },
        ] as Anthropic.Message["content"],
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    );

    expect(result.content?.parts).toEqual([{ text: "Hi" }]);
  });
});
