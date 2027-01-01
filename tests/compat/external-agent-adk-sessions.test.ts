/**
 * Contract of owner direction 2kydpcwt (bridge 0.7.8, task yj4z5rpx): the
 * bridge exposes external coding agents to Pai as ADK agents, with ADK
 * sessions for continuity. Through a real ADK `Runner` and session service:
 *
 * - two turns in one ADK session run as one provider session (the second
 *   turn resumes the id the first one reported);
 * - the provider session id lives in that ADK session's own state, so a new
 *   driver and agent (a restart, another replica) resume it;
 * - provider session ids are scoped: another ADK session, or another user
 *   with the same session id, never resumes someone else's provider session;
 * - tool calls and results reach the ADK timeline as events.
 *
 * Claude runs on the Agent SDK driver and Codex on the SDK driver, both with
 * fake SDKs (no binary, no network). OpenCode has no driver in this branch.
 */
import { describe, expect, test } from "bun:test";
import { type Event, InMemorySessionService, Runner } from "@google/adk";
import { ClaudeAgentSdkDriver } from "../../src/agents/driver/claude-agent-sdk.js";
import {
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  CodexSdkDriver,
  type ExternalAgentDriver,
  ExternalAgent,
} from "../../src/agents/index.js";

const APP = "acme-app";
const MODEL = "claude-haiku-5-5";

/** A fake Claude Agent SDK: one session per fresh query, kept on resume. */
class FakeClaude {
  readonly resumes: Array<string | undefined> = [];
  #created = 0;
  /** When set, the next query reports a tool call and its result. */
  withTool = false;

  readonly sdk = {
    query: ({ options }: { options: Record<string, unknown> }) => {
      const resume =
        typeof options.resume === "string" ? options.resume : undefined;
      this.resumes.push(resume);
      const sessionId = resume ?? `acme-claude-${++this.#created}`;
      const tool = this.withTool;
      this.withTool = false;
      const messages: unknown[] = [
        {
          type: "system",
          subtype: "init",
          model: MODEL,
          session_id: sessionId,
          tools: [],
          mcp_servers: [],
        },
      ];
      if (tool) {
        messages.push(
          {
            type: "assistant",
            session_id: sessionId,
            message: {
              role: "assistant",
              content: [
                {
                  type: "tool_use",
                  id: "acme-tool-1",
                  name: "Read",
                  input: { file_path: "/acme/README.md" },
                },
              ],
            },
          },
          {
            type: "user",
            session_id: sessionId,
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "acme-tool-1",
                  content: "Acme readme",
                },
              ],
            },
          },
        );
      }
      messages.push({
        type: "result",
        subtype: "success",
        result: `answer from ${sessionId}`,
        session_id: sessionId,
        num_turns: 1,
        duration_ms: 5,
        total_cost_usd: 0,
        modelUsage: {},
      });
      return (async function* () {
        yield* messages;
      })();
    },
    tool: (name: string) => ({ name }),
    createSdkMcpServer: (config: Record<string, unknown>) => config,
  };

  driver(): ClaudeAgentSdkDriver {
    return new ClaudeAgentSdkDriver({
      pathToClaudeCodeExecutable: "/fake/claude",
      sdk: this.sdk,
    } as never);
  }
}

/** A fake Codex SDK: a new thread id per started thread, kept on resume. */
class FakeCodex {
  readonly resumed: string[] = [];
  #created = 0;

  driver(): CodexSdkDriver {
    const thread = (id: string | null) => {
      const threadId = id ?? `acme-codex-${++this.#created}`;
      return {
        id,
        runStreamed: async () => ({
          events: (async function* () {
            yield { type: "thread.started", thread_id: threadId };
            yield {
              type: "item.completed",
              item: {
                id: "acme-msg",
                type: "agent_message",
                text: `answer from ${threadId}`,
              },
            };
            yield { type: "turn.completed", usage: { input_tokens: 1 } };
          })(),
        }),
      } as never;
    };
    return new CodexSdkDriver({
      sdk: {
        startThread: () => thread(null),
        resumeThread: (id: string) => {
          this.resumed.push(id);
          return thread(id);
        },
      },
    } as never);
  }
}

function agentFor(
  kind: "claude" | "codex",
  driver: ExternalAgentDriver,
): ExternalAgent {
  return new ExternalAgent({
    name: `acme_${kind}`,
    provider: kind === "claude" ? CLAUDE_PROVIDER : CODEX_PROVIDER,
    driver,
    permissions: { mode: "read-only", allowNetwork: true },
  } as never);
}

async function turn(
  runner: Runner,
  userId: string,
  sessionId: string,
  text: string,
): Promise<Event[]> {
  const events: Event[] = [];
  for await (const event of runner.runAsync({
    userId,
    sessionId,
    newMessage: { role: "user", parts: [{ text }] },
  })) {
    events.push(event);
  }
  return events;
}

async function stateOf(
  service: InMemorySessionService,
  userId: string,
  sessionId: string,
): Promise<Record<string, unknown>> {
  const session = await service.getSession({
    appName: APP,
    userId,
    sessionId,
  });
  return (session?.state ?? {}) as Record<string, unknown>;
}

function stateKeyFor(kind: "claude" | "codex"): string {
  return kind === "claude"
    ? "claude_sdk_session:acme_claude"
    : "codex_thread:acme_codex";
}

