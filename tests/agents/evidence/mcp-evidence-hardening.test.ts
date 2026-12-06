import { describe, expect, test } from "bun:test";
import { McpEvidence } from "../../../src/agents/driver/mcp-evidence.js";
import {
  CODEX_PROVIDER,
  CodexCliDriver,
  type CodexCliSpawn,
  type ExternalAgentEvent,
  type ExternalAgentRunRequest,
} from "../../../src/agents/index.js";
import { noHostMcpServers } from "../helpers.js";
import { tinyPngBase64 } from "./mcp-evidence-fixtures.js";

const mcp = { server: "figma", tool: "get_screenshot" };

const result = (
  value: unknown,
  extra: Record<string, unknown> = {},
  callId: string | null = "c1",
): ExternalAgentEvent => ({
  type: "tool_result",
  name: "mcp__figma__get_screenshot",
  ...(callId === null ? {} : { callId }),
  result: value,
  metadata: { mcp, status: "completed" },
  ...extra,
});

const completedOf = (evidence: McpEvidence) =>
  evidence.finish({ type: "completed", exitCode: 0 });

describe("MCP results that say they failed", () => {
  for (const key of ["is_error", "isError"]) {
    test(`${key}: true on a completed result counts as an error`, () => {
      const evidence = new McpEvidence();
      evidence.process(result({ content: [], [key]: true }));
      expect(completedOf(evidence).mcpToolCalls?.figma).toMatchObject({
        calls: 1,
        errors: 1,
      });
    });
  }
  test("is_error: false is not an error", () => {
    const evidence = new McpEvidence();
    evidence.process(result({ content: [], is_error: false }));
    expect(completedOf(evidence).mcpToolCalls?.figma?.errors).toBe(0);
  });
});

describe("image block hardening", () => {
  const block = (data: string) => ({
    content: [{ type: "image", mimeType: "image/png", data }],
  });
  const first = (events: ExternalAgentEvent[]) =>
    (events[0] as { result: { content: Record<string, unknown>[] } }).result
      .content[0];

  test("an over-ceiling base64 string is omitted without whitespace stripping", () => {
    const evidence = new McpEvidence();
    const events = evidence.process(
      result(block("A".repeat(12 * 1024 * 1024))),
    );
    expect(first(events)).toMatchObject({ omitted: "size" });
    expect(events).toHaveLength(1);
  });

  test("an over-ceiling whitespace run is checked in linear time", () => {
    const evidence = new McpEvidence();
    const data = `A${" ".repeat(12 * 1024 * 1024)}!`;
    const started = performance.now();
    const events = evidence.process(result(block(data)));
    expect(performance.now() - started).toBeLessThan(1000);
    expect(first(events)?.data).toBe(data);
  });

  test("an over-ceiling wrapped base64 string is still omitted", () => {
    const evidence = new McpEvidence();
    const line = `${"A".repeat(76)}\n`;
    const data = `${line.repeat(Math.ceil((12 * 1024 * 1024) / 77))}AA==\n`;
    const events = evidence.process(result(block(data)));
    expect(first(events)).toMatchObject({ omitted: "size" });
  });

  test("a long non-base64 string stays in the result", () => {
    const evidence = new McpEvidence();
    const data = "!".repeat(12 * 1024 * 1024);
    const events = evidence.process(result(block(data)));
    expect(events).toHaveLength(1);
    expect(first(events)?.data).toBe(data);
    expect(first(events)?.omitted).toBeUndefined();
  });

  test("a non-base64 string of a size over the cap is not dropped", () => {
    const evidence = new McpEvidence();
    const data = `${"A".repeat(11 * 1024 * 1024)}!!!!`;
    const events = evidence.process(result(block(data)));
    expect(first(events)?.data).toBe(data);
  });

  test("a __proto__ key is copied as data, never as a prototype", () => {
    const evidence = new McpEvidence();
    const raw = JSON.parse(
      `{"__proto__":{"type":"image","mimeType":"image/png","data":"${tinyPngBase64()}"},"x":1}`,
    );
    const events = evidence.process(result(raw));
    const out = (events[0] as { result: Record<string, unknown> }).result;
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.hasOwn(out, "__proto__")).toBe(true);
    expect(out.x).toBe(1);
    expect(events).toHaveLength(2);
  });
});

