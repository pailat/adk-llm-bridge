import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { ClaudeAgentSdkDriver } from "../../../src/agents/driver/claude-agent-sdk.js";
import type {
  ExternalAgentArtifactEvent,
  ExternalAgentEvent,
} from "../../../src/agents/events.js";
import type { ExternalAgentRunRequest } from "../../../src/agents/external-agent-driver.js";
import { CLAUDE_PROVIDER } from "../../../src/agents/provider/schema.js";
import { captureWarnings } from "../../helpers/fake-logger.js";
import { tinyPng, tinyPngBase64 } from "./mcp-evidence-fixtures.js";

const INIT = {
  type: "system",
  subtype: "init",
  model: "claude-haiku-5-5",
  session_id: "s-1",
  tools: ["Read"],
  mcp_servers: [
    { name: "figma", status: "connected" },
    { name: "acme-docs", status: "connected" },
  ],
};

const RESULT = {
  type: "result",
  subtype: "success",
  result: "Done.",
  session_id: "s-1",
};

const toolUse = (name: string, id: string) => ({
  type: "assistant",
  parent_tool_use_id: null,
  session_id: "s-1",
  message: {
    role: "assistant",
    content: [{ type: "tool_use", id, name, input: { node: "Acme/Home" } }],
  },
});

const toolResult = (id: string, content: unknown, isError = false) => ({
  type: "user",
  parent_tool_use_id: null,
  session_id: "s-1",
  message: {
    role: "user",
    content: [
      {
        type: "tool_result",
        tool_use_id: id,
        content,
        ...(isError ? { is_error: true } : {}),
      },
    ],
  },
});

async function run(
  steps: Record<string, unknown>[],
): Promise<ExternalAgentEvent[]> {
  const sdk = {
    query: () =>
      (async function* () {
        for (const step of steps) yield step;
      })(),
    tool: (name: string) => ({ name }),
    createSdkMcpServer: (config: Record<string, unknown>) => config,
  };
  const request: ExternalAgentRunRequest = {
    provider: CLAUDE_PROVIDER,
    context: { input: "hi" } as never,
    workingDirectory: "/repo",
    permissions: { mode: "read-only" },
  };
  const events: ExternalAgentEvent[] = [];
  for await (const event of new ClaudeAgentSdkDriver({
    sdk: sdk as never,
    tools: ["Read"],
    inheritHostConfig: true,
  }).run(request)) {
    events.push(event);
  }
  return events;
}

const artifacts = (events: ExternalAgentEvent[]) =>
  events.filter(
    (event): event is ExternalAgentArtifactEvent => event.type === "artifact",
  );
const completed = (events: ExternalAgentEvent[]) =>
  events.find((event) => event.type === "completed") as Extract<
    ExternalAgentEvent,
    { type: "completed" }
  >;

