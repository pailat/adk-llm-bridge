import { describe, expect, test } from "bun:test";
import { InMemoryArtifactService, InMemoryRunner, Runner } from "@google/adk";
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
  async function runWith(artifactService?: InMemoryArtifactService) {
    const agent = new ExternalAgent({
      name: "designer",
      provider: CLAUDE_PROVIDER,
      driver: new ScriptedDriver(),
    });
    const runner = new InMemoryRunner({ agent, appName: "app" });
    // InMemoryRunner brings its own artifact service; a plain Runner has none.
    const r = new Runner({
      agent,
      appName: "app",
      sessionService: runner.sessionService,
      ...(artifactService ? { artifactService } : {}),
    });
    const session = await runner.sessionService.createSession({
      appName: "app",
      userId: "u",
    });
    const events = [];
    for await (const event of r.runAsync({
      userId: "u",
      sessionId: session.id,
      newMessage: { role: "user", parts: [{ text: "go" }] },
    })) {
      events.push(event);
    }
    const stored = await runner.sessionService.getSession({
      appName: "app",
      userId: "u",
      sessionId: session.id,
    });
    return { events, stored };
  }

  test("with an artifact service the image is saved, not carried in an event", async () => {
    const service = new InMemoryArtifactService();
    const { events, stored } = await runWith(service);
    const artifact = events.find(
      (e) => e.customMetadata?.externalAgentArtifact,
    );
    expect(artifact?.content).toBeUndefined();
    const filename = "external-agent/abc.png";
    expect(artifact?.actions.artifactDelta).toEqual({ [filename]: 0 });
    expect(artifact?.customMetadata?.externalAgentArtifact).toMatchObject({
      kind: "image",
      sha256: "abc",
      toolCallId: "t1",
      source: { server: "figma", tool: "get_screenshot" },
    });
    const loaded = await service.loadArtifact({
      appName: "app",
      userId: "u",
      sessionId: stored?.id ?? "",
      filename,
    });
    expect(loaded?.inlineData).toEqual({ mimeType: "image/png", data });
    expect(JSON.stringify(events)).not.toContain(data);
    expect(JSON.stringify(stored?.events)).not.toContain(data);
  });

  test("without a service the bytes ride a partial event that is not persisted or final", async () => {
    const { events, stored } = await runWith();
    const artifact = events.find((e) =>
      e.content?.parts?.some((p) => p.inlineData),
    );
    expect(artifact?.partial).toBe(true);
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
    expect(JSON.stringify(stored?.events)).not.toContain(data);
    // The final text is still the last, final event.
    const finals = events.filter(
      (e) => !e.partial && e.content?.parts?.[0]?.text,
    );
    expect(finals.at(-1)?.content?.parts?.[0]?.text).toBe("Done.");
    const report = events
      .map((e) => e.customMetadata?.externalAgentRun)
      .find(Boolean);
    expect(report).toMatchObject({ artifacts: { images: 1 } });
  });
});
