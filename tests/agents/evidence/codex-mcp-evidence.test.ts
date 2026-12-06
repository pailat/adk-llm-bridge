import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { normalizeCodexSdkEvent } from "../../../src/agents/driver/codex-message-mapper.js";
import { CodexSdkDriver } from "../../../src/agents/driver/codex-sdk.js";
import {
  CODEX_PROVIDER,
  CodexCliDriver,
  type CodexCliSpawn,
  type ExternalAgentArtifactEvent,
  type ExternalAgentEvent,
  type ExternalAgentRunRequest,
} from "../../../src/agents/index.js";
import { noHostMcpServers } from "../helpers.js";
import { tinyPng, tinyPngBase64 } from "./mcp-evidence-fixtures.js";

const request = (): ExternalAgentRunRequest => ({
  provider: CODEX_PROVIDER,
  context: { input: "go" } as never,
  workingDirectory: "/repo",
  permissions: { mode: "read-only", allowNetwork: true },
});

const mcpItem = (
  id: string,
  server: string,
  tool: string,
  content: unknown[],
  extra: Record<string, unknown> = {},
) => ({
  id,
  type: "mcp_tool_call",
  server,
  tool,
  arguments: { node: "Acme/Home" },
  status: "completed",
  result: { content, structured_content: null },
  ...extra,
});