describe("Claude SDK MCP evidence", () => {
  test("turns an MCP image result into an artifact and a reference", async () => {
    const png = tinyPng(7);
    const data = png.toString("base64");
    const sha256 = createHash("sha256").update(png).digest("hex");
    const events = await run([
      INIT,
      toolUse("mcp__figma__get_screenshot", "t1"),
      toolResult("t1", [
        { type: "text", text: "Acme/Home" },
        { type: "image", data, mimeType: "image/png" },
      ]),
      RESULT,
    ]);

    const [artifact] = artifacts(events);
    expect(artifact).toMatchObject({
      type: "artifact",
      kind: "image",
      mimeType: "image/png",
      data,
      bytes: png.length,
      sha256,
      toolCallId: "t1",
      source: { server: "figma", tool: "get_screenshot" },
    });
    const result = events.find((event) => event.type === "tool_result");
    expect(result).toMatchObject({
      result: [
        { type: "text", text: "Acme/Home" },
        {
          type: "image",
          artifact: sha256,
          mimeType: "image/png",
          bytes: png.length,
        },
      ],
    });
    expect(
      JSON.stringify(events.filter((e) => e.type !== "artifact")),
    ).not.toContain(data);
    // The artifact follows the result it came from.
    expect(events.indexOf(artifact as ExternalAgentEvent)).toBeGreaterThan(
      events.findIndex((event) => event.type === "tool_result"),
    );
  });

  test("reads Anthropic base64 image blocks", async () => {
    const data = tinyPngBase64(1);
    const events = await run([
      INIT,
      toolUse("mcp__figma__get_screenshot", "t1"),
      toolResult("t1", [
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", data },
        },
      ]),
      RESULT,
    ]);
    expect(artifacts(events)).toHaveLength(1);
    expect(artifacts(events)[0]?.data).toBe(data);
    expect(
      JSON.stringify(events.find((e) => e.type === "tool_result")),
    ).not.toContain(data);
  });

  test("counts MCP calls and errors per server and tool", async () => {
    const events = await run([
      INIT,
      toolUse("mcp__figma__get_screenshot", "t1"),
      toolResult("t1", [
        { type: "image", data: tinyPngBase64(), mimeType: "image/png" },
      ]),
      toolUse("mcp__figma__get_screenshot", "t2"),
      toolResult("t2", "node not found", true),
      toolUse("mcp__figma__get_node", "t3"),
      toolResult("t3", "ok"),
      toolUse("mcp__acme-docs__search", "t4"),
      toolResult("t4", "ok"),
      toolUse("Read", "t5"),
      toolResult("t5", "plain"),
      RESULT,
    ]);
    expect(completed(events)).toMatchObject({
      mcpToolCalls: {
        figma: {
          calls: 3,
          errors: 1,
          tools: { get_screenshot: 2, get_node: 1 },
        },
        "acme-docs": { calls: 1, errors: 0, tools: { search: 1 } },
      },
      artifacts: { images: 1 },
    });
  });

  test("reports nothing when there were no MCP calls or images", async () => {
    const events = await run([
      INIT,
      toolUse("Read", "t1"),
      toolResult("t1", "plain"),
      RESULT,
    ]);
    expect(completed(events).mcpToolCalls).toBeUndefined();
    expect(completed(events).artifacts).toBeUndefined();
  });

  test("rejects unsupported mime types and invalid base64", async () => {
    const good = tinyPngBase64();
    const events = await run([
      INIT,
      toolUse("mcp__figma__get_screenshot", "t1"),
      toolResult("t1", [
        { type: "image", data: good, mimeType: "image/svg+xml" },
        { type: "image", data: "not base64 !!", mimeType: "image/png" },
        { type: "image", data: good, mimeType: "text/html" },
      ]),
      RESULT,
    ]);
    expect(artifacts(events)).toHaveLength(0);
    expect(completed(events).artifacts).toBeUndefined();
  });

  test("omits an image over 8 MiB and warns once", async () => {
    const big = Buffer.alloc(8 * 1024 * 1024 + 1, 1).toString("base64");
    const warnings = captureWarnings();
    try {
      const events = await run([
        INIT,
        toolUse("mcp__figma__get_screenshot", "t1"),
        toolResult("t1", [
          { type: "image", data: big, mimeType: "image/png" },
          { type: "image", data: big, mimeType: "image/png" },
        ]),
        RESULT,
      ]);
      expect(artifacts(events)).toHaveLength(0);
      const result = events.find((e) => e.type === "tool_result");
      expect(result).toMatchObject({
        result: [
          { type: "image", mimeType: "image/png", omitted: "size" },
          { type: "image", mimeType: "image/png", omitted: "size" },
        ],
      });
      expect(JSON.stringify(result)).not.toContain(big.slice(0, 64));
      expect(warnings).toHaveBeenCalledTimes(1);
    } finally {
      warnings.mockRestore();
    }
  });

  test("keeps the first 32 images and omits the rest by count", async () => {
    const warnings = captureWarnings();
    try {
      const images = Array.from({ length: 34 }, (_, i) => ({
        type: "image",
        data: tinyPngBase64(i),
        mimeType: "image/png",
      }));
      const events = await run([
        INIT,
        toolUse("mcp__figma__get_screenshot", "t1"),
        toolResult("t1", images),
        RESULT,
      ]);
      expect(artifacts(events)).toHaveLength(32);
      const result = events.find((e) => e.type === "tool_result") as {
        result: Array<Record<string, unknown>>;
      };
      expect(result.result.filter((r) => r.omitted === "count")).toHaveLength(
        2,
      );
      expect(completed(events).artifacts).toEqual({
        images: 32,
        omitted: { count: 2 },
      });
      expect(warnings).toHaveBeenCalledTimes(1);
    } finally {
      warnings.mockRestore();
    }
  });
});