describe("one counting point", () => {
  test("an event without a callId counts once when processed twice", () => {
    const evidence = new McpEvidence();
    const call: ExternalAgentEvent = {
      type: "tool_call",
      name: "mcp__figma__get_screenshot",
      input: {},
      metadata: { mcp },
    };
    const once = evidence.process(call);
    for (const event of once) evidence.process(event);
    expect(completedOf(evidence).mcpToolCalls?.figma?.calls).toBe(1);
  });

  test("an anonymous call and its result are one call", () => {
    const evidence = new McpEvidence();
    evidence.process({
      type: "tool_call",
      name: "mcp__figma__get_screenshot",
      input: {},
      metadata: { mcp },
    });
    evidence.process(result({ content: [] }, {}, null));
    expect(completedOf(evidence).mcpToolCalls?.figma?.calls).toBe(1);
  });

  test("CodexCliDriver counts an id-less MCP item once", async () => {
    const item = {
      type: "mcp_tool_call",
      server: "figma",
      tool: "get_screenshot",
      arguments: {},
      status: "completed",
      result: { content: [], structured_content: null },
    };
    const spawn: CodexCliSpawn = () => ({
      stdout: (async function* () {
        yield `${JSON.stringify({ type: "item.completed", item })}\n`;
        yield `${JSON.stringify({ type: "turn.completed" })}\n`;
      })(),
      exited: Promise.resolve(0),
    });
    const request: ExternalAgentRunRequest = {
      provider: CODEX_PROVIDER,
      context: { input: "go" } as never,
      workingDirectory: "/repo",
      permissions: { mode: "read-only", allowNetwork: true },
    };
    const events: ExternalAgentEvent[] = [];
    for await (const event of new CodexCliDriver({
      listMcpServers: noHostMcpServers,
      spawn,
    }).run(request)) {
      events.push(event);
    }
    const done = events.find((e) => e.type === "completed") as {
      mcpToolCalls?: Record<string, { calls: number }>;
    };
    expect(done.mcpToolCalls?.figma?.calls).toBe(1);
  });
});

test("calls without ids are paired within their own server", () => {
  const evidence = new McpEvidence();
  const event = (
    type: "tool_call" | "tool_result",
    server: string,
  ): ExternalAgentEvent =>
    ({
      type,
      name: `mcp__${server}__get_screenshot`,
      ...(type === "tool_call" ? { input: {} } : { result: { content: [] } }),
      metadata: { mcp: { server, tool: "get_screenshot" } },
    }) as ExternalAgentEvent;
  evidence.process(event("tool_call", "acme_a"));
  evidence.process(event("tool_result", "acme_b"));
  const counts = completedOf(evidence).mcpToolCalls;
  expect(counts?.acme_a?.calls).toBe(1);
  expect(counts?.acme_b?.calls).toBe(1);
});

describe("omitted images in the run report", () => {
  const shot = (data: string, callId: string) =>
    result(
      { content: [{ type: "image", mimeType: "image/png", data }] },
      {},
      callId,
    );

  test("an image over the size cap marks the evidence incomplete", () => {
    const evidence = new McpEvidence();
    evidence.process(shot("A".repeat(12 * 1024 * 1024), "c1"));
    expect(completedOf(evidence).artifacts).toEqual({
      images: 0,
      omitted: { size: 1 },
    });
  });

  test("images past the count cap are counted as omitted", () => {
    const evidence = new McpEvidence();
    for (let index = 0; index < 34; index++) {
      evidence.process(shot(tinyPngBase64(index), `c${index}`));
    }
    expect(completedOf(evidence).artifacts).toEqual({
      images: 32,
      omitted: { count: 2 },
    });
  });

  test("a run with every image kept has no omitted field", () => {
    const evidence = new McpEvidence();
    evidence.process(shot(tinyPngBase64(), "c1"));
    expect(completedOf(evidence).artifacts).toEqual({ images: 1 });
  });
});