async function* lines(items: readonly string[]) {
  for (const item of items) yield `${item}\n`;
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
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

async function runSdk(items: Record<string, unknown>[]) {
  const driver = new CodexSdkDriver({
    sdk: {
      startThread: () => ({
        runStreamed: async () => ({
          events: (async function* () {
            yield { type: "thread.started", thread_id: "th-1" };
            for (const item of items) {
              yield { type: "item.completed", item };
            }
            yield { type: "turn.completed", usage: { input_tokens: 1 } };
          })(),
        }),
      }),
      resumeThread: () => {
        throw new Error("not used");
      },
    },
  });
  return collect(driver.run(request()));
}

describe("Codex mapper MCP metadata", () => {
  test("a JSONL mcp_tool_call keeps its server and tool in metadata.mcp", async () => {
    const spawn: CodexCliSpawn = () => ({
      stdout: lines([
        JSON.stringify({
          type: "item.started",
          item: mcpItem("c1", "figma", "get_screenshot", []),
        }),
        JSON.stringify({
          type: "item.completed",
          item: mcpItem("c1", "figma", "get_screenshot", []),
        }),
        JSON.stringify({ type: "turn.completed" }),
      ]),
      exited: Promise.resolve(0),
    });
    const events = await collect(
      new CodexCliDriver({ listMcpServers: noHostMcpServers, spawn }).run(
        request(),
      ),
    );
    const calls = events.filter((e) => e.type === "tool_call");
    expect(calls[0]?.metadata?.mcp).toEqual({
      server: "figma",
      tool: "get_screenshot",
    });
  });

  test("the SDK mapper still maps an mcp_tool_call to a call and a result", () => {
    const events = normalizeCodexSdkEvent({
      type: "item.completed",
      item: mcpItem("c1", "figma", "get_screenshot", []),
    });
    expect(events.map((e) => e.type)).toEqual(["tool_call", "tool_result"]);
  });
});

describe("Codex SDK MCP evidence", () => {
  test("extracts the screenshot, references it and counts the call", async () => {
    const png = tinyPng(3);
    const data = png.toString("base64");
    const sha256 = createHash("sha256").update(png).digest("hex");
    const events = await runSdk([
      mcpItem("c1", "figma", "get_screenshot", [
        { type: "text", text: "Acme/Home" },
        { type: "image", data, mimeType: "image/png" },
      ]),
      mcpItem("c2", "figma", "get_node", [], {
        status: "failed",
        error: { message: "not found" },
      }),
    ]);

    expect(artifacts(events)).toEqual([
      expect.objectContaining({
        kind: "image",
        mimeType: "image/png",
        data,
        bytes: png.length,
        sha256,
        toolCallId: "c1",
        source: { server: "figma", tool: "get_screenshot" },
      }),
    ]);
    const result = events.find(
      (e) => e.type === "tool_result" && e.callId === "c1",
    );
    expect(JSON.stringify(result)).not.toContain(data);
    expect(JSON.stringify(result)).toContain(sha256);
    expect(completed(events)).toMatchObject({
      mcpToolCalls: {
        figma: {
          calls: 2,
          errors: 1,
          tools: { get_screenshot: 1, get_node: 1 },
        },
      },
      artifacts: { images: 1 },
    });
  });

  test("rejects an unsupported mime and invalid base64", async () => {
    const events = await runSdk([
      mcpItem("c1", "figma", "get_screenshot", [
        { type: "image", data: tinyPngBase64(), mimeType: "image/tiff" },
        { type: "image", data: "***", mimeType: "image/png" },
      ]),
    ]);
    expect(artifacts(events)).toHaveLength(0);
    expect(completed(events).artifacts).toBeUndefined();
    expect(completed(events).mcpToolCalls).toEqual({
      figma: { calls: 1, errors: 0, tools: { get_screenshot: 1 } },
    });
  });
});

describe("Codex CLI MCP evidence", () => {
  test("counts real calls even when maxToolEvents drops the events", async () => {
    const png = tinyPng(5);
    const data = png.toString("base64");
    const rows: string[] = [];
    for (const [id, tool] of [
      ["c1", "get_screenshot"],
      ["c2", "get_node"],
      ["c3", "get_node"],
    ] as const) {
      const item = mcpItem(
        id,
        "figma",
        tool,
        id === "c3" ? [{ type: "image", data, mimeType: "image/png" }] : [],
      );
      rows.push(JSON.stringify({ type: "item.started", item }));
      rows.push(JSON.stringify({ type: "item.completed", item }));
    }
    rows.push(JSON.stringify({ type: "turn.completed" }));
    const spawn: CodexCliSpawn = () => ({
      stdout: lines(rows),
      exited: Promise.resolve(0),
    });
    const events = await collect(
      new CodexCliDriver({
        listMcpServers: noHostMcpServers,
        spawn,
        maxToolEvents: 1,
      }).run(request()),
    );
    // Reporting is capped to one call; the report still counts all three.
    expect(events.filter((e) => e.type === "tool_call")).toHaveLength(1);
    expect(completed(events).mcpToolCalls).toEqual({
      figma: {
        calls: 3,
        errors: 0,
        tools: { get_screenshot: 1, get_node: 2 },
      },
    });
    // The evidence itself is not dropped with the capped tool events.
    expect(artifacts(events)).toHaveLength(1);
    expect(completed(events).artifacts).toEqual({ images: 1 });
  });
});

describe("scrubbedRun and artifact data", () => {
  test("a secret inside the base64 leaves data intact; other fields are scrubbed", async () => {
    const { scrubbedRun } = await import(
      "../../../src/agents/driver/codex-mcp-servers.js"
    );
    const { SecretScrubber } = await import(
      "../../../src/agents/driver/mcp-secrets.js"
    );
    const data = tinyPngBase64();
    const secret = data.slice(0, 16);
    const scrubber = new SecretScrubber();
    scrubber.add(secret);
    const artifact = {
      type: "artifact",
      kind: "image",
      mimeType: "image/png",
      data,
      bytes: tinyPng().length,
      sha256: createHash("sha256").update(tinyPng()).digest("hex"),
      toolCallId: `call-${secret}`,
      timestamp: 1,
    } as ExternalAgentArtifactEvent;
    const out = await collect(
      scrubbedRun(
        scrubber,
        (async function* () {
          yield artifact;
          yield { type: "output", content: `see ${secret}` } as never;
        })(),
      ),
    );
    const first = out[0] as ExternalAgentArtifactEvent;
    expect(first.data).toBe(data);
    expect(
      createHash("sha256")
        .update(Buffer.from(first.data, "base64"))
        .digest("hex"),
    ).toBe(first.sha256);
    expect(first.toolCallId).not.toContain(secret);
    expect(JSON.stringify(out[1])).not.toContain(secret);
  });
});
