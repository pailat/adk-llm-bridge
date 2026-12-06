import { describe, expect, test } from "bun:test";
import { InMemoryRunner } from "@google/adk";
import {
  ExternalAgent,
  type ExternalAgentDriver,
  type ExternalAgentEvent,
} from "../../../src/agents/index.js";
import { CLAUDE_PROVIDER } from "../../../src/agents/provider/schema.js";
import { tinyPng } from "./mcp-evidence-fixtures.js";

const png = tinyPng(2);
const data = png.toString("base64");

class ScriptedDriver implements ExternalAgentDriver {
  readonly providerId = CLAUDE_PROVIDER.id;
  async *run(): AsyncGenerator<ExternalAgentEvent> {
    yield { type: "started", providerId: this.providerId };
    yield {
      type: "artifact",
      kind: "image",
      mimeType: "image/png",
      data,
      bytes: png.length,
      sha256: "abc",
      toolCallId: "t1",
      source: { server: "figma", tool: "get_screenshot" },
      timestamp: 1,
    };
    yield { type: "output", content: "Done." };
    yield {
      type: "completed",
      exitCode: 0,
      mcpToolCalls: {
        figma: { calls: 1, errors: 0, tools: { get_screenshot: 1 } },
      },
      artifacts: { images: 1 },
    };
  }
}

describe("ExternalAgent artifact events", () => {
  test("surfaces an artifact as an inlineData part and reports the run", async () => {
    const agent = new ExternalAgent({
      name: "designer",
      provider: CLAUDE_PROVIDER,
      driver: new ScriptedDriver(),
    });
    const runner = new InMemoryRunner({ agent, appName: "app" });
    const session = await runner.sessionService.createSession({
      appName: "app",
      userId: "u",
    });
    const events = [];
    for await (const event of runner.runAsync({
      userId: "u",
      sessionId: session.id,
      newMessage: { role: "user", parts: [{ text: "go" }] },
    })) {
      events.push(event);
    }
    const artifact = events.find((e) =>
      e.content?.parts?.some((p) => p.inlineData),
    );
    expect(artifact?.content?.parts?.[0]?.inlineData).toEqual({
      mimeType: "image/png",
      data,
    });
    expect(artifact?.customMetadata?.externalAgentArtifact).toMatchObject({
      kind: "image",
      sha256: "abc",
      bytes: png.length,
      toolCallId: "t1",
      source: { server: "figma", tool: "get_screenshot" },
    });
    expect(JSON.stringify(artifact?.customMetadata)).not.toContain(data);
    const report = events
      .map((e) => e.customMetadata?.externalAgentRun)
      .find(Boolean);
    expect(report).toMatchObject({
      mcpToolCalls: {
        figma: { calls: 1, errors: 0, tools: { get_screenshot: 1 } },
      },
      artifacts: { images: 1 },
    });
  });
});