describe("Claude Code through ADK sessions", () => {
  test("two turns in one ADK session run as one provider session", async () => {
    const fake = new FakeClaude();
    const service = new InMemorySessionService();
    const runner = new Runner({
      appName: APP,
      agent: agentFor("claude", fake.driver()),
      sessionService: service,
    });
    await service.createSession({
      appName: APP,
      userId: "acme-user-a",
      sessionId: "acme-s1",
    });
    await turn(runner, "acme-user-a", "acme-s1", "first");
    await turn(runner, "acme-user-a", "acme-s1", "second");
    expect(fake.resumes).toEqual([undefined, "acme-claude-1"]);
    const state = await stateOf(service, "acme-user-a", "acme-s1");
    expect(state[stateKeyFor("claude")]).toBe("acme-claude-1");
  });

  test("a new driver and agent resume from ADK session state", async () => {
    const fake = new FakeClaude();
    const service = new InMemorySessionService();
    await service.createSession({
      appName: APP,
      userId: "acme-user-a",
      sessionId: "acme-s1",
    });
    const first = new Runner({
      appName: APP,
      agent: agentFor("claude", fake.driver()),
      sessionService: service,
    });
    await turn(first, "acme-user-a", "acme-s1", "first");
    const restarted = new Runner({
      appName: APP,
      agent: agentFor("claude", fake.driver()),
      sessionService: service,
    });
    await turn(restarted, "acme-user-a", "acme-s1", "after restart");
    expect(fake.resumes).toEqual([undefined, "acme-claude-1"]);
  });

  test("another ADK session of the same user gets its own provider session", async () => {
    const fake = new FakeClaude();
    const service = new InMemorySessionService();
    const runner = new Runner({
      appName: APP,
      agent: agentFor("claude", fake.driver()),
      sessionService: service,
    });
    for (const id of ["acme-s1", "acme-s2"]) {
      await service.createSession({
        appName: APP,
        userId: "acme-user-a",
        sessionId: id,
      });
    }
    await turn(runner, "acme-user-a", "acme-s1", "one");
    await turn(runner, "acme-user-a", "acme-s2", "two");
    await turn(runner, "acme-user-a", "acme-s1", "one again");
    expect(fake.resumes).toEqual([undefined, undefined, "acme-claude-1"]);
  });

  test("another user with the same session id never resumes the first user's provider session", async () => {
    const fake = new FakeClaude();
    const service = new InMemorySessionService();
    const runner = new Runner({
      appName: APP,
      agent: agentFor("claude", fake.driver()),
      sessionService: service,
    });
    for (const userId of ["acme-user-a", "acme-user-b"]) {
      await service.createSession({
        appName: APP,
        userId,
        sessionId: "acme-shared",
      });
    }
    await turn(runner, "acme-user-a", "acme-shared", "from a");
    const events = await turn(runner, "acme-user-b", "acme-shared", "from b");
    expect(fake.resumes).toEqual([undefined, undefined]);
    const text = JSON.stringify(events);
    expect(text).not.toContain("acme-claude-1");
    const stateB = await stateOf(service, "acme-user-b", "acme-shared");
    expect(stateB[stateKeyFor("claude")]).toBe("acme-claude-2");
  });

  test("tool calls and results reach the ADK timeline", async () => {
    const fake = new FakeClaude();
    fake.withTool = true;
    const service = new InMemorySessionService();
    const runner = new Runner({
      appName: APP,
      agent: agentFor("claude", fake.driver()),
      sessionService: service,
    });
    await service.createSession({
      appName: APP,
      userId: "acme-user-a",
      sessionId: "acme-s1",
    });
    await turn(runner, "acme-user-a", "acme-s1", "read it");
    const session = await service.getSession({
      appName: APP,
      userId: "acme-user-a",
      sessionId: "acme-s1",
    });
    const parts = (session?.events ?? []).flatMap(
      (event) => event.content?.parts ?? [],
    );
    const call = parts.find((part) => part.functionCall?.name === "Read");
    const result = parts.find(
      (part) => part.functionResponse?.name === "Read",
    );
    expect(call?.functionCall?.id).toBe("acme-tool-1");
    expect(result?.functionResponse?.id).toBe("acme-tool-1");
  });
});

describe("Codex through ADK sessions", () => {
  test("two turns in one ADK session resume one thread, kept in session state", async () => {
    const fake = new FakeCodex();
    const service = new InMemorySessionService();
    const runner = new Runner({
      appName: APP,
      agent: agentFor("codex", fake.driver()),
      sessionService: service,
    });
    await service.createSession({
      appName: APP,
      userId: "acme-user-a",
      sessionId: "acme-s1",
    });
    await turn(runner, "acme-user-a", "acme-s1", "first");
    await turn(runner, "acme-user-a", "acme-s1", "second");
    expect(fake.resumed).toEqual(["acme-codex-1"]);
    const state = await stateOf(service, "acme-user-a", "acme-s1");
    expect(state[stateKeyFor("codex")]).toBe("acme-codex-1");
  });

  test("another user with the same session id starts a thread of their own", async () => {
    const fake = new FakeCodex();
    const service = new InMemorySessionService();
    const runner = new Runner({
      appName: APP,
      agent: agentFor("codex", fake.driver()),
      sessionService: service,
    });
    for (const userId of ["acme-user-a", "acme-user-b"]) {
      await service.createSession({
        appName: APP,
        userId,
        sessionId: "acme-shared",
      });
    }
    await turn(runner, "acme-user-a", "acme-shared", "from a");
    await turn(runner, "acme-user-b", "acme-shared", "from b");
    expect(fake.resumed).toEqual([]);
    const stateB = await stateOf(service, "acme-user-b", "acme-shared");
    expect(stateB[stateKeyFor("codex")]).toBe("acme-codex-2");
  });
});
